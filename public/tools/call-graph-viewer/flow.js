// 関数（または (top-level)）の本体から、1 操作 = 1 ノードの制御フローを作る。DOM にもパーサにも依存しない。
// 呼び出し・生成は、評価順に独立したノードにし、結果を配線でつなぐ。変数の宣言・代入は、専用のノードにする
import { childNodes, calleeText, callKey } from './ast-util.js';
import { typeFromText, typeOfExpr, collectFieldTypes, qualifiedBuiltinName, isBuiltinType as isBuiltinTypeName } from './types.js';
import { normalizeLineBreaks } from './normalize.js';
import { MAX_SOURCE_LENGTH } from './analyze.js';
import {
  Scope, createBinder, patternIdentifiers, declarePattern, hoistDeclarations, declareLexicals,
  scan as scanData, scanPatternDefaults, scanTarget, expressionChildren, visibleBindings, VARIABLE_KINDS,
} from './bindings.js';
import { buildDataflow } from './dataflow.js';

export const MAX_FLOW_NODES = 500;
export const MAX_FLOW_DEPTH = 200;
export const MAX_FLOW_CALLS = 8;
export const MAX_FLOW_LABEL = 60;
export const MAX_FLOW_ARGS = 6;
export const MAX_FLOW_SLOT_LABEL = 40;
export const MAX_FLOW_OPS = 60;

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassMethod', 'ClassPrivateMethod', 'ObjectMethod']);
const CALL_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression']);
const LOOP_TYPES = new Set(['ForStatement', 'WhileStatement', 'DoWhileStatement', 'ForInStatement', 'ForOfStatement']);
const LOGICAL_ASSIGN = /^(\|\||&&|\?\?)=$/;
const CALL_KINDS = new Set(['new', 'method', 'func']);
// 実行の順番を表さない「準備」のノード。値の線だけでつなぎ、図の実行線には載せない
export const PURE_KINDS = new Set(['binop', 'unop', 'array', 'object', 'prop', 'closure', 'declare']);
// 編集で差し替えられる演算子の組。同じ組の中でだけ入れ替える
const OPERATOR_GROUPS = [['+', '-', '*', '/', '%', '**'], ['==', '!=', '===', '!==', '<', '<=', '>', '>=']];
const COMPARISONS = new Set(['==', '!=', '===', '!==', '<', '<=', '>', '>=', 'in', 'instanceof']);

export const MAX_FLOW_FIELDS = 40;
const MAX_WRITE_SCAN_NODES = 50000;
const MEMBER_FIELD_TYPES = new Set(['ClassProperty', 'ClassPrivateProperty', 'ClassAccessorProperty']);

const memberName = (key) => (!key ? null : key.type === 'Identifier' ? key.name : key.type === 'PrivateName' && key.id ? `#${key.id.name}` : null);

// target を含む、最も内側のクラス
function enclosingClass(program, target) {
  let cls = null;
  const stack = [program];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n.type !== 'string') continue;
    if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.start <= target.start && n.end >= target.end && (!cls || n.start >= cls.start)) cls = n;
    for (const c of childNodes(n)) stack.push(c);
  }
  return cls;
}

// クラスのフィールド名（宣言したものと、this.名前 として使われているもの。メソッド名は除く）
function classFieldNames(cls) {
  if (!cls || !cls.body) return [];
  const members = cls.body.body || [];
  const methods = new Set();
  const names = [];
  const add = (name) => {
    if (name && !names.includes(name) && names.length < MAX_FLOW_FIELDS) names.push(name);
  };
  for (const m of members) {
    if ((m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod') && !m.computed && m.kind === 'method') methods.add(memberName(m.key));
  }
  for (const m of members) if (MEMBER_FIELD_TYPES.has(m.type) && !m.computed) add(memberName(m.key));
  const walk = [cls.body];
  while (walk.length) {
    const n = walk.pop();
    if (n.type === 'MemberExpression' && !n.computed && n.object && n.object.type === 'ThisExpression') {
      const name = memberName(n.property);
      if (name && !methods.has(name)) add(name);
    }
    const kids = [...childNodes(n)];
    for (let i = kids.length - 1; i >= 0; i--) walk.push(kids[i]);
  }
  return names;
}

const emptyFlow = (warnings, title = '') => ({ title, nodes: [], edges: [], dataWires: [], scopes: {}, bindings: {}, warnings });
const emptyPlan = { ops: [], direct: [] };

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
  const frames = [];
  let truncated = false;
  let depthExceeded = false;
  let dataDepthExceeded = false;

  const slice = (n) => (n && Number.isInteger(n.start) && Number.isInteger(n.end) ? src.slice(n.start, n.end) : '');
  const rangeOf = (n) => (n && Number.isInteger(n.start) && Number.isInteger(n.end) && n.start <= n.end ? [n.start, n.end] : null);
  // 編集で書き換えられるリテラル（数値・文字列・真偽値）
  const literalEdit = (n) => {
    const range = rangeOf(n);
    if (!range) return null;
    if (n.type === 'NumericLiteral') return { kind: 'number', range, text: slice(n) };
    if (n.type === 'BooleanLiteral') return { kind: 'boolean', range, text: String(n.value) };
    if (n.type === 'StringLiteral') {
      const q = slice(n).charAt(0);
      return { kind: 'string', range, text: String(n.value), quote: q === "'" ? "'" : '"' };
    }
    return null;
  };
  // 演算子の文字の範囲。前後が空白と括弧だけのときに限る（コメントなどが混ざるときは、編集しない）
  const operatorEdit = (n) => {
    const group = OPERATOR_GROUPS.find((g) => g.includes(n.operator));
    const l = n.left;
    const r = n.right;
    if (!group || !l || !r || !Number.isInteger(l.end) || !Number.isInteger(r.start) || r.start < l.end) return null;
    const between = src.slice(l.end, r.start);
    const i = between.indexOf(n.operator);
    if (i < 0 || between.slice(0, i).replace(/[\s()]/g, '') !== '' || between.slice(i + n.operator.length).replace(/[\s()]/g, '') !== '') return null;
    return { range: [l.end + i, l.end + i + n.operator.length], text: n.operator, options: group };
  };
  const clip = (text, max = MAX_FLOW_LABEL) => {
    const t = text.replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  };
  const lineOf = (n) => (n && n.loc ? n.loc.start.line : 1);
  const endLineOf = (n) => (n && n.loc ? n.loc.end.line : 1);

  // --- 変数（スコープ）---
  const binder = createBinder();
  let scope = new Scope(null, true);
  // target を含むクラスと、そのフィールドの型（this.items.push の受け手の型を求める）
  let cls = null;
  try {
    cls = target.type === 'Program' ? null : enclosingClass(file.program, target);
  } catch (e) {
    warnings.push({ type: 'flow-error', message: `クラスの特定に失敗しました: ${String((e && e.message) || e)}` });
  }
  const className = cls && cls.id && cls.id.name ? cls.id.name : null;
  const fieldTypes = cls ? collectFieldTypes(cls, className) : new Map();
  const typeOf = (id) => (id && id.typeAnnotation && id.typeAnnotation.typeAnnotation ? clip(slice(id.typeAnnotation.typeAnnotation), 24) : null);
  const inferType = (init) => {
    if (!init) return null;
    switch (init.type) {
      case 'NewExpression': return init.callee && init.callee.type === 'Identifier' ? init.callee.name : null;
      case 'NumericLiteral': return 'number';
      case 'StringLiteral':
      case 'TemplateLiteral': return 'string';
      case 'BooleanLiteral': return 'boolean';
      case 'ArrayExpression': return 'Array';
      case 'ObjectExpression': return 'object';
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
  // ノードの位置で見える変数の一覧（プルダウンの候補）。スコープごとに 1 度だけ作る
  const scopeIds = new Map();
  const scopeTable = {};
  const scopeIdOf = (sc) => {
    let id = scopeIds.get(sc);
    if (!id) {
      id = `s${scopeIds.size}`;
      scopeIds.set(sc, id);
      scopeTable[id] = visibleBindings(sc).map((b) => b.id);
    }
    return id;
  };

  // --- 式から、取り出す操作（呼び出し・生成）を求める ---
  // 評価順（引数が先、呼び出しが後）に並べる。実行されないことがある呼び出し（&& || ?? ?: ?.）と、入れ子の関数の中は、取り出さない
  const planOps = (root) => {
    if (!root) return emptyPlan;
    const ops = [];
    const walk = (n, cond, depth = 0) => {
      if (!n || typeof n.type !== 'string') return [];
      if (FUNCTION_TYPES.has(n.type)) {
        // 関数式・アロー関数は、実行されないことがあるとき以外は、関数値のノードにする（中は、別の図）
        if (cond || (n.type !== 'FunctionExpression' && n.type !== 'ArrowFunctionExpression')) return [];
        if (ops.length >= MAX_FLOW_OPS) return [];
        const op = { node: n, kind: 'closure', callee: null, objOps: [], argOps: [], operands: [], awaitNode: null };
        ops.push(op);
        return [op];
      }
      if (depth > MAX_FLOW_DEPTH) {
        dataDepthExceeded = true;
        return [];
      }
      const down = (m, c) => walk(m, c, depth + 1);
      // 代入・更新の対象は、値の読み出しではない。対象の中で評価される式（obj.x の obj や、[key]）だけを取り出す
      const writeTargetOps = (target, c) => {
        if (target.type === 'MemberExpression') return [...down(target.object, c), ...(target.computed ? down(target.property, c) : [])];
        if (target.type === 'ArrayPattern' || target.type === 'ObjectPattern') return [];
        return down(target, c);
      };
      const operand = (role, expr, extra = {}) => ({ role, expr, ops: down(expr, false), ...extra });
      // 取り出す操作の数に上限がある。超えたら、この操作は取り出さず、中で取り出した操作を、外側へ渡す
      const extract = (node, kind, operands, extra = {}) => {
        if (ops.length >= MAX_FLOW_OPS) return operands.flatMap((o) => o.ops);
        const op = { node, kind, callee: null, objOps: [], argOps: [], operands, awaitNode: null, ...extra };
        ops.push(op);
        return [op];
      };
      switch (n.type) {
        case 'OptionalCallExpression':
        case 'OptionalMemberExpression':
          return [];
        case 'LogicalExpression':
          return [...down(n.left, cond), ...down(n.right, true)];
        case 'ConditionalExpression':
          return [...down(n.test, cond), ...down(n.consequent, true), ...down(n.alternate, true)];
        case 'AssignmentExpression': {
          const left = writeTargetOps(n.left, cond);
          return [...left, ...down(n.right, cond || LOGICAL_ASSIGN.test(n.operator))];
        }
        case 'UpdateExpression':
          return writeTargetOps(n.argument, cond);
        case 'MemberExpression': {
          if (cond || n.computed || !n.object || n.object.type !== 'ThisExpression') break;
          const name = memberName(n.property);
          if (!name) break;
          return extract(n, 'prop', [], { fieldName: name });
        }
        case 'AwaitExpression': {
          const d = down(n.argument, cond);
          if (d.length === 1 && d[0].node === n.argument && CALL_KINDS.has(d[0].kind)) d[0].awaitNode = n;
          return d;
        }
        case 'BinaryExpression': {
          if (cond || n.left.type === 'PrivateName') break;
          return extract(n, 'binop', [operand('左辺', n.left), operand('右辺', n.right)], { resultType: COMPARISONS.has(n.operator) ? 'boolean' : null });
        }
        case 'ArrayExpression': {
          if (cond) break;
          const els = n.elements.filter(Boolean);
          const shown = els.slice(0, MAX_FLOW_ARGS).map((e) => operand('要素', e));
          const rest = els.slice(MAX_FLOW_ARGS);
          if (rest.length) shown.push({ role: '要素', text: `ほか ${rest.length} 件`, exprs: rest, ops: rest.flatMap((e) => down(e, false)) });
          return extract(n, 'array', shown, { resultType: 'Array' });
        }
        case 'ObjectExpression': {
          if (cond) break;
          const keyName = (p) => {
            if (p.computed) return `[${clip(slice(p.key), 12)}]`;
            return p.key.type === 'Identifier' ? p.key.name : p.key.type === 'StringLiteral' || p.key.type === 'NumericLiteral' ? String(p.key.value) : clip(slice(p.key), 12);
          };
          const member = (p) => {
            if (p.type === 'SpreadElement') return { role: '…', expr: p, ops: down(p.argument, false) };
            if (p.type === 'ObjectProperty') return { role: keyName(p), expr: p.value, ...(p.shorthand === true && !p.computed && p.key.type === 'Identifier' ? { shorthandKey: p.key.name } : {}), ops: [...(p.computed ? down(p.key, false) : []), ...down(p.value, false)] };
            return { role: keyName(p), text: 'ƒ', expr: p, ops: [] };
          };
          const shown = n.properties.slice(0, MAX_FLOW_ARGS).map(member);
          const rest = n.properties.slice(MAX_FLOW_ARGS);
          if (rest.length) {
            const more = rest.map(member);
            shown.push({ role: '…', text: `ほか ${rest.length} 件`, exprs: more.map((m) => m.expr), ops: more.flatMap((m) => m.ops) });
          }
          return extract(n, 'object', shown, { resultType: 'object' });
        }
        case 'UnaryExpression': {
          if (n.operator === 'delete') return [];
          if (cond) break;
          return extract(n, 'unop', [operand('値', n.argument)], { resultType: n.operator === '!' ? 'boolean' : n.operator === 'typeof' ? 'string' : null });
        }
        case 'CallExpression':
        case 'NewExpression': {
          if (cond) return [];
          const callee = n.callee;
          const isMember = !!callee && callee.type === 'MemberExpression' && !callee.computed;
          const extractable = !!callee && (callee.type === 'Identifier' || isMember || callee.type === 'Super' || callee.type === 'Import');
          if (!extractable) break;
          const objOps = isMember ? down(callee.object, false) : [];
          const argOps = (n.arguments || []).map((a) => down(a, false));
          // 取り出す操作の数に上限がある。超えたら、この呼び出しは取り出さず、中で取り出した操作を、外側へ渡す
          if (ops.length >= MAX_FLOW_OPS) return [...objOps, ...argOps.flat()];
          const op = { node: n, kind: n.type === 'NewExpression' ? 'new' : isMember ? 'method' : 'func', callee, objOps, argOps, awaitNode: null };
          ops.push(op);
          return [op];
        }
      }
      const kids = [...expressionChildren(n)].sort((a, b) => a.start - b.start);
      return kids.flatMap((k) => down(k, cond));
    };
    const direct = walk(root, false);
    return { ops, direct };
  };

  const opName = (op) => {
    if (op.kind === 'binop' || op.kind === 'unop') return op.node.operator;
    if (op.kind === 'prop') return op.fieldName;
    if (op.kind === 'closure') return closureName(op.node);
    if (op.kind === 'array') return '配列';
    if (op.kind === 'object') return 'オブジェクト';
    const c = op.callee;
    if (op.kind === 'method') return c.property.type === 'PrivateName' ? `#${c.property.id.name}` : c.property.name || '…';
    if (op.kind === 'new') return clip(slice(c), 20);
    return c.type === 'Identifier' ? c.name : c.type === 'Super' ? 'super' : 'import';
  };
  const opToken = (op) => {
    if (op.kind === 'prop') return `‹${op.fieldName}›`;
    if (op.kind === 'closure') return '‹ƒ›';
    if (op.kind === 'array') return '‹[…]›';
    if (op.kind === 'object') return '‹{…}›';
    return `‹${op.kind === 'new' ? 'new ' : ''}${op.kind === 'binop' || op.kind === 'unop' ? clip(slice(op.node), 16) : opName(op)}›`;
  };
  const isCall = (op) => CALL_KINDS.has(op.kind);
  // メソッド実行のヘッダ用の名前。受け手の型が分かれば、型つき（Cart.add・Array.push）。組み込みの型は、表にあるメソッドだけ
  const typedMethodTitle = (op) => {
    const c = op.callee;
    const name = opName(op);
    if (op.kind !== 'method' || c.computed || c.property.type === 'PrivateName') return name;
    const type = typeOfExpr(c.object, {
      className,
      varType: (n) => {
        const b = scope.lookup(n);
        return b ? typeFromText(b.type) : null;
      },
      fieldType: (n) => fieldTypes.get(n) || null,
    });
    if (!type) return name;
    return isBuiltinTypeName(type) ? qualifiedBuiltinName(type, name) || name : `${type}.${name}`;
  };
  const closureName = (fn) => (fn.id && fn.id.name ? fn.id.name : `ƒ (${lineOf(fn)}行目)`);

  // 式のソースを、取り出した操作の跡に目印（‹total›）を置いたテキストにする
  const textOf = (expr, direct) => {
    if (!expr || !Number.isInteger(expr.start) || !Number.isInteger(expr.end)) return '';
    const reps = direct
      .map((d) => { const n = d.op.awaitNode || d.op.node; return { start: n.start, end: n.end, token: opToken(d.op) }; })
      .filter((r) => r.start >= expr.start && r.end <= expr.end)
      .sort((a, b) => a.start - b.start);
    let out = '';
    let cur = expr.start;
    for (const r of reps) {
      if (r.start < cur) continue;
      out += src.slice(cur, r.start) + r.token;
      cur = r.end;
    }
    return out + src.slice(cur, expr.end);
  };

  // 取り出さなかった呼び出し（実行されないことがあるもの）と、入れ子の関数を、ソース順に集める
  const scanInline = (roots, skip) => {
    const calls = [];
    const nested = [];
    const stack = [];
    for (let i = roots.length - 1; i >= 0; i--) if (roots[i]) stack.push(roots[i]);
    while (stack.length) {
      const n = stack.pop();
      if (skip.has(n)) continue;
      if (FUNCTION_TYPES.has(n.type)) {
        const name = n.id && n.id.name ? n.id.name : n.key && n.key.name ? n.key.name : null;
        if (Number.isInteger(n.start) && Number.isInteger(n.end)) nested.push({ label: name ? `ƒ ${name}` : `ƒ (${lineOf(n)}行目)`, range: [n.start, n.end], line: lineOf(n) });
        continue;
      }
      if (CALL_TYPES.has(n.type)) {
        calls.push({ text: calleeText(src, n).display, offset: n.callee && Number.isInteger(n.callee.start) ? n.callee.start : n.start, callId: callKey(n) });
      }
      const kids = [...childNodes(n)];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    const order = calls.map((_, i) => i).sort((a, b) => calls[a].offset - calls[b].offset || a - b);
    return { calls: order.map((i) => calls[i]), nested };
  };

  // --- ノード ---
  // info: { calls, nested, inputs, outputs, title?, op?, awaited? }。preds: まだ行き先のない矢印（{ from, kind, label }）。新しいノードに接続する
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
      ...(info.title ? { title: info.title } : {}),
      ...(info.op ? { op: info.op } : {}),
      ...(info.awaited ? { awaited: true } : {}),
      ...(info.field ? { field: info.field } : {}),
      ...(PURE_KINDS.has(kind) ? { pure: true } : {}),
      line: lineOf(astNode),
      endLine: endLineOf(astNode),
      calls: info.calls.slice(0, MAX_FLOW_CALLS),
      callsMore: Math.max(0, info.calls.length - MAX_FLOW_CALLS),
      nested: info.nested.slice(0, MAX_FLOW_CALLS),
      nestedMore: Math.max(0, info.nested.length - MAX_FLOW_CALLS),
      inputs: info.inputs,
      outputs: info.outputs,
      scope: scopeIdOf(scope),
      unreachable: false,
    });
    for (const p of preds) edges.push({ from: p.from, to: id, kind: p.kind || 'next', ...(p.label ? { label: p.label } : {}) });
    return nodes[nodes.length - 1];
  };
  const noInfo = { calls: [], nested: [], inputs: [], outputs: [] };
  const link = (from, to, kind, label) => edges.push({ from, to, kind, ...(label ? { label } : {}) });

  // ノードの情報を作る。
  // specs: 入力スロットにする式（{ role, expr | exprs | text | targetOf, direct, optional?, patternDefaults?, targets?, mode?, run? }）。direct は、式の中で取り出した操作（その結果の配線を受ける）
  // opts: { defs（このノードが定義する変数）, result（呼び出しの戻り値の出力）, selfCall, meta, roots }
  const makeInfo = (specs, { defs = [], result = null, selfCall = null, meta = {}, roots = null } = {}) => {
    const slots = [];
    const defMap = new Map(defs.map((d) => [d.binding, d]));
    const ctx = { depth: 0, exceeded: false, nested: 0 };
    const allSkip = new Set();
    for (const sp of specs) {
      const direct = sp.direct || [];
      const skip = new Set(direct.map((d) => d.op.node));
      for (const n of skip) allSkip.add(n);
      const slot = { id: `i${slots.length}`, role: sp.role, text: '', reads: [], values: direct.map((d) => d.id), optional: sp.optional === true };
      const hooks = {
        binder,
        typeOf,
        skip: (n) => skip.has(n),
        read: (b, name, sl) => {
          if (!b || b.fnDepth > 1 || !sl) return;
          if (!sl.reads.some((r) => r.binding === b.id)) sl.reads.push({ binding: b.id, name });
        },
        write: (b, name, sl, mode) => {
          if (!b || b.fnDepth > 1) return;
          defMap.set(b.id, { binding: b.id, name, type: b.type, mode });
        },
      };
      const main = sp.targetOf || sp.expr;
      let text = sp.text !== undefined ? sp.text : textOf(main, direct);
      // 式が識別子そのものなら、プルダウン（候補は、そのノードの位置でスコープに入っている変数）にする
      if (!sp.exprs && main && main.type === 'Identifier') {
        const b = scope.lookup(main.name);
        if (b && VARIABLE_KINDS.has(b.kind) && b.fnDepth <= 1) {
          slot.variable = { name: main.name, binding: b.id };
          const range = rangeOf(main);
          if (range && slice(main) === main.name) slot.variable.range = range;
          // 書き込み先は、const の変数に差し替えられない。省略形のプロパティ（{ x }）は、キーを保って { x: y } に展開する
          if (sp.targetOf) slot.variable.write = true;
          if (sp.shorthandKey && sp.shorthandKey === main.name) slot.variable.shorthandKey = sp.shorthandKey;
          text = main.name;
        }
      } else if (!sp.exprs && !sp.targetOf && main) {
        const lit = literalEdit(main);
        if (lit) slot.literal = lit;
      }
      slot.text = clip(text, MAX_FLOW_SLOT_LABEL);
      if (sp.capture) slot.capture = true;
      if (sp.run) sp.run(slot, hooks, ctx);
      else if (sp.targetOf) scanTarget(sp.targetOf, scope, slot, hooks, ctx, sp.mode || 'assign');
      else if (sp.exprs) for (const e of sp.exprs) scanData(e, scope, slot, hooks, ctx);
      else if (sp.expr) scanData(sp.expr, scope, slot, hooks, ctx);
      if (sp.patternDefaults) scanPatternDefaults(sp.patternDefaults, scope, slot, hooks, ctx);
      for (const t of sp.targets || []) scanTarget(t, scope, slot, hooks, ctx, 'assign');
      slots.push(slot);
    }
    if (ctx.exceeded) dataDepthExceeded = true;
    for (const slot of slots) if (slot.capture) slot.text = clip(slot.reads.map((r) => r.name).join(', '), MAX_FLOW_SLOT_LABEL);

    const scanRoots = roots || specs.flatMap((sp) => sp.exprs || (sp.expr ? [sp.expr] : []));
    const inline = scanInline(scanRoots, allSkip);
    const outputs = [...defMap.values()].map((d, i) => ({ id: `o${i}`, name: d.name, type: d.type || null, binding: d.binding }));
    if (result) outputs.push({ id: 'r', name: '戻り値', type: result.type || null, binding: null, special: 'result' });
    return {
      ...meta,
      calls: [...(selfCall ? [selfCall] : []), ...inline.calls],
      nested: inline.nested,
      inputs: slots.filter((x) => !x.optional || x.reads.length > 0 || x.values.length > 0).map(({ optional, ...rest }) => rest),
      outputs,
    };
  };

  // 取り出した操作を、評価順のノードの列にする。残りの式のために、操作ごとのノード ID を返す
  const emitOp = (op, preds, nodeOf, labels) => {
    const directOf = (list) => list.filter((o) => nodeOf.has(o)).map((o) => ({ op: o, id: nodeOf.get(o) }));
    const args = op.node.arguments || [];
    const specs = [];
    for (const o of op.operands || []) specs.push({ role: o.role, expr: o.expr, direct: directOf(o.ops), ...(o.text !== undefined ? { text: o.text } : {}), ...(o.exprs ? { exprs: o.exprs } : {}), ...(o.shorthandKey ? { shorthandKey: o.shorthandKey } : {}) });
    if (op.kind === 'method') specs.push({ role: '対象', expr: op.callee.object, direct: directOf(op.objOps) });
    if (isCall(op)) args.slice(0, MAX_FLOW_ARGS).forEach((a, i) => specs.push({ role: '引数', expr: a, direct: directOf(op.argOps[i]) }));
    if (isCall(op) && args.length > MAX_FLOW_ARGS) {
      specs.push({ role: '引数', text: `ほか ${args.length - MAX_FLOW_ARGS} 件`, exprs: args.slice(MAX_FLOW_ARGS), direct: op.argOps.slice(MAX_FLOW_ARGS).flatMap(directOf) });
    }
    const callee = op.callee;
    // 関数値は、本体で読む外側の変数（捕獲する変数）を、1 つの入力にする。本体の中は、別の図で見る
    if (op.kind === 'closure') specs.push({ role: '捕獲', expr: op.node, optional: true, capture: true, direct: [] });
    const info = makeInfo(specs, {
      result: { type: op.kind === 'new' ? opName(op) : op.resultType || null },
      selfCall: isCall(op) ? { text: calleeText(src, op.node).display, offset: callee && Number.isInteger(callee.start) ? callee.start : op.node.start, callId: callKey(op.node) } : null,
      meta: { title: typedMethodTitle(op), awaited: !!op.awaitNode },
    });
    if (op.kind === 'closure') info.outputs = [{ id: 'r', name: '関数', type: null, binding: null, special: 'result' }];
    if (op.kind === 'prop') {
      // フィールド名は、ドットの後ろの識別子だけを書き換える（this[k] や #private は、差し替えない）
      const prop = op.node.property;
      const fieldRange = !op.node.computed && prop && prop.type === 'Identifier' && slice(prop) === op.fieldName ? rangeOf(prop) : null;
      info.inputs = [{ id: 'i0', role: 'フィールド', text: op.fieldName, reads: [], values: [], variable: { name: op.fieldName, binding: `field:${op.fieldName}`, ...(fieldRange ? { range: fieldRange } : {}) } }];
      info.outputs = [{ id: 'r', name: op.fieldName, type: null, binding: null, special: 'result' }];
    }
    const made = addNode(op.kind, labels.get(op) || clip(slice(op.awaitNode || op.node)), op.node, info, preds);
    if (made && op.kind === 'binop') {
      const operator = operatorEdit(op.node);
      if (operator) made.edit = { operator };
    }
    return made;
  };
  // prepared: 実行線から外して、使う側のノードの入力として表示する（元の辺は、変数の流れの解析のために残す）
  const lowerPlan = (plan, preds, labels = new Map(), prepared = false) => {
    const nodeOf = new Map();
    let cur = preds;
    let first = null;
    for (const op of plan.ops) {
      const n = emitOp(op, cur, nodeOf, labels);
      if (!n) break;
      if (prepared) n.pure = true;
      nodeOf.set(op, n.id);
      if (first === null) first = n.id;
      cur = [{ from: n.id }];
    }
    return { preds: cur, first, direct: plan.direct.filter((op) => nodeOf.has(op)).map((op) => ({ op, id: nodeOf.get(op) })) };
  };

  // --- 式の文・宣言 ---
  const declDefsFor = (d) => {
    const ids = patternIdentifiers(d.id);
    const out = [];
    for (const id of ids) {
      const b = scope.lookup(id.name);
      if (!b) continue;
      if (!b.type && ids.length === 1 && d.id.type === 'Identifier') b.type = inferType(d.init);
      out.push({ binding: b.id, name: id.name, type: b.type });
    }
    return out;
  };
  // 関数の中で、代入・更新される名前（入れ子の関数の中も含む。同名の別の変数も区別しない保守的な集合）。調べきれないときは null
  let writtenNames;
  const writtenNamesOf = () => {
    if (writtenNames !== undefined) return writtenNames;
    const names = new Set();
    const stack = [target];
    let seen = 0;
    while (stack.length) {
      const n = stack.pop();
      if (++seen > MAX_WRITE_SCAN_NODES) return (writtenNames = null);
      const lhs = n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : (n.type === 'ForInStatement' || n.type === 'ForOfStatement') && n.left.type !== 'VariableDeclaration' ? n.left : null;
      if (lhs && lhs.type === 'Identifier') names.add(lhs.name);
      else if (lhs && (lhs.type === 'ArrayPattern' || lhs.type === 'ObjectPattern')) for (const id of patternIdentifiers(lhs)) names.add(id.name);
      for (const k of childNodes(n)) stack.push(k);
    }
    return (writtenNames = names);
  };
  // 関数の中の識別子の数（名前ごと）。同名の別の変数も数える、保守的な数え方
  let identifierCounts;
  const identifierCountsOf = () => {
    if (identifierCounts !== undefined) return identifierCounts;
    const counts = new Map();
    const stack = [target];
    let seen = 0;
    while (stack.length) {
      const n = stack.pop();
      if (++seen > MAX_WRITE_SCAN_NODES) return (identifierCounts = null);
      if (n.type === 'Identifier') counts.set(n.name, (counts.get(n.name) || 0) + 1);
      for (const k of childNodes(n)) stack.push(k);
    }
    return (identifierCounts = counts);
  };
  // 宣言した名前が、宣言の外で使われていないか。調べきれないときは、使われているものとする
  const unusedDeclarators = (declarators) => {
    const counts = identifierCountsOf();
    if (counts === null) return false;
    const own = new Map();
    for (const d of declarators) for (const id of patternIdentifiers(d.id)) own.set(id.name, (own.get(id.name) || 0) + 1);
    return [...own].every(([name, n]) => (counts.get(name) || 0) <= n);
  };
  // 宣言の削除の編集情報。文だけの宣言は文ごと、複数の宣言の一部は、その宣言とカンマだけを消す
  const declarationRemoveEdit = (decl, d) => {
    if (decl.declare || !listed.has(decl) || !unusedDeclarators([d])) return null;
    const list = decl.declarations;
    if (list.length === 1) {
      const range = rangeOf(decl);
      return range ? { range } : null;
    }
    const i = list.indexOf(d);
    const range = i === list.length - 1 ? [list[i - 1].end, d.end] : [d.start, list[i + 1].start];
    return Number.isInteger(range[0]) && Number.isInteger(range[1]) ? { range, mode: 'part' } : null;
  };
  // const / let の切替の編集情報。キーワードの範囲と、const にできるか
  const declKindEdit = (decl) => {
    if ((decl.kind !== 'const' && decl.kind !== 'let') || decl.declare || !Number.isInteger(decl.start)) return null;
    if (src.slice(decl.start, decl.start + decl.kind.length) !== decl.kind) return null;
    let reason = null;
    if (decl.kind === 'let') {
      const written = writtenNamesOf();
      const names = decl.declarations.flatMap((d) => patternIdentifiers(d.id).map((id) => id.name));
      if (decl.declarations.some((d) => !d.init)) reason = '初期値がないため、const にできません';
      else if (written === null) reason = '再代入があるか、調べきれませんでした';
      else if (names.some((nm) => written.has(nm))) reason = '再代入されているため、const にできません';
    }
    return { range: [decl.start, decl.start + decl.kind.length], kind: decl.kind, canConst: reason === null, ...(reason ? { reason } : {}), shared: decl.declarations.length > 1 };
  };
  // switchable: 文として書かれた宣言だけ、const / let を切り替えられる（for の頭の宣言は、切り替えない）
  const emitDeclaration = (decl, preds, label, switchable = false) => {
    let cur = preds;
    const many = decl.declarations.length > 1;
    for (const d of decl.declarations) {
      const lw = lowerPlan(d.init ? planOps(d.init) : emptyPlan, cur);
      const specs = d.init ? [{ role: '初期値', expr: d.init, direct: lw.direct, patternDefaults: d.id }] : [];
      const n = addNode('declare', many ? clip(`${decl.kind} ${slice(d)}`) : label, d, makeInfo(specs, { defs: declDefsFor(d), meta: { title: clip(slice(d.id), 20), op: decl.kind } }), lw.preds);
      if (!n) return lw.preds;
      const declKind = switchable ? declKindEdit(decl) : null;
      const remove = switchable ? declarationRemoveEdit(decl, d) : null;
      if (declKind || remove) n.edit = { ...(declKind ? { declKind } : {}), ...(remove ? { remove } : {}) };
      cur = [{ from: n.id }];
    }
    return cur;
  };
  const emitAssign = (expr, lw, label) => {
    const { left, right } = expr;
    const rightDirect = lw.direct.filter((d) => d.op.node.start >= right.start);
    const leftDirect = lw.direct.filter((d) => d.op.node.start < right.start);
    const specs = [];
    const meta = { op: expr.operator };
    let kind = 'assign';
    let patternTargets = [];
    if (left.type === 'Identifier') {
      meta.title = left.name;
      specs.push({ role: '対象', targetOf: left, mode: expr.operator === '=' ? 'assign' : 'update' });
    } else if (left.type === 'MemberExpression' || left.type === 'OptionalMemberExpression') {
      kind = 'setprop';
      meta.title = !left.computed && left.property.type === 'Identifier' ? left.property.name : '[…]';
      if (!left.computed && left.object.type === 'ThisExpression' && memberName(left.property)) meta.field = memberName(left.property);
      specs.push({ role: '対象', expr: left.object, direct: leftDirect });
      if (left.computed) specs.push({ role: 'キー', expr: left.property });
    } else {
      meta.title = clip(slice(left), 20);
      patternTargets = [left];
    }
    specs.push({ role: '値', expr: right, direct: rightDirect, targets: patternTargets });
    const n = addNode(kind, label, expr, makeInfo(specs, { meta }), lw.preds);
    return n ? [{ from: n.id }] : lw.preds;
  };
  const emitUpdate = (expr, lw, label) => {
    const arg = expr.argument;
    const specs = arg.type === 'Identifier' ? [{ role: '対象', targetOf: arg, mode: 'update' }] : [{ role: '対象', expr: arg, direct: lw.direct }];
    const n = addNode('update', label, expr, makeInfo(specs, { meta: { op: expr.operator, title: arg.type === 'Identifier' ? arg.name : clip(slice(arg), 20) } }), lw.preds);
    return n ? [{ from: n.id }] : lw.preds;
  };
  const emitExprNode = (expr, lw, label) => {
    const n = addNode('expr', label, expr, makeInfo([{ role: '式', expr, direct: lw.direct }]), lw.preds);
    return n ? [{ from: n.id }] : lw.preds;
  };
  const emitExprStatement = (expr, preds, label) => {
    const plan = planOps(expr);
    // 式全体が取り出せる呼び出しなら、その操作のノードが、文そのもの
    const top = plan.direct.length === 1 && (plan.direct[0].node === expr || plan.direct[0].awaitNode === expr) ? plan.direct[0] : null;
    const lw = lowerPlan(plan, preds, top ? new Map([[top, label]]) : new Map());
    if (top) return lw.preds;
    if (expr.type === 'AssignmentExpression') return emitAssign(expr, lw, label);
    if (expr.type === 'UpdateExpression') return emitUpdate(expr, lw, label);
    return emitExprNode(expr, lw, label);
  };

  const emitSimple = (node, preds) => {
    const label = clip(slice(node));
    switch (node.type) {
      case 'ExpressionStatement': {
        const before = nodes.length;
        const out = emitExprStatement(node.expression, preds, label);
        // 文の最後に作るノードが、その文そのもの
        const range = rangeOf(node);
        // 並びの外の文（if・ループの本体）は、消すと次の文が本体になるため、空のブロックに置き換える
        if (range && nodes.length > before && !truncated) nodes[nodes.length - 1].edit = { ...(nodes[nodes.length - 1].edit || {}), remove: listed.has(node) ? { range } : { range, mode: 'body' } };
        return out;
      }
      case 'VariableDeclaration':
        return emitDeclaration(node, preds, label, true);
      case 'FunctionDeclaration':
      case 'ClassDeclaration': {
        const b = node.id ? scope.lookup(node.id.name) : null;
        const info = makeInfo([{ role: '外側の変数', text: label, expr: node, optional: true }], {
          defs: b ? [{ binding: b.id, name: b.name, type: null }] : [],
          roots: [node],
          meta: { title: node.id ? node.id.name : '' },
        });
        const n = addNode(node.type === 'FunctionDeclaration' ? 'nested' : 'class', label, node, info, preds);
        return n ? [{ from: n.id }] : preds;
      }
      case 'ImportDeclaration': {
        const n = addNode('import', label, node, { ...noInfo, title: clip(slice(node.source), 30) }, preds);
        return n ? [{ from: n.id }] : preds;
      }
      default: {
        const n = addNode('expr', label, node, makeInfo([{ role: '式', text: label, expr: node, optional: true }]), preds);
        return n ? [{ from: n.id }] : preds;
      }
    }
  };

  // --- 制御フロー ---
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
  // 文の並びの中の文だけ、その文ごと消せる（if の本体などは、消すと次の文が本体になるため）
  const listed = new Set();
  const seq = (list, preds, depth) => {
    let cur = preds;
    for (const s of list) {
      listed.add(s);
      cur = stmt(s, cur, depth);
    }
    return cur;
  };
  const loopExit = (h, frame) => [{ from: h.id, kind: 'false', label: '終わる' }, ...frame.breaks];
  const condSpecs = (expr, lw, role = '条件') => (expr ? [{ role, expr, direct: lw.direct }] : []);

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
        const allLabels = [...labels, node.label.name];
        if (LOOP_TYPES.has(body.type) || body.type === 'SwitchStatement' || body.type === 'LabeledStatement') return stmt(body, preds, depth + 1, allLabels);
        const frame = { kind: 'label', labels: allLabels, breaks: [], continues: [] };
        frames.push(frame);
        const out = stmt(body, preds, depth + 1);
        frames.pop();
        return [...out, ...frame.breaks];
      }
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
        return node.declaration && (FUNCTION_TYPES.has(node.declaration.type) || node.declaration.type === 'ClassDeclaration' || node.declaration.type === 'VariableDeclaration')
          ? stmt(node.declaration, preds, depth + 1)
          : emitSimple(node, preds);
      case 'IfStatement': {
        const lw = lowerPlan(planOps(node.test), preds, new Map(), true);
        const c = addNode('branch', clip(src.slice(node.start, node.consequent.start)), node, makeInfo(condSpecs(node.test, lw), { meta: { title: 'if' } }), lw.preds);
        if (!c) return lw.preds;
        const yes = stmt(node.consequent, [{ from: c.id, kind: 'true', label: 'はい' }], depth + 1);
        const no = node.alternate ? stmt(node.alternate, [{ from: c.id, kind: 'false', label: 'いいえ' }], depth + 1) : [{ from: c.id, kind: 'false', label: 'いいえ' }];
        return [...yes, ...no];
      }
      case 'WhileStatement': {
        const lw = lowerPlan(planOps(node.test), preds);
        const h = addNode('loop', clip(src.slice(node.start, node.body.start)), node, makeInfo(condSpecs(node.test, lw), { meta: { title: 'while' } }), lw.preds);
        if (!h) return lw.preds;
        const entry = lw.first || h.id;
        const frame = { kind: 'loop', labels, breaks: [], continues: [] };
        frames.push(frame);
        const body = stmt(node.body, [{ from: h.id, kind: 'true', label: 'くり返す' }], depth + 1);
        frames.pop();
        for (const p of [...body, ...frame.continues]) link(p.from, entry, 'loop', p.label);
        return loopExit(h, frame);
      }
      case 'ForStatement':
        return withScope(() => {
          const decl = node.init && node.init.type === 'VariableDeclaration' ? node.init : null;
          if (decl && decl.kind !== 'var') declareLexicals(binder, [decl], scope, typeOf);
          let cur = preds;
          if (decl) cur = emitDeclaration(decl, cur, clip(slice(decl)));
          else if (node.init) cur = emitExprStatement(node.init, cur, clip(slice(node.init)));
          const lw = lowerPlan(planOps(node.test), cur);
          const h = addNode('loop', clip(src.slice(node.start, node.body.start)), node, makeInfo(condSpecs(node.test, lw), { meta: { title: 'for' } }), lw.preds);
          if (!h) return lw.preds;
          // 条件の呼び出しは毎回、更新は本体のあと
          const entry = lw.first || h.id;
          const frame = { kind: 'loop', labels, breaks: [], continues: [] };
          frames.push(frame);
          const body = stmt(node.body, [{ from: h.id, kind: 'true', label: 'くり返す' }], depth + 1);
          frames.pop();
          let back = [...body, ...frame.continues];
          if (node.update) back = emitExprStatement(node.update, back, clip(slice(node.update)));
          for (const p of back) link(p.from, entry, 'loop', p.label);
          return loopExit(h, frame);
        });
      case 'ForInStatement':
      case 'ForOfStatement':
        return withScope(() => {
          const left = node.left;
          const hasDecl = left.type === 'VariableDeclaration';
          if (hasDecl && left.kind !== 'var') declareLexicals(binder, [left], scope, typeOf);
          const defs = hasDecl ? left.declarations.flatMap(declDefsFor) : [];
          const isOf = node.type === 'ForOfStatement';
          const lw = lowerPlan(planOps(node.right), preds);
          const specs = [{ role: isOf ? '反復対象' : '対象', expr: node.right, direct: lw.direct, targets: hasDecl ? [] : [left] }];
          const h = addNode('loop', clip(src.slice(node.start, node.body.start)), node, makeInfo(specs, { defs, meta: { title: isOf ? 'for-of' : 'for-in' } }), lw.preds);
          if (!h) return lw.preds;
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
        const lw = lowerPlan(planOps(node.test), [...body, ...frame.continues]);
        const c = addNode('loop', clip(`while (${slice(node.test)})`), node.test, makeInfo(condSpecs(node.test, lw), { meta: { title: 'do-while' } }), lw.preds);
        if (!c) return [...lw.preds, ...frame.breaks];
        link(c.id, firstId === null ? lw.first || c.id : firstId, 'loop', 'くり返す');
        return loopExit(c, frame);
      }
      case 'BreakStatement':
      case 'ContinueStatement': {
        const n = addNode('jump', clip(slice(node)), node, { ...noInfo, title: node.type === 'BreakStatement' ? 'break' : 'continue' }, preds);
        if (!n) return preds;
        const isContinue = node.type === 'ContinueStatement';
        const f = findFrame(node.label ? node.label.name : null, isContinue);
        if (f) (isContinue ? f.continues : f.breaks).push({ from: n.id });
        return [];
      }
      case 'ReturnStatement': {
        const lw = lowerPlan(planOps(node.argument), preds);
        // return は、実行の出口を持たない終端
        const n = addNode('jump', clip(slice(node)), node, makeInfo(condSpecs(node.argument, lw, '値'), { meta: { title: returnTitle } }), lw.preds);
        return n ? [] : lw.preds;
      }
      case 'ThrowStatement': {
        const lw = lowerPlan(planOps(node.argument), preds);
        const n = addNode('jump', clip(slice(node)), node, makeInfo(condSpecs(node.argument, lw, '例外'), { meta: { title: 'throw' } }), lw.preds);
        if (!n) return lw.preds;
        const t = findTryFrame();
        if (t) t.throws.push({ from: n.id, kind: 'exception', label: '例外' });
        return [];
      }
      case 'TryStatement': {
        const t = addNode('try', 'try', node, { ...noInfo, title: 'try' }, preds);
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
            const hc = addNode('catch', label, node.handler, makeInfo([], { defs: bs.map((b) => ({ binding: b.id, name: b.name, type: b.type })), meta: { title: 'catch' } }), [{ from: t.id, kind: 'exception', label: '例外' }, ...frame.throws]);
            if (hc) {
              // 例外は try の途中のどこからでも起きるので、データの流れでは、try の中の全てのノードから catch に届くとみなす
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
          const fin = addNode('finally', 'finally', node.finalizer, { ...noInfo, title: 'finally' }, [...after, ...(node.handler ? [] : frame.throws)]);
          if (fin) {
            fin.dataPreds = [t.id, ...blockIds, ...(catchId ? [catchId] : []), ...handlerIds];
            const finOut = stmt(node.finalizer, [{ from: fin.id }], depth + 1);
            // 正常に終わる経路が無く、throw だけが finally に入るなら、finally の後ろへは進まず、外側の try へ例外を渡す
            if (!node.handler && after.length === 0 && frame.throws.length > 0) {
              const outer = findTryFrame();
              if (outer) for (const p of finOut) outer.throws.push({ from: p.from, kind: 'exception', label: '例外' });
              after = [];
            } else after = finOut;
          }
        }
        return after;
      }
      case 'SwitchStatement':
        return withScope(() => {
          declareLexicals(binder, node.cases.flatMap((c) => c.consequent), scope, typeOf);
          const lwd = lowerPlan(planOps(node.discriminant), preds);
          const sw = addNode('branch', clip(`switch (${slice(node.discriminant)})`), node, makeInfo(condSpecs(node.discriminant, lwd, '判定値'), { meta: { title: 'switch' } }), lwd.preds);
          if (!sw) return lwd.preds;
          const frame = { kind: 'switch', labels, breaks: [], continues: [] };
          frames.push(frame);
          let prev = [];
          let hasDefault = false;
          for (const c of node.cases) {
            const fall = prev.map((p) => ({ ...p, kind: p.kind || 'fallthrough', label: p.label || 'つづく' }));
            const lwc = lowerPlan(planOps(c.test), [{ from: sw.id }, ...fall]);
            const cn = addNode('case', c.test ? clip(`case ${slice(c.test)}:`) : 'default:', c, c.test ? makeInfo(condSpecs(c.test, lwc, '値'), { meta: { title: 'case' } }) : { ...noInfo, title: 'default' }, lwc.preds);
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
        return emitSimple(node, preds);
    }
  };

  let title;
  let returnTitle = 'return';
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
    returnTitle = target.type !== 'Program' && target.returnType && target.returnType.typeAnnotation ? `return: ${clip(slice(target.returnType.typeAnnotation), 18)}` : 'return';

    const start = addNode('start', '開始', target, makeInfo([], { defs: startDefs, meta: { title: '開始' } }), [], true);
    let preds = [{ from: start.id }];
    if (exprBody) {
      const lw = lowerPlan(planOps(exprBody), preds);
      const n = addNode('jump', clip(`return ${slice(exprBody)}`), exprBody, makeInfo(condSpecs(exprBody, lw, '値'), { meta: { title: returnTitle } }), lw.preds);
      preds = n ? [] : lw.preds;
    } else {
      preds = seq(stmts, preds, 0);
    }
    // 終了ノードは、末尾まで到達する経路があるときだけ置く（return・throw は、それ自身が終端）
    if (preds.length > 0) {
      const end = addNode('end', '終了', { loc: target.loc ? { start: target.loc.end, end: target.loc.end } : null }, noInfo, preds, true);
      end.line = endLineOf(target);
    }
  } catch (e) {
    warnings.push({ type: 'flow-error', message: `制御フローの作成を途中で打ち切りました: ${String((e && e.message) || e)}` });
  }

  for (const err of file.errors || []) {
    warnings.push({ type: 'parse-error', message: String(err.message || err), line: err.loc ? err.loc.line : undefined });
  }
  if (truncated) warnings.push({ type: 'flow-node-limit', message: `ノードが多いため、先頭の ${maxNodes} 件だけ表示します` });
  if (depthExceeded) warnings.push({ type: 'flow-depth-limit', message: `深くネストした部分（深さ ${MAX_FLOW_DEPTH} 超）は表示しません` });
  if (dataDepthExceeded) warnings.push({ type: 'flow-depth-limit', message: '式の入れ子が深いため、一部の変数の読み書きを追っていません' });

  // this.名前 の読み出しのプルダウン。候補は、クラスのフィールドと、この関数の中でその名前に代入するノード
  const propNodes = nodes.filter((n) => n.kind === 'prop');
  if (propNodes.length) {
    const writers = new Map();
    for (const n of nodes) if (n.kind === 'setprop' && n.field && !writers.has(n.field)) writers.set(n.field, n.id);
    let classFields = [];
    try {
      classFields = classFieldNames(cls);
    } catch (e) {
      warnings.push({ type: 'flow-error', message: `フィールドの一覧を作れませんでした: ${String((e && e.message) || e)}` });
    }
    for (const n of propNodes) {
      const names = [n.inputs[0].variable.name, ...classFields.filter((f) => f !== n.inputs[0].variable.name)];
      n.inputs[0].options = names.map((name) => ({ name, node: writers.get(name) || null }));
    }
  }

  // 入口から辿れないノード（return や throw の後ろなど）に印を付ける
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

  // 変数の値の流れ（取り出した操作の結果の受け渡しと、どの定義がどの読み出しに届くか）
  let dataWires = [];
  try {
    const df = buildDataflow(nodes, edges);
    dataWires = df.wires;
    warnings.push(...df.warnings);
  } catch (e) {
    warnings.push({ type: 'flow-error', message: `変数の流れの解析を打ち切りました: ${String((e && e.message) || e)}` });
  }

  const bindings = {};
  for (const b of binder.bindings) if (VARIABLE_KINDS.has(b.kind)) bindings[b.id] = { name: b.name, type: b.type || null, kind: b.kind };
  return { title: title || '', nodes, edges, dataWires, scopes: scopeTable, bindings, warnings };
}
