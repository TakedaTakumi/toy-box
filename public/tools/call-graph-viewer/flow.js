// 関数（または (top-level)）の本体から、文を 1 ノードとする制御フローを作る。DOM にもパーサにも依存しない
import { childNodes, calleeText } from './ast-util.js';
import { normalizeLineBreaks } from './normalize.js';
import { MAX_SOURCE_LENGTH } from './analyze.js';
import {
  Scope, createBinder, patternIdentifiers, declarePattern, hoistDeclarations, declareLexicals, scan as scanData, scanPatternDefaults, scanTarget,
} from './bindings.js';
import { buildDataflow } from './dataflow.js';

export const MAX_FLOW_NODES = 300;
export const MAX_FLOW_DEPTH = 200;
export const MAX_FLOW_CALLS = 8;
export const MAX_FLOW_LABEL = 60;
export const MAX_FLOW_ARGS = 4;
export const MAX_FLOW_ARG_LABEL = 24;
export const MAX_FLOW_SLOT_LABEL = 32;
export const MAX_PIN_CALLS = 4;

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassMethod', 'ClassPrivateMethod', 'ObjectMethod']);
const CALL_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression']);
const LOOP_TYPES = new Set(['ForStatement', 'WhileStatement', 'DoWhileStatement', 'ForInStatement', 'ForOfStatement']);

const emptyFlow = (warnings, title = '') => ({ title, nodes: [], edges: [], dataWires: [], warnings });

// トップレベルは、関数がソース全体を占める場合と範囲が一致するので、範囲ではなく program の指定で選ぶ
function findTarget(file, start, end, wantProgram) {
  const program = file.program;
  if (wantProgram) return program;
  const stack = [program];
  while (stack.length) {
    const n = stack.pop();
    if (FUNCTION_TYPES.has(n.type) && n.start === start && n.end === end) return n;
    for (const c of childNodes(n)) stack.push(c);
  }
  return null;
}

const isRange = (r) => Array.isArray(r) && r.length === 2 && Number.isInteger(r[0]) && Number.isInteger(r[1]) && r[0] >= 0 && r[1] > r[0];

// parse: (source: string) => Babel の File ノード。range: [start, end]（analyze の結果のノードが持つ範囲）
// options.program が true のときは、range に関わらず、トップレベル（Program）の制御フローを作る
export function buildFlow(source, parse, range, options = {}) {
  if (typeof source !== 'string') return emptyFlow([{ type: 'invalid-input', message: 'ソースは文字列で指定してください' }]);
  if (typeof parse !== 'function') return emptyFlow([{ type: 'invalid-input', message: 'パーサが指定されていません' }]);
  if (!isRange(range)) return emptyFlow([{ type: 'invalid-input', message: '関数の範囲が不正です' }]);
  if (source.length > MAX_SOURCE_LENGTH) return emptyFlow([{ type: 'source-too-large', message: `ソースが大きすぎます（上限 ${MAX_SOURCE_LENGTH} 文字）` }]);
  const opts = options && typeof options === 'object' ? options : {};
  const maxNodes = Number.isInteger(opts.maxNodes) && opts.maxNodes > 0 ? opts.maxNodes : MAX_FLOW_NODES;

  const src = normalizeLineBreaks(source);
  let file;
  try {
    file = parse(src);
  } catch (e) {
    return emptyFlow([{ type: 'parse-error', message: String((e && e.message) || e), line: e && e.loc ? e.loc.line : undefined }]);
  }
  if (!file || !file.program) return emptyFlow([{ type: 'parse-error', message: 'パーサの結果が不正です' }]);

  const target = findTarget(file, range[0], range[1], opts.program === true);
  if (!target) return emptyFlow([{ type: 'not-found', message: '指定された関数がソースに見つかりません（ソースを編集した場合は、再解析してください）' }]);

  const warnings = [];
  const nodes = [];
  const edges = [];
  const exits = [];
  const frames = [];
  let truncated = false;
  let depthExceeded = false;

  const slice = (n) => (n && Number.isInteger(n.start) && Number.isInteger(n.end) ? src.slice(n.start, n.end) : '');
  const clip = (text, max = MAX_FLOW_LABEL) => {
    const t = text.replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  };
  const lineOf = (n) => (n && n.loc ? n.loc.start.line : 1);
  const endLineOf = (n) => (n && n.loc ? n.loc.end.line : 1);

  // 文の中の呼び出しと、入れ子の関数（中には入らず、1 つのノードとして残す）を、ソース順に集める
  const scan = (roots) => {
    const calls = [];
    const callNodes = [];
    const nested = [];
    const stack = [];
    for (let i = roots.length - 1; i >= 0; i--) if (roots[i]) stack.push(roots[i]);
    while (stack.length) {
      const n = stack.pop();
      if (FUNCTION_TYPES.has(n.type)) {
        const name = n.id && n.id.name ? n.id.name : n.key && n.key.name ? n.key.name : null;
        if (Number.isInteger(n.start) && Number.isInteger(n.end)) nested.push({ label: name ? `ƒ ${name}` : `ƒ (${lineOf(n)}行目)`, range: [n.start, n.end], line: lineOf(n) });
        continue;
      }
      if (CALL_TYPES.has(n.type)) {
        const offset = n.callee && Number.isInteger(n.callee.start) ? n.callee.start : n.start;
        const args = n.arguments || [];
        calls.push({
          text: calleeText(src, n).display,
          offset,
          args: args.slice(0, MAX_FLOW_ARGS).map((a) => clip(slice(a), MAX_FLOW_ARG_LABEL)),
          argsMore: Math.max(0, args.length - MAX_FLOW_ARGS),
        });
        callNodes.push(n);
      }
      const kids = [...childNodes(n)];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    const order = calls.map((_, i) => i).sort((a, b) => calls[a].offset - calls[b].offset || a - b);
    return { calls: order.map((i) => calls[i]), callNodes: order.map((i) => callNodes[i]), nested };
  };

  // --- 変数（スコープ・入力スロット・出力）---
  const binder = createBinder();
  let scope = new Scope(null, true);
  let dataDepthExceeded = false;
  const typeOf = (id) => (id && id.typeAnnotation && id.typeAnnotation.typeAnnotation ? clip(slice(id.typeAnnotation.typeAnnotation), 24) : null);
  const inferType = (init) => {
    if (!init) return null;
    switch (init.type) {
      case 'NewExpression': return init.callee && init.callee.type === 'Identifier' ? init.callee.name : null;
      case 'NumericLiteral': return 'number';
      case 'StringLiteral':
      case 'TemplateLiteral': return 'string';
      case 'BooleanLiteral': return 'boolean';
      default: return null;
    }
  };
  const withScope = (fn) => {
    const prev = scope;
    scope = new Scope(prev);
    try {
      return fn();
    } finally {
      scope = prev;
    }
  };
  // 宣言で定義される変数（型は、注釈か、初期値から分かる範囲で付ける）
  const declDefs = (declaration) => {
    const out = [];
    for (const d of declaration.declarations) {
      const ids = patternIdentifiers(d.id);
      for (const id of ids) {
        const b = scope.lookup(id.name);
        if (!b) continue;
        if (!b.type && ids.length === 1 && d.id.type === 'Identifier') b.type = inferType(d.init);
        out.push({ binding: b.id, name: id.name, type: b.type });
      }
    }
    return out;
  };
  const scanDeclInits = (declaration, slot, hooks, ctx) => {
    for (const d of declaration.declarations) {
      scanPatternDefaults(d.id, scope, slot, hooks, ctx);
      scanData(d.init, scope, slot, hooks, ctx);
    }
  };

  // ノードの情報（呼び出し・入れ子の関数・入力スロット・出力）を作る。
  // parts: 入力スロットにする式（{ role, expr, text?, optional?, run?, targets? }）。defs: このノードが定義する変数。retOut: return の戻り値の出力を持つか
  const makeInfo = (roots, parts = [], defs = [], retOut = false) => {
    const base = scan(roots);
    const slots = [];
    const mk = (role, text, extra = {}) => {
      const slot = { id: `i${slots.length}`, role, text: clip(text, MAX_FLOW_SLOT_LABEL), reads: [], ...extra };
      slots.push(slot);
      return slot;
    };
    const partSlots = parts.map((p) => mk(p.role, p.text !== undefined ? p.text : slice(p.expr), p.optional ? { optional: true } : {}));
    // 先頭の数件の呼び出しは、対象と引数ごとに入力スロットを持つ（読む変数が、その引数のピンにつながる）
    const pinned = new Map();
    base.callNodes.slice(0, MAX_PIN_CALLS).forEach((call, idx) => {
      const callee = call.callee;
      const entry = { target: null, args: [] };
      if (callee && (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression')) entry.target = mk('対象', slice(callee.object), { group: { call: idx, kind: 'target' } });
      (call.arguments || []).slice(0, MAX_FLOW_ARGS).forEach((a, i) => entry.args.push(mk('引数', slice(a), { group: { call: idx, kind: 'arg', index: i } })));
      pinned.set(call, entry);
      base.calls[idx].inputs = { target: entry.target ? entry.target.id : null, args: entry.args.map((x) => x.id) };
    });
    const defMap = new Map(defs.map((d) => [d.binding, d]));
    const hooks = {
      binder,
      typeOf,
      read: (b, name, slot) => {
        if (!b || b.fnDepth > 1 || !slot) return;
        if (!slot.reads.some((r) => r.binding === b.id)) slot.reads.push({ binding: b.id, name });
      },
      write: (b, name, slot, mode) => {
        if (!b || b.fnDepth > 1) return;
        defMap.set(b.id, { binding: b.id, name, type: b.type, mode });
      },
      pinnedCall: (n) => pinned.get(n) || null,
    };
    const ctx = { depth: 0, exceeded: false, nested: 0 };
    parts.forEach((p, i) => {
      if (p.run) p.run(partSlots[i], hooks, ctx);
      else if (p.expr) scanData(p.expr, scope, partSlots[i], hooks, ctx);
      for (const t of p.targets || []) scanTarget(t, scope, partSlots[i], hooks, ctx, 'assign');
    });
    if (ctx.exceeded) dataDepthExceeded = true;
    const outputs = [...defMap.values()].map((d, i) => ({ id: `o${i}`, name: d.name, type: d.type || null, binding: d.binding }));
    if (retOut) outputs.push({ id: 'ret', name: '戻り値', binding: null, special: 'return' });
    return {
      calls: base.calls,
      nested: base.nested,
      inputs: slots.filter((x) => !x.optional || x.reads.length > 0).map(({ optional, ...rest }) => rest),
      outputs,
    };
  };

  // preds: まだ行き先のない矢印（{ from, kind, label }）。新しいノードに接続する
  const addNode = (kind, label, astNode, info, preds, force = false) => {
    if (!force && nodes.length >= maxNodes) {
      truncated = true;
      return null;
    }
    const id = 'f' + nodes.length;
    nodes.push({
      id,
      kind,
      label,
      line: lineOf(astNode),
      endLine: endLineOf(astNode),
      calls: info.calls.slice(0, MAX_FLOW_CALLS),
      callsMore: Math.max(0, info.calls.length - MAX_FLOW_CALLS),
      nested: info.nested.slice(0, MAX_FLOW_CALLS),
      nestedMore: Math.max(0, info.nested.length - MAX_FLOW_CALLS),
      inputs: info.inputs || [],
      outputs: info.outputs || [],
      unreachable: false,
    });
    for (const p of preds) edges.push({ from: p.from, to: id, kind: p.kind || 'next', ...(p.label ? { label: p.label } : {}) });
    return nodes[nodes.length - 1];
  };
  const noInfo = { calls: [], nested: [], inputs: [], outputs: [] };
  const link = (from, to, kind, label) => edges.push({ from, to, kind, ...(label ? { label } : {}) });

  const findFrame = (label, forContinue) => {
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i];
      if (label) {
        if (f.labels.includes(label) && (!forContinue || f.kind === 'loop')) return f;
      } else if (forContinue ? f.kind === 'loop' : f.kind === 'loop' || f.kind === 'switch') {
        return f;
      }
    }
    return null;
  };
  const findTryFrame = () => {
    for (let i = frames.length - 1; i >= 0; i--) if (frames[i].kind === 'try') return frames[i];
    return null;
  };

  const seq = (list, preds, depth) => {
    let cur = preds;
    for (const s of list) cur = stmt(s, cur, depth);
    return cur;
  };

  const simple = (node, preds, label = clip(slice(node))) => {
    let info;
    switch (node.type) {
      case 'FunctionDeclaration': {
        const b = node.id ? scope.lookup(node.id.name) : null;
        info = makeInfo([node], [{ role: '外側の変数', text: label, expr: node, optional: true }], b ? [{ binding: b.id, name: b.name, type: null }] : []);
        break;
      }
      case 'ClassDeclaration': {
        const b = node.id ? scope.lookup(node.id.name) : null;
        info = makeInfo([node], [{ role: '式', text: label, expr: node, optional: true }], b ? [{ binding: b.id, name: b.name, type: null }] : []);
        break;
      }
      case 'VariableDeclaration': {
        const many = node.declarations.length > 1;
        const parts = node.declarations.filter((d) => d.init).map((d) => ({
          role: many ? `${clip(slice(d.id), 10)} =` : '初期値',
          text: slice(d.init),
          run: (slot, hooks, ctx) => {
            scanPatternDefaults(d.id, scope, slot, hooks, ctx);
            scanData(d.init, scope, slot, hooks, ctx);
          },
        }));
        info = makeInfo([node], parts, declDefs(node));
        break;
      }
      case 'ExpressionStatement':
        info = makeInfo([node], [{ role: '式', expr: node.expression, optional: true }]);
        break;
      default:
        info = makeInfo([node], [{ role: '式', text: label, expr: node, optional: true }]);
    }
    const n = addNode(node.type === 'FunctionDeclaration' ? 'nested' : 'stmt', label, node, info, preds);
    return n ? [{ from: n.id }] : preds;
  };

  const loopExit = (h, frame) => [{ from: h.id, kind: 'false', label: '終わる' }, ...frame.breaks];

  const stmt = (node, preds, depth, labels = []) => {
    if (!node) return preds;
    if (depth > MAX_FLOW_DEPTH) {
      depthExceeded = true;
      return preds;
    }
    switch (node.type) {
      case 'BlockStatement':
        return withScope(() => {
          declareLexicals(binder, node.body, scope, typeOf);
          return seq(node.body, preds, depth + 1);
        });
      case 'EmptyStatement':
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration':
      case 'TSDeclareFunction':
        return preds;
      case 'LabeledStatement': {
        const body = node.body;
        if (LOOP_TYPES.has(body.type) || body.type === 'SwitchStatement') return stmt(body, preds, depth + 1, [...labels, node.label.name]);
        const frame = { kind: 'label', labels: [...labels, node.label.name], breaks: [], continues: [] };
        frames.push(frame);
        const out = stmt(body, preds, depth + 1);
        frames.pop();
        return [...out, ...frame.breaks];
      }
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
        return node.declaration && (FUNCTION_TYPES.has(node.declaration.type) || node.declaration.type === 'ClassDeclaration' || node.declaration.type === 'VariableDeclaration')
          ? stmt(node.declaration, preds, depth + 1)
          : simple(node, preds);
      case 'IfStatement': {
        const c = addNode('branch', clip(src.slice(node.start, node.consequent.start)), node, makeInfo([node.test], [{ role: '条件', expr: node.test }]), preds);
        if (!c) return preds;
        const yes = stmt(node.consequent, [{ from: c.id, kind: 'true', label: 'はい' }], depth + 1);
        const no = node.alternate ? stmt(node.alternate, [{ from: c.id, kind: 'false', label: 'いいえ' }], depth + 1) : [{ from: c.id, kind: 'false', label: 'いいえ' }];
        return [...yes, ...no];
      }
      case 'ForStatement':
      case 'WhileStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
        return withScope(() => {
          const decl = node.type === 'ForStatement' ? node.init : node.type === 'WhileStatement' ? null : node.left;
          const hasDecl = !!decl && decl.type === 'VariableDeclaration';
          if (hasDecl && decl.kind !== 'var') declareLexicals(binder, [decl], scope, typeOf);
          const defs = hasDecl ? declDefs(decl) : [];
          const parts = [];
          let roots;
          if (node.type === 'ForStatement') {
            roots = [node.init, node.test, node.update];
            if (hasDecl) parts.push({ role: '初期値', text: decl.declarations.map((d) => (d.init ? slice(d.init) : '')).filter(Boolean).join(', ') || '(なし)', run: (slot, hooks, ctx) => scanDeclInits(decl, slot, hooks, ctx) });
            else if (node.init) parts.push({ role: '初期化', expr: node.init });
            if (node.test) parts.push({ role: '条件', expr: node.test });
            if (node.update) parts.push({ role: '更新', expr: node.update });
          } else if (node.type === 'WhileStatement') {
            roots = [node.test];
            parts.push({ role: '条件', expr: node.test });
          } else {
            roots = [node.left, node.right];
            parts.push({ role: node.type === 'ForOfStatement' ? '反復対象' : '対象', expr: node.right, targets: hasDecl ? [] : [node.left] });
          }
          const h = addNode('loop', clip(src.slice(node.start, node.body.start)), node, makeInfo(roots, parts, defs), preds);
          if (!h) return preds;
          const frame = { kind: 'loop', labels, breaks: [], continues: [] };
          frames.push(frame);
          const body = stmt(node.body, [{ from: h.id, kind: 'true', label: 'くり返す' }], depth + 1);
          frames.pop();
          for (const p of [...body, ...frame.continues]) link(p.from, h.id, 'loop', p.label);
          return loopExit(h, frame);
        });
      case 'DoWhileStatement': {
        const frame = { kind: 'loop', labels, breaks: [], continues: [] };
        frames.push(frame);
        const before = nodes.length;
        const body = stmt(node.body, preds, depth + 1);
        frames.pop();
        const firstId = nodes.length > before ? nodes[before].id : null;
        const c = addNode('loop', clip(`while (${slice(node.test)})`), node.test, makeInfo([node.test], [{ role: '条件', expr: node.test }]), [...body, ...frame.continues]);
        if (!c) return [...body, ...frame.breaks];
        link(c.id, firstId === null ? c.id : firstId, 'loop', 'くり返す');
        return loopExit(c, frame);
      }
      case 'BreakStatement':
      case 'ContinueStatement': {
        const n = addNode('jump', clip(slice(node)), node, noInfo, preds);
        if (!n) return preds;
        const isContinue = node.type === 'ContinueStatement';
        const f = findFrame(node.label ? node.label.name : null, isContinue);
        if (f) (isContinue ? f.continues : f.breaks).push({ from: n.id });
        else exits.push({ from: n.id });
        return [];
      }
      case 'ReturnStatement': {
        const n = addNode('jump', clip(slice(node)), node, makeInfo([node.argument], node.argument ? [{ role: '値', expr: node.argument }] : [], [], true), preds);
        if (!n) return preds;
        exits.push({ from: n.id });
        return [];
      }
      case 'ThrowStatement': {
        const n = addNode('jump', clip(slice(node)), node, makeInfo([node.argument], node.argument ? [{ role: '例外', expr: node.argument }] : []), preds);
        if (!n) return preds;
        const t = findTryFrame();
        if (t) t.throws.push({ from: n.id, kind: 'exception', label: '例外' });
        else exits.push({ from: n.id, kind: 'exception', label: '例外' });
        return [];
      }
      case 'TryStatement': {
        const t = addNode('try', 'try', node, noInfo, preds);
        if (!t) return preds;
        const frame = { kind: 'try', labels: [], throws: [] };
        frames.push(frame);
        const blockStart = nodes.length;
        const block = stmt(node.block, [{ from: t.id }], depth + 1);
        const blockIds = nodes.slice(blockStart).map((x) => x.id);
        frames.pop();
        let after = block;
        let handlerIds = [];
        let catchId = null;
        if (node.handler) {
          // catch の変数は、catch 専用のスコープに宣言する
          const prev = scope;
          scope = new Scope(prev);
          try {
            const bs = node.handler.param ? declarePattern(binder, scope, node.handler.param, 'catch', typeOf) : [];
            const label = node.handler.param ? `catch (${clip(slice(node.handler.param))})` : 'catch';
            const hc = addNode('catch', label, node.handler, makeInfo([], [], bs.map((b) => ({ binding: b.id, name: b.name, type: b.type }))), [{ from: t.id, kind: 'exception', label: '例外' }, ...frame.throws]);
            if (hc) {
              // 例外は try の途中のどこからでも起きるので、データの流れでは、try の中の全ての文から catch に届くとみなす
              hc.dataPreds = [t.id, ...blockIds];
              catchId = hc.id;
              const handlerStart = nodes.length;
              after = [...block, ...stmt(node.handler.body, [{ from: hc.id }], depth + 1)];
              handlerIds = nodes.slice(handlerStart).map((x) => x.id);
            }
          } finally {
            scope = prev;
          }
        }
        if (node.finalizer) {
          const fin = addNode('finally', 'finally', node.finalizer, noInfo, [...after, ...(node.handler ? [] : frame.throws)]);
          if (fin) {
            fin.dataPreds = [t.id, ...blockIds, ...(catchId ? [catchId] : []), ...handlerIds];
            after = stmt(node.finalizer, [{ from: fin.id }], depth + 1);
          }
        }
        return after;
      }
      case 'SwitchStatement':
        return withScope(() => {
          declareLexicals(binder, node.cases.flatMap((c) => c.consequent), scope, typeOf);
          const sw = addNode('branch', clip(`switch (${slice(node.discriminant)})`), node, makeInfo([node.discriminant], [{ role: '判定値', expr: node.discriminant }]), preds);
          if (!sw) return preds;
          const frame = { kind: 'switch', labels, breaks: [], continues: [] };
          frames.push(frame);
          let prev = [];
          let hasDefault = false;
          for (const c of node.cases) {
            const fall = prev.map((p) => ({ ...p, kind: p.kind || 'fallthrough', label: p.label || 'つづく' }));
            const cn = addNode('case', c.test ? clip(`case ${slice(c.test)}:`) : 'default:', c, c.test ? makeInfo([c.test], [{ role: '値', expr: c.test }]) : noInfo, [{ from: sw.id }, ...fall]);
            if (!cn) break;
            if (!c.test) hasDefault = true;
            prev = seq(c.consequent, [{ from: cn.id }], depth + 1);
          }
          frames.pop();
          const out = [...prev, ...frame.breaks];
          if (!hasDefault) out.push({ from: sw.id, kind: 'false', label: '該当なし' });
          return out;
        });
      default:
        return simple(node, preds);
    }
  };

  let title;
  try {
    let stmts = [];
    let exprBody = null;
    const startDefs = [];
    const rootScope = new Scope(null, true);
    if (target.type === 'Program') {
      title = '(top-level)';
      stmts = target.body;
      hoistDeclarations(binder, target.body, rootScope, typeOf);
      declareLexicals(binder, target.body, rootScope, typeOf);
    } else {
      title = target.body && Number.isInteger(target.body.start) ? clip(src.slice(target.start, target.body.start)) : clip(slice(target));
      for (const p of target.params || []) {
        for (const b of declarePattern(binder, rootScope, p, 'param', typeOf)) startDefs.push({ binding: b.id, name: b.name, type: b.type });
      }
      if (target.body && target.body.type === 'BlockStatement') {
        stmts = target.body.body;
        hoistDeclarations(binder, stmts, rootScope, typeOf);
        declareLexicals(binder, stmts, rootScope, typeOf);
      } else {
        exprBody = target.body || null;
      }
    }
    scope = rootScope;

    const start = addNode('start', '開始', target, makeInfo([], [], startDefs), [], true);
    let preds = [{ from: start.id }];
    if (exprBody) {
      const n = addNode('jump', clip(`return ${slice(exprBody)}`), exprBody, makeInfo([exprBody], [{ role: '値', expr: exprBody }], [], true), preds);
      if (n) {
        exits.push({ from: n.id });
        preds = [];
      }
    } else {
      preds = seq(stmts, preds, 0);
    }
    const returnType = target.type !== 'Program' && target.returnType && target.returnType.typeAnnotation ? clip(slice(target.returnType.typeAnnotation), 24) : '';
    const endInfo = target.type === 'Program' ? noInfo : { ...noInfo, inputs: [{ id: 'ret', role: '戻り値', text: returnType, reads: [], isReturn: true }] };
    const end = addNode('end', '終了', { loc: target.loc ? { start: target.loc.end, end: target.loc.end } : null }, endInfo, [...preds, ...exits], true);
    end.line = endLineOf(target);
  } catch (e) {
    warnings.push({ type: 'flow-error', message: `制御フローの作成を途中で打ち切りました: ${String((e && e.message) || e)}` });
  }

  for (const err of file.errors || []) {
    warnings.push({ type: 'parse-error', message: String(err.message || err), line: err.loc ? err.loc.line : undefined });
  }
  if (truncated) warnings.push({ type: 'flow-node-limit', message: `文が多いため、先頭の ${maxNodes} 件だけ表示します` });
  if (depthExceeded) warnings.push({ type: 'flow-depth-limit', message: `深くネストした部分（深さ ${MAX_FLOW_DEPTH} 超）は表示しません` });
  if (dataDepthExceeded) warnings.push({ type: 'flow-depth-limit', message: '式の入れ子が深いため、一部の変数の読み書きを追っていません' });

  // 入口から辿れない文（return や throw の後ろなど）に印を付ける
  const out = new Map();
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e.to);
  }
  const reached = new Set(nodes.length ? [nodes[0].id] : []);
  const queue = nodes.length ? [nodes[0].id] : [];
  while (queue.length) {
    for (const to of out.get(queue.pop()) || []) {
      if (!reached.has(to)) {
        reached.add(to);
        queue.push(to);
      }
    }
  }
  for (const n of nodes) n.unreachable = !reached.has(n.id);

  // 変数の値の流れ（どの定義が、どの読み出しに届くか）
  let dataWires = [];
  try {
    const flow = buildDataflow(nodes, edges);
    dataWires = flow.wires;
    warnings.push(...flow.warnings);
  } catch (e) {
    warnings.push({ type: 'flow-error', message: `変数の流れの解析を打ち切りました: ${String((e && e.message) || e)}` });
  }

  return { title: title || '', nodes, edges, dataWires, warnings };
}
