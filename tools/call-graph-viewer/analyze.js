// ソースから関数呼び出しグラフを作る。パーサは外から渡す（Babel の File ノードを返す関数）ので、DOM にもパーサにも依存しない

export const MAX_SOURCE_LENGTH = 500_000;
export const MAX_NODES = 500;
export const MAX_EXTERNAL_NODES = 100;
export const MAX_EDGES = 3000;
export const MAX_DEPTH = 400;
export const MAX_CALLEE_TEXT = 60;
export const PARSER_OPTIONS = Object.freeze({
  sourceType: 'module',
  plugins: ['typescript', 'jsx'],
  errorRecovery: true,
});

const TOP_LEVEL_ID = '(top-level)';
const DEFAULT_EXPORT_NAME = '(default)';
const SKIP_KEYS = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments', 'comments', 'tokens', 'errors']);
const FUNCTION_VALUE_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression']);
const ANONYMOUS_FUNCTION_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'ObjectMethod']);
const CALL_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression']);

const emptyResult = (warnings) => ({ nodes: [], edges: [], warnings, stats: { unresolvedCalls: 0 } });

// 変数名 → クラス名（型が不明な変数は null にして、外側の同名変数を隠す）
class Scope {
  constructor(parent) {
    this.parent = parent;
    this.types = new Map();
  }
  set(name, type) {
    this.types.set(name, type);
  }
  get(name) {
    for (let s = this; s; s = s.parent) if (s.types.has(name)) return s.types.get(name);
    return null;
  }
}

function keyName(key) {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'PrivateName') return '#' + key.id.name;
  return null;
}

// 型注釈が単純なクラス参照（Cart）のときだけクラス名を返す
function typeNameOf(annotation) {
  const t = annotation && annotation.typeAnnotation;
  if (t && t.type === 'TSTypeReference' && t.typeName && t.typeName.type === 'Identifier') return t.typeName.name;
  return null;
}

function bindParams(fnNode, scope) {
  for (const param of fnNode.params || []) {
    const p = param && param.type === 'AssignmentPattern' ? param.left : param;
    if (p && p.type === 'Identifier') scope.set(p.name, typeNameOf(p.typeAnnotation));
  }
}

function* childNodes(node) {
  for (const k of Object.keys(node)) {
    if (SKIP_KEYS.has(k)) continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const x of v) if (x && typeof x.type === 'string') yield x;
    } else if (v && typeof v.type === 'string') {
      yield v;
    }
  }
}

function describeCallee(call, className, scope) {
  const callee = call.callee;
  if (!callee) return null;
  if (call.type === 'NewExpression') {
    return callee.type === 'Identifier' ? { key: callee.name + '.constructor', newClass: callee.name } : null;
  }
  if (callee.type === 'Identifier') return { key: callee.name };
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const prop = callee.computed ? null : keyName(callee.property);
    if (!prop) return null;
    if (callee.object.type === 'ThisExpression') return className ? { key: className + '.' + prop } : null;
    if (callee.object.type === 'Identifier') {
      const owner = scope.get(callee.object.name) || callee.object.name;
      return { key: owner + '.' + prop };
    }
  }
  return null;
}

function calleeText(source, call) {
  const c = call.callee;
  if (!c || typeof c.start !== 'number' || typeof c.end !== 'number') return '(不明)';
  const text = source.slice(c.start, c.end).replace(/\s+/g, ' ').trim();
  const label = call.type === 'NewExpression' ? 'new ' + text : text;
  return label.length > MAX_CALLEE_TEXT ? label.slice(0, MAX_CALLEE_TEXT) + '…' : label;
}

// parse: (source: string) => Babel の File ノード
export function analyze(source, parse, options = {}) {
  if (typeof source !== 'string') {
    return emptyResult([{ type: 'invalid-input', message: 'ソースは文字列で指定してください' }]);
  }
  if (typeof parse !== 'function') {
    return emptyResult([{ type: 'invalid-input', message: 'パーサが指定されていません' }]);
  }
  if (source.length > MAX_SOURCE_LENGTH) {
    return emptyResult([{ type: 'source-too-large', message: `ソースが大きすぎます（上限 ${MAX_SOURCE_LENGTH} 文字）` }]);
  }
  const opts = options && typeof options === 'object' ? options : {};
  const limit = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
  const maxNodes = limit(opts.maxNodes, MAX_NODES);
  const maxEdges = limit(opts.maxEdges, MAX_EDGES);

  let ast;
  try {
    ast = parse(source);
  } catch (e) {
    const line = e && e.loc ? e.loc.line : undefined;
    return emptyResult([{ type: 'parse-error', message: String((e && e.message) || e), line }]);
  }
  const root = ast && ast.program ? ast : null;
  if (!root) return emptyResult([{ type: 'parse-error', message: 'パーサの結果が不正です' }]);

  const warnings = [];
  for (const err of root.errors || []) {
    warnings.push({ type: 'parse-error', message: String(err.message || err), line: err.loc ? err.loc.line : undefined });
  }

  const nodes = [];
  const rawCalls = [];
  const classes = new Map();

  const nodeAt = (name, kind, astNode) => {
    const line = astNode.loc ? astNode.loc.start.line : 1;
    const column = astNode.loc ? astNode.loc.start.column : 0;
    return { id: `${name}@${line}:${column}`, name, kind, line };
  };
  const define = (name, kind, astNode) => {
    const node = nodeAt(name, kind, astNode);
    nodes.push(node);
    return node.id;
  };

  // 関数の本体用の文脈。引数の型注釈を新しいスコープに登録する
  const enterFunction = (fnNode, fnId, ctx) => {
    const scope = new Scope(ctx.scope);
    bindParams(fnNode, scope);
    return { fnId, className: ctx.className, scope };
  };

  // ctx: { fnId: 呼び出し元の関数ID, className: this のクラス名, scope: 変数の型 }
  const visit = (node, ctx, hint) => {
    switch (node.type) {
      case 'ExportDefaultDeclaration': {
        if (node.declaration) visit(node.declaration, ctx, { className: DEFAULT_EXPORT_NAME, fnName: DEFAULT_EXPORT_NAME });
        return;
      }
      case 'FunctionDeclaration': {
        const name = node.id ? node.id.name : hint && hint.fnName;
        if (name) {
          const fnId = define(name, 'function', node);
          visitChildren(node, enterFunction(node, fnId, ctx));
          return;
        }
        break;
      }
      case 'VariableDeclarator': {
        if (node.id.type === 'Identifier') {
          const init = node.init;
          const declared = typeNameOf(node.id.typeAnnotation)
            || (init && init.type === 'NewExpression' && init.callee.type === 'Identifier' ? init.callee.name : null);
          ctx.scope.set(node.id.name, declared);
          if (init && FUNCTION_VALUE_TYPES.has(init.type)) {
            const fnId = define(node.id.name, 'function', node);
            visitChildren(init, enterFunction(init, fnId, ctx));
            return;
          }
          if (init && init.type === 'ClassExpression') {
            visit(init, ctx, { className: node.id.name });
            return;
          }
        }
        break;
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        // 名前のないクラスも、this.m() が別のクラスに混ざらないよう位置つきの名前を付ける
        const className = (node.id && node.id.name) || (hint && hint.className)
          || `(anonymous@${node.loc ? node.loc.start.line : 0}:${node.loc ? node.loc.start.column : 0})`;
        if (!classes.has(className)) classes.set(className, { astNode: node, hasConstructor: false });
        visitChildren(node, { fnId: ctx.fnId, className, scope: ctx.scope });
        return;
      }
      case 'ClassMethod':
      case 'ClassPrivateMethod': {
        const name = node.kind === 'constructor' ? 'constructor' : node.computed ? null : keyName(node.key);
        if (name && ctx.className) {
          if (name === 'constructor' && classes.has(ctx.className)) classes.get(ctx.className).hasConstructor = true;
          const fnId = define(`${ctx.className}.${name}`, 'method', node);
          visitChildren(node, enterFunction(node, fnId, ctx));
          return;
        }
        break;
      }
      case 'ClassProperty':
      case 'ClassPrivateProperty': {
        const name = node.computed ? null : keyName(node.key);
        if (name && ctx.className && node.value && FUNCTION_VALUE_TYPES.has(node.value.type)) {
          const fnId = define(`${ctx.className}.${name}`, 'method', node);
          visitChildren(node.value, enterFunction(node.value, fnId, ctx));
          return;
        }
        break;
      }
      default:
        if (hint && hint.fnName && FUNCTION_VALUE_TYPES.has(node.type)) {
          const fnId = define(hint.fnName, 'function', node);
          visitChildren(node, enterFunction(node, fnId, ctx));
          return;
        }
        if (ANONYMOUS_FUNCTION_TYPES.has(node.type)) {
          visitChildren(node, enterFunction(node, ctx.fnId, ctx));
          return;
        }
        if (CALL_TYPES.has(node.type)) {
          const target = describeCallee(node, ctx.className, ctx.scope);
          rawCalls.push({
            from: ctx.fnId,
            key: target ? target.key : null,
            newClass: target && target.newClass ? target.newClass : null,
            text: calleeText(source, node),
            line: node.loc ? node.loc.start.line : 0,
          });
        }
    }
    visitChildren(node, ctx);
  };

  let depth = 0;
  let depthExceeded = false;
  const visitChildren = (node, ctx) => {
    if (depth >= MAX_DEPTH) {
      depthExceeded = true;
      return;
    }
    depth++;
    try {
      for (const child of childNodes(node)) visit(child, ctx);
    } finally {
      depth--;
    }
  };

  try {
    visitChildren(root.program, { fnId: null, className: null, scope: new Scope(null) });
  } catch (e) {
    warnings.push({ type: 'analyze-error', message: `解析の途中で打ち切りました: ${String((e && e.message) || e)}` });
  }
  if (depthExceeded) {
    warnings.push({ type: 'depth-limit', message: `深くネストした部分（深さ ${MAX_DEPTH} 超）は解析を打ち切りました` });
  }

  // コンストラクタを書いていないクラスでも、new されていれば暗黙のコンストラクタをノードにする
  for (const name of new Set(rawCalls.map((c) => c.newClass))) {
    const info = name && classes.get(name);
    if (info && !info.hasConstructor) nodes.push({ ...nodeAt(`${name}.constructor`, 'method', info.astNode), implicit: true });
  }

  const kept = nodes.slice(0, maxNodes);
  if (nodes.length > kept.length) {
    warnings.push({ type: 'node-limit', message: `関数が多すぎるため、先頭の ${kept.length} 件だけ表示します（全 ${nodes.length} 件）` });
  }
  const keptIds = new Set(kept.map((n) => n.id));

  const byName = new Map();
  for (const n of kept) {
    if (!byName.has(n.name)) byName.set(n.name, []);
    byName.get(n.name).push(n.id);
  }
  for (const [name, ids] of byName) {
    if (ids.length > 1) {
      warnings.push({ type: 'ambiguous-name', message: `同名の関数が ${ids.length} 件あるため、呼び出しは全てに接続します: ${name}` });
    }
  }

  const edgeMap = new Map();
  const droppedEdges = new Set();
  const addEdge = (from, to, line) => {
    const k = from + '\0' + to;
    const edge = edgeMap.get(k);
    if (edge) edge.lines.push(line);
    else if (edgeMap.size < maxEdges) edgeMap.set(k, { from, to, lines: [line] });
    else droppedEdges.add(k);
  };

  const unresolved = [];
  let unresolvedCalls = 0;
  for (const call of rawCalls) {
    const targets = call.key ? byName.get(call.key) : null;
    const from = call.from === null ? TOP_LEVEL_ID : call.from;
    if (call.from !== null && !keptIds.has(call.from)) {
      unresolvedCalls++;
      continue;
    }
    if (!targets) {
      unresolvedCalls++;
      unresolved.push({ from, text: call.text, line: call.line });
      continue;
    }
    for (const to of targets) addEdge(from, to, call.line);
  }

  // 呼び出し先を特定できなかった呼び出しは、呼び出し式ごとの外部ノードにまとめる
  const externals = new Map();
  for (const u of unresolved) {
    const e = externals.get(u.text);
    if (e) e.count++;
    else externals.set(u.text, { text: u.text, line: u.line, count: 1 });
  }
  const chosen = [...externals.values()].sort((a, b) => b.count - a.count).slice(0, MAX_EXTERNAL_NODES);
  const chosenTexts = new Set(chosen.map((e) => e.text));
  if (externals.size > chosen.length) {
    warnings.push({ type: 'external-limit', message: `外部の呼び出しが多いため、呼び出し回数の多い ${chosen.length} 件だけ表示します（全 ${externals.size} 件）` });
  }
  const externalNodes = [];
  for (const e of externals.values()) {
    if (chosenTexts.has(e.text)) externalNodes.push({ id: 'ext:' + e.text, name: e.text, kind: 'external', line: e.line });
  }
  for (const u of unresolved) {
    if (!chosenTexts.has(u.text)) continue;
    addEdge(u.from, 'ext:' + u.text, u.line);
  }

  if (droppedEdges.size > 0) {
    warnings.push({ type: 'edge-limit', message: `呼び出しの矢印が多いため、先頭の ${edgeMap.size} 本だけ表示します（打ち切り ${droppedEdges.size} 本）` });
  }
  const edges = [...edgeMap.values()];
  const usedIds = new Set(edges.flatMap((e) => [e.from, e.to]));
  if (usedIds.has(TOP_LEVEL_ID)) kept.unshift({ id: TOP_LEVEL_ID, name: TOP_LEVEL_ID, kind: 'module', line: 1 });

  if (unresolvedCalls > 0) {
    warnings.push({ type: 'unresolved-calls', message: `呼び出し先を特定できなかった呼び出しが ${unresolvedCalls} 件あります（外部ライブラリ・動的呼び出しなど）。点線のノードで表示します` });
  }

  return { nodes: [...kept, ...externalNodes.filter((n) => usedIds.has(n.id))], edges, warnings, stats: { unresolvedCalls } };
}
