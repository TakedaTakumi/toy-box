// ソースから関数呼び出しグラフを作る。パーサは外から渡す（Babel の File ノードを返す関数）ので、DOM にもパーサにも依存しない
import { childNodes, calleeText, callKey } from './ast-util.js';
import { normalizeLineBreaks } from './normalize.js';
import { typeFromAnnotation, typeOfExpr, collectFieldTypes, qualifiedBuiltinName } from './types.js';

export { MAX_CALLEE_TEXT } from './ast-util.js';

export const MAX_SOURCE_LENGTH = 500_000;
export const MAX_NODES = 500;
export const MAX_EXTERNAL_NODES = 100;
export const MAX_EDGES = 3000;
export const MAX_DEPTH = 400;
export const PARSER_OPTIONS = Object.freeze({
  sourceType: 'module',
  plugins: ['typescript', 'jsx'],
  errorRecovery: true,
});

const TOP_LEVEL_ID = '(top-level)';
const DEFAULT_EXPORT_NAME = '(default)';
const FUNCTION_VALUE_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression']);
const ANONYMOUS_FUNCTION_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'ObjectMethod']);
const CALL_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression']);

const emptyResult = (warnings) => ({ nodes: [], edges: [], calls: [], warnings, stats: { unresolvedCalls: 0 } });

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

// 型注釈を、正規化した型名（Cart・Array・String など）にする。分からなければ null
const typeNameOf = (annotation) => typeFromAnnotation(annotation);

// 式の型を求めるための環境。変数の型は scope、フィールドの型は fields（クラスごと）から
const typeEnv = (scope, className, fields) => ({
  className,
  varType: (n) => scope.get(n),
  fieldType: (n) => (fields ? fields.get(n) || null : null),
});

// 分割代入・レスト引数の中の変数も、型が不明なものとして登録し、外側の同名変数を隠す
function bindPattern(pattern, scope) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      scope.set(pattern.name, typeNameOf(pattern.typeAnnotation));
      break;
    case 'AssignmentPattern':
      bindPattern(pattern.left, scope);
      break;
    case 'RestElement':
      bindPattern(pattern.argument, scope);
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties || []) bindPattern(prop.type === 'RestElement' ? prop : prop.value, scope);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements || []) bindPattern(el, scope);
      break;
    case 'TSParameterProperty':
      bindPattern(pattern.parameter, scope);
      break;
  }
}

function bindParams(fnNode, scope) {
  for (const param of fnNode.params || []) bindPattern(param, scope);
}

function describeCallee(call, className, scope, fields) {
  const callee = call.callee;
  if (!callee) return null;
  if (call.type === 'NewExpression') {
    return callee.type === 'Identifier' ? { key: callee.name + '.constructor', fallbackKey: callee.name, newClass: callee.name } : null;
  }
  if (callee.type === 'Identifier') return { key: callee.name };
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const prop = callee.computed ? null : keyName(callee.property);
    if (!prop) return null;
    if (callee.object.type === 'ThisExpression') return className ? { key: className + '.' + prop } : null;
    // 受け手の型が分かれば、型つきの名前（Cart.add・Array.push）にする。組み込みの型は、表にあるメソッドだけ
    const owner = typeOfExpr(callee.object, typeEnv(scope, className, fields));
    if (owner) return { key: owner + '.' + prop, label: qualifiedBuiltinName(owner, prop) };
    if (callee.object.type === 'Identifier') return { key: callee.object.name + '.' + prop };
  }
  return null;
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

  const text = normalizeLineBreaks(source);
  let ast;
  try {
    ast = parse(text);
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

  // range は関数本体の位置（制御フローを作るときに、同じ関数を見つけるために使う）
  const nodeAt = (name, kind, astNode, fnNode = null) => {
    const line = astNode.loc ? astNode.loc.start.line : 1;
    const column = astNode.loc ? astNode.loc.start.column : 0;
    const node = { id: `${name}@${line}:${column}`, name, kind, line };
    if (fnNode && Number.isInteger(fnNode.start) && Number.isInteger(fnNode.end)) node.range = [fnNode.start, fnNode.end];
    return node;
  };
  const define = (name, kind, astNode, fnNode = astNode) => {
    const node = nodeAt(name, kind, astNode, fnNode);
    nodes.push(node);
    return node.id;
  };

  // 関数の本体用の文脈。引数の型注釈を新しいスコープに登録する
  // this を引き継ぐのは、アロー関数と、クラスのメンバー（keepThis）だけ。function 式などは this が変わる
  const enterFunction = (fnNode, fnId, ctx, keepThis = false) => {
    const scope = new Scope(ctx.scope);
    bindParams(fnNode, scope);
    const className = keepThis || fnNode.type === 'ArrowFunctionExpression' ? ctx.className : null;
    return { fnId, className, scope, fields: className ? ctx.fields : null };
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
          const declared = typeNameOf(node.id.typeAnnotation) || typeOfExpr(init, typeEnv(ctx.scope, ctx.className, ctx.fields));
          ctx.scope.set(node.id.name, declared);
          if (init && FUNCTION_VALUE_TYPES.has(init.type)) {
            const fnId = define(node.id.name, 'function', node, init);
            visitChildren(init, enterFunction(init, fnId, ctx));
            return;
          }
          if (init && init.type === 'ClassExpression') {
            visit(init, ctx, { className: node.id.name });
            return;
          }
        } else {
          bindPattern(node.id, ctx.scope);
        }
        break;
      }
      case 'CatchClause': {
        const scope = new Scope(ctx.scope);
        bindPattern(node.param, scope);
        visitChildren(node, { ...ctx, scope });
        return;
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        // 名前のないクラスも、this.m() が別のクラスに混ざらないよう位置つきの名前を付ける
        const className = (node.id && node.id.name) || (hint && hint.className)
          || `(anonymous@${node.loc ? node.loc.start.line : 0}:${node.loc ? node.loc.start.column : 0})`;
        if (!classes.has(className)) classes.set(className, { astNode: node, hasConstructor: false });
        visitChildren(node, { fnId: ctx.fnId, className, scope: ctx.scope, fields: collectFieldTypes(node, className) });
        return;
      }
      case 'ClassMethod':
      case 'ClassPrivateMethod': {
        const name = node.kind === 'constructor' ? 'constructor' : node.computed ? null : keyName(node.key);
        if (name && ctx.className) {
          if (name === 'constructor' && classes.has(ctx.className)) classes.get(ctx.className).hasConstructor = true;
          const fnId = define(`${ctx.className}.${name}`, 'method', node);
          visitChildren(node, enterFunction(node, fnId, ctx, true));
          return;
        }
        break;
      }
      case 'ClassProperty':
      case 'ClassPrivateProperty': {
        const name = node.computed ? null : keyName(node.key);
        if (name && ctx.className && node.value && FUNCTION_VALUE_TYPES.has(node.value.type)) {
          const fnId = define(`${ctx.className}.${name}`, 'method', node, node.value);
          visitChildren(node.value, enterFunction(node.value, fnId, ctx, true));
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
          const target = describeCallee(node, ctx.className, ctx.scope, ctx.fields);
          const callee = calleeText(text, node);
          // 型つきの名前が分かるときは、外部ノードも、その名前でまとめる
          const typed = target && target.label ? target.label : null;
          rawCalls.push({
            from: ctx.fnId,
            key: target ? target.key : null,
            fallbackKey: target && target.fallbackKey ? target.fallbackKey : null,
            newClass: target && target.newClass ? target.newClass : null,
            text: typed || callee.display,
            textKey: typed || callee.key,
            line: node.loc ? node.loc.start.line : 0,
            offset: node.callee && Number.isInteger(node.callee.start) ? node.callee.start : node.start,
            callId: callKey(node),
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
    visitChildren(root.program, { fnId: null, className: null, scope: new Scope(null), fields: null });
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
  // 上限で省いた関数は、外部の呼び出しと見分けられるよう、名前を覚えておく
  const omittedNames = new Set(nodes.slice(maxNodes).map((n) => n.name));
  let omittedCalls = 0;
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
  const resolvedCalls = [];
  let unresolvedCalls = 0;
  for (const call of rawCalls) {
    let targets = call.key ? byName.get(call.key) : null;
    if (!targets && call.fallbackKey) targets = byName.get(call.fallbackKey);
    const from = call.from === null ? TOP_LEVEL_ID : call.from;
    if (call.from !== null && !keptIds.has(call.from)) {
      omittedCalls++;
      continue;
    }
    if (!targets) {
      if (omittedNames.has(call.key) || omittedNames.has(call.fallbackKey)) {
        omittedCalls++;
        continue;
      }
      unresolvedCalls++;
      unresolved.push({ from, text: call.text, textKey: call.textKey, line: call.line });
      continue;
    }
    resolvedCalls.push({ from, offset: call.offset, callId: call.callId, to: [...targets] });
    for (const to of targets) addEdge(from, to, call.line);
  }
  if (nodes.length > kept.length) {
    const omitted = omittedCalls > 0 ? `。省いた関数との間の呼び出し ${omittedCalls} 件は表示しません` : '';
    warnings.push({ type: 'node-limit', message: `関数が多すぎるため、先頭の ${kept.length} 件だけ表示します（全 ${nodes.length} 件）${omitted}` });
  }

  // 呼び出し先を特定できなかった呼び出しは、呼び出し式ごとの外部ノードにまとめる
  const externals = new Map();
  for (const u of unresolved) {
    const e = externals.get(u.textKey);
    if (e) e.count++;
    else externals.set(u.textKey, { id: 'ext:' + externals.size, text: u.text, line: u.line, count: 1 });
  }
  const chosen = [...externals.values()].sort((a, b) => b.count - a.count).slice(0, MAX_EXTERNAL_NODES);
  const chosenIds = new Set(chosen.map((e) => e.id));
  if (externals.size > chosen.length) {
    warnings.push({ type: 'external-limit', message: `外部の呼び出しが多いため、呼び出し回数の多い ${chosen.length} 件だけ表示します（全 ${externals.size} 件）` });
  }
  const externalNodes = [];
  for (const e of externals.values()) {
    if (chosenIds.has(e.id)) externalNodes.push({ id: e.id, name: e.text, kind: 'external', line: e.line });
  }
  for (const u of unresolved) {
    const e = externals.get(u.textKey);
    if (chosenIds.has(e.id)) addEdge(u.from, e.id, u.line);
  }

  if (droppedEdges.size > 0) {
    warnings.push({ type: 'edge-limit', message: `呼び出しの矢印が多いため、先頭の ${edgeMap.size} 本だけ表示します（打ち切り ${droppedEdges.size} 本）` });
  }
  const edges = [...edgeMap.values()];
  const usedIds = new Set(edges.flatMap((e) => [e.from, e.to]));
  if (usedIds.has(TOP_LEVEL_ID)) kept.unshift({ id: TOP_LEVEL_ID, name: TOP_LEVEL_ID, kind: 'module', line: 1, range: [0, text.length] });

  if (unresolvedCalls > 0) {
    warnings.push({ type: 'unresolved-calls', message: `呼び出し先を特定できなかった呼び出しが ${unresolvedCalls} 件あります（外部ライブラリ・動的呼び出しなど）` });
  }

  return { nodes: [...kept, ...externalNodes.filter((n) => usedIds.has(n.id))], edges, calls: resolvedCalls, warnings, stats: { unresolvedCalls } };
}
