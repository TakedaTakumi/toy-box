// ソースから関数呼び出しグラフを作る。パーサは外から渡す（Babel の File ノードを返す関数）ので、DOM にもパーサにも依存しない

export const MAX_SOURCE_LENGTH = 500_000;
export const MAX_NODES = 500;
export const PARSER_OPTIONS = Object.freeze({
  sourceType: 'module',
  plugins: ['typescript', 'jsx'],
  errorRecovery: true,
});

const TOP_LEVEL_ID = '(top-level)';
const SKIP_KEYS = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments', 'comments', 'tokens', 'errors']);
const FUNCTION_VALUE_TYPES = new Set(['ArrowFunctionExpression', 'FunctionExpression']);
const CALL_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression']);

const emptyResult = (warnings) => ({ nodes: [], edges: [], warnings, stats: { unresolvedCalls: 0 } });

function keyName(key) {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'PrivateName') return '#' + key.id.name;
  return null;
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

function describeCallee(call, className) {
  const callee = call.callee;
  if (!callee) return null;
  if (call.type === 'NewExpression') {
    return callee.type === 'Identifier' ? { key: callee.name + '.constructor' } : null;
  }
  if (callee.type === 'Identifier') return { key: callee.name };
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const prop = callee.computed ? null : keyName(callee.property);
    if (!prop) return null;
    if (callee.object.type === 'ThisExpression') return className ? { key: className + '.' + prop } : null;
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
  const maxNodes = Number.isInteger(options.maxNodes) && options.maxNodes > 0 ? options.maxNodes : MAX_NODES;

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

  const define = (name, kind, astNode) => {
    const line = astNode.loc ? astNode.loc.start.line : 1;
    const column = astNode.loc ? astNode.loc.start.column : 0;
    const id = `${name}@${line}:${column}`;
    nodes.push({ id, name, kind, line });
    return id;
  };

  // ctx: { fnId: 呼び出し元の関数ID, className: this のクラス名 }
  const visit = (node, ctx, hint) => {
    switch (node.type) {
      case 'FunctionDeclaration': {
        if (node.id) {
          const fnId = define(node.id.name, 'function', node);
          visitChildren(node, { fnId, className: ctx.className });
          return;
        }
        break;
      }
      case 'VariableDeclarator': {
        if (node.id.type === 'Identifier' && node.init) {
          if (FUNCTION_VALUE_TYPES.has(node.init.type)) {
            const fnId = define(node.id.name, 'function', node);
            visitChildren(node.init, { fnId, className: ctx.className });
            return;
          }
          if (node.init.type === 'ClassExpression') {
            visit(node.init, ctx, { className: node.id.name });
            return;
          }
        }
        break;
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        const className = (node.id && node.id.name) || (hint && hint.className) || null;
        visitChildren(node, { fnId: ctx.fnId, className });
        return;
      }
      case 'ClassMethod':
      case 'ClassPrivateMethod': {
        const name = node.kind === 'constructor' ? 'constructor' : node.computed ? null : keyName(node.key);
        if (name && ctx.className) {
          const fnId = define(`${ctx.className}.${name}`, 'method', node);
          visitChildren(node, { fnId, className: ctx.className });
          return;
        }
        break;
      }
      case 'ClassProperty':
      case 'ClassPrivateProperty': {
        const name = node.computed ? null : keyName(node.key);
        if (name && ctx.className && node.value && FUNCTION_VALUE_TYPES.has(node.value.type)) {
          const fnId = define(`${ctx.className}.${name}`, 'method', node);
          visitChildren(node.value, { fnId, className: ctx.className });
          return;
        }
        break;
      }
      default:
        if (CALL_TYPES.has(node.type)) {
          const target = describeCallee(node, ctx.className);
          rawCalls.push({ from: ctx.fnId, key: target ? target.key : null, line: node.loc ? node.loc.start.line : 0 });
        }
    }
    visitChildren(node, ctx);
  };

  const visitChildren = (node, ctx) => {
    for (const child of childNodes(node)) visit(child, ctx);
  };

  visitChildren(root.program, { fnId: null, className: null });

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
  let unresolvedCalls = 0;
  let needsTopLevel = false;
  for (const call of rawCalls) {
    const targets = call.key ? byName.get(call.key) : null;
    const from = call.from === null ? TOP_LEVEL_ID : call.from;
    if (!targets || (call.from !== null && !keptIds.has(call.from))) {
      unresolvedCalls++;
      continue;
    }
    if (call.from === null) needsTopLevel = true;
    for (const to of targets) {
      const k = from + '\0' + to;
      const edge = edgeMap.get(k);
      if (edge) edge.lines.push(call.line);
      else edgeMap.set(k, { from, to, lines: [call.line] });
    }
  }
  if (needsTopLevel) kept.unshift({ id: TOP_LEVEL_ID, name: TOP_LEVEL_ID, kind: 'module', line: 1 });

  if (unresolvedCalls > 0) {
    warnings.push({ type: 'unresolved-calls', message: `呼び出し先を特定できなかった呼び出しが ${unresolvedCalls} 件あります（外部ライブラリ・動的呼び出しなど）` });
  }

  return { nodes: kept, edges: [...edgeMap.values()], warnings, stats: { unresolvedCalls } };
}
