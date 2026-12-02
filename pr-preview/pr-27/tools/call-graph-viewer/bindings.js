// 変数のスコープを解決し、式・文の中の読み書きを集める。flow.js が、データの流れ（dataflow.js）の入力を作るために使う。
// DOM にもパーサにも依存しない
import { SKIP_KEYS } from './ast-util.js';

export const MAX_SCAN_DEPTH = 300;

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassMethod', 'ClassPrivateMethod', 'ObjectMethod']);
const CALL_TYPES = new Set(['CallExpression', 'OptionalCallExpression', 'NewExpression']);
const MEMBER_TYPES = new Set(['MemberExpression', 'OptionalMemberExpression']);
const TYPE_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments', 'superTypeParameters', 'implements', 'decorators', 'predicate']);
const TS_EXPRESSION_WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSTypeAssertion', 'TSSatisfiesExpression', 'TSInstantiationExpression', 'TypeCastExpression']);
const NO_OP_TYPES = new Set(['ThisExpression', 'Super', 'MetaProperty', 'EmptyStatement', 'DebuggerStatement', 'BreakStatement', 'ContinueStatement', 'ImportDeclaration', 'ExportAllDeclaration', 'JSXText', 'TemplateElement']);
// 呼び出しや new の対象になる束縛は、値の受け渡しとして扱わない
const CALLABLE_KINDS = new Set(['function', 'class', 'import']);

// fnDepth: 関数の入れ子の深さ。束縛が、どの関数の中で宣言されたかを区別する（クロージャの読み出しと、内側のローカル変数を分ける）
export class Scope {
  constructor(parent = null, isFunction = false) {
    this.parent = parent;
    this.fnDepth = isFunction ? (parent ? parent.fnDepth + 1 : 1) : (parent ? parent.fnDepth : 1);
    this.names = new Map();
  }

  lookup(name) {
    for (let s = this; s; s = s.parent) {
      const b = s.names.get(name);
      if (b) return b;
    }
    return null;
  }
}

// プルダウンに出す、値としての変数（関数・クラス・import は含めない）
export const VARIABLE_KINDS = new Set(['param', 'var', 'let', 'const', 'catch']);

// そのスコープの位置で見える変数の束縛（内側のスコープが先。同名は、内側のものだけ）
export function visibleBindings(scope, limit = 80) {
  const seen = new Set();
  const out = [];
  for (let sc = scope; sc; sc = sc.parent) {
    for (const b of sc.names.values()) {
      if (seen.has(b.name)) continue;
      seen.add(b.name);
      if (VARIABLE_KINDS.has(b.kind)) out.push(b);
    }
  }
  return out.slice(0, limit);
}

export function createBinder() {
  let n = 0;
  const bindings = [];
  const declare = (scope, name, kind, type = null) => {
    const exist = scope.names.get(name);
    if (exist) {
      if (type && !exist.type) exist.type = type;
      return exist;
    }
    const b = { id: `b${n++}`, name, kind, type, fnDepth: scope.fnDepth };
    scope.names.set(name, b);
    bindings.push(b);
    return b;
  };
  return { declare, bindings };
}

// 分割代入・レスト・デフォルト値つきの引数の中の、変数名の Identifier を集める
export function patternIdentifiers(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern);
      break;
    case 'AssignmentPattern':
      patternIdentifiers(pattern.left, out);
      break;
    case 'RestElement':
      patternIdentifiers(pattern.argument, out);
      break;
    case 'ObjectPattern':
      for (const q of pattern.properties || []) patternIdentifiers(q.type === 'RestElement' ? q : q.value, out);
      break;
    case 'ArrayPattern':
      for (const q of pattern.elements || []) patternIdentifiers(q, out);
      break;
    case 'TSParameterProperty':
      patternIdentifiers(pattern.parameter, out);
      break;
  }
  return out;
}

export function declarePattern(binder, scope, pattern, kind, typeOf) {
  return patternIdentifiers(pattern).map((id) => binder.declare(scope, id.name, kind, typeOf ? typeOf(id) : null));
}

// 関数のスコープに巻き上げられる宣言（var と、関数の直下の関数宣言）を宣言する
export function hoistDeclarations(binder, statements, fnScope, typeOf) {
  const top = new Set(statements);
  const stack = [...statements].reverse();
  while (stack.length) {
    let st = stack.pop();
    if (!st) continue;
    if ((st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration') && st.declaration) {
      top.add(st.declaration);
      st = st.declaration;
    }
    switch (st.type) {
      case 'VariableDeclaration':
        if (st.kind === 'var') for (const d of st.declarations) declarePattern(binder, fnScope, d.id, 'var', typeOf);
        break;
      case 'FunctionDeclaration':
        if (top.has(st) && st.id) binder.declare(fnScope, st.id.name, 'function');
        break;
      case 'BlockStatement':
        stack.push(...[...st.body].reverse());
        break;
      case 'IfStatement':
        stack.push(st.alternate, st.consequent);
        break;
      case 'ForStatement':
        stack.push(st.body, st.init);
        break;
      case 'ForInStatement':
      case 'ForOfStatement':
        stack.push(st.body, st.left);
        break;
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'LabeledStatement':
        stack.push(st.body);
        break;
      case 'TryStatement':
        stack.push(st.finalizer, st.handler && st.handler.body, st.block);
        break;
      case 'SwitchStatement':
        for (const c of [...st.cases].reverse()) stack.push(...[...c.consequent].reverse());
        break;
    }
  }
}

// ブロックの直下の let・const・class・関数宣言と、import を、そのスコープに宣言する
export function declareLexicals(binder, statements, scope, typeOf) {
  for (let st of statements) {
    if (!st) continue;
    if ((st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration') && st.declaration) st = st.declaration;
    switch (st.type) {
      case 'VariableDeclaration':
        if (st.kind !== 'var') for (const d of st.declarations) declarePattern(binder, scope, d.id, st.kind, typeOf);
        break;
      case 'ClassDeclaration':
        if (st.id) binder.declare(scope, st.id.name, 'class');
        break;
      case 'FunctionDeclaration':
        if (st.id) binder.declare(scope, st.id.name, 'function');
        break;
      case 'ImportDeclaration':
        for (const sp of st.specifiers || []) if (sp.local) binder.declare(scope, sp.local.name, 'import');
        break;
    }
  }
}

const isTypeNode = (n) => n.type.startsWith('TS') && !TS_EXPRESSION_WRAPPERS.has(n.type);

// 型の注釈などを除いた、式・文の子ノード
export function* expressionChildren(node) {
  for (const k of Object.keys(node)) {
    if (SKIP_KEYS.has(k) || TYPE_KEYS.has(k)) continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const x of v) if (x && typeof x.type === 'string' && !isTypeNode(x)) yield x;
    } else if (v && typeof v.type === 'string' && !isTypeNode(v)) {
      yield v;
    }
  }
}

// hooks: { binder, typeOf, read(binding|null, name, slot), write(binding|null, name, slot, mode), skip?(node) => boolean（独立したノードに取り出した部分は、走査しない）, pinnedCall?(node) }
// slot: 読み出しを関連づける入力スロット。ctx: { depth, exceeded, nested }（走査の深さと、入れ子の関数の中にいる深さ）
export function scan(node, scope, slot, hooks, ctx) {
  if (!node || typeof node.type !== 'string') return;
  if (hooks.skip && hooks.skip(node)) return;
  if (ctx.depth >= MAX_SCAN_DEPTH) {
    ctx.exceeded = true;
    return;
  }
  ctx.depth++;
  try {
    scanNode(node, scope, slot, hooks, ctx);
  } finally {
    ctx.depth--;
  }
}

// 分割代入・デフォルト値のある引数の中の、デフォルト値の式（と、計算されたキー）を走査する
export function scanPatternDefaults(pattern, scope, slot, hooks, ctx) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'AssignmentPattern':
      scanPatternDefaults(pattern.left, scope, slot, hooks, ctx);
      scan(pattern.right, scope, slot, hooks, ctx);
      break;
    case 'RestElement':
      scanPatternDefaults(pattern.argument, scope, slot, hooks, ctx);
      break;
    case 'ObjectPattern':
      for (const q of pattern.properties || []) {
        if (q.type === 'RestElement') scanPatternDefaults(q, scope, slot, hooks, ctx);
        else {
          if (q.computed) scan(q.key, scope, slot, hooks, ctx);
          scanPatternDefaults(q.value, scope, slot, hooks, ctx);
        }
      }
      break;
    case 'ArrayPattern':
      for (const q of pattern.elements || []) scanPatternDefaults(q, scope, slot, hooks, ctx);
      break;
    case 'TSParameterProperty':
      scanPatternDefaults(pattern.parameter, scope, slot, hooks, ctx);
      break;
  }
}

// 代入の左辺（変数・分割代入・プロパティ）を走査する。mode: 'assign'（= による代入）／'update'（+= や ++ など、元の値も読む）
export function scanTarget(target, scope, slot, hooks, ctx, mode) {
  if (!target) return;
  switch (target.type) {
    case 'Identifier': {
      const b = scope.lookup(target.name);
      if (mode === 'update') hooks.read(b, target.name, slot);
      if (ctx.nested === 0) hooks.write(b, target.name, slot, mode);
      break;
    }
    case 'AssignmentPattern':
      scanTarget(target.left, scope, slot, hooks, ctx, mode);
      scan(target.right, scope, slot, hooks, ctx);
      break;
    case 'RestElement':
      scanTarget(target.argument, scope, slot, hooks, ctx, mode);
      break;
    case 'ObjectPattern':
      for (const q of target.properties || []) {
        if (q.type === 'RestElement') scanTarget(q, scope, slot, hooks, ctx, mode);
        else {
          if (q.computed) scan(q.key, scope, slot, hooks, ctx);
          scanTarget(q.value, scope, slot, hooks, ctx, mode);
        }
      }
      break;
    case 'ArrayPattern':
      for (const q of target.elements || []) scanTarget(q, scope, slot, hooks, ctx, mode);
      break;
    default:
      // obj.x = 1 のようなプロパティへの代入は、変数の定義ではない。obj などの読み出しだけを集める
      scan(target, scope, slot, hooks, ctx);
  }
}

function enterFunction(fn, scope, slot, h, ctx) {
  ctx.nested++;
  try {
    const fs = new Scope(scope, true);
    if (fn.type === 'FunctionExpression' && fn.id) h.binder.declare(fs, fn.id.name, 'function');
    for (const p of fn.params || []) declarePattern(h.binder, fs, p, 'param', h.typeOf);
    const body = fn.body;
    if (body && body.type === 'BlockStatement') {
      hoistDeclarations(h.binder, body.body, fs, h.typeOf);
      declareLexicals(h.binder, body.body, fs, h.typeOf);
    }
    for (const p of fn.params || []) scanPatternDefaults(p, fs, slot, h, ctx);
    if (body && body.type === 'BlockStatement') for (const st of body.body) scan(st, fs, slot, h, ctx);
    else scan(body, fs, slot, h, ctx);
  } finally {
    ctx.nested--;
  }
}

function scanCall(node, scope, slot, h, ctx) {
  const pin = h.pinnedCall ? h.pinnedCall(node) : null;
  const callee = node.callee;
  if (callee && callee.type === 'Identifier') {
    const b = scope.lookup(callee.name);
    if (b && !CALLABLE_KINDS.has(b.kind)) h.read(b, callee.name, slot);
  } else if (callee && MEMBER_TYPES.has(callee.type)) {
    scan(callee.object, scope, pin && pin.target ? pin.target : slot, h, ctx);
    if (callee.computed) scan(callee.property, scope, slot, h, ctx);
  } else {
    scan(callee, scope, slot, h, ctx);
  }
  (node.arguments || []).forEach((a, i) => scan(a, scope, pin && pin.args[i] ? pin.args[i] : slot, h, ctx));
}

function scanClass(node, scope, slot, h, ctx) {
  if (node.superClass) scan(node.superClass, scope, slot, h, ctx);
  for (const m of (node.body && node.body.body) || []) {
    if (m.computed) scan(m.key, scope, slot, h, ctx);
    if (FUNCTION_TYPES.has(m.type)) enterFunction(m, scope, slot, h, ctx);
    else if (m.value) scan(m.value, scope, slot, h, ctx);
  }
}

function scanNode(node, scope, slot, h, ctx) {
  const s = (n, sc = scope, sl = slot) => scan(n, sc, sl, h, ctx);
  if (NO_OP_TYPES.has(node.type)) return;
  if (FUNCTION_TYPES.has(node.type)) return enterFunction(node, scope, slot, h, ctx);
  if (CALL_TYPES.has(node.type)) return scanCall(node, scope, slot, h, ctx);
  if (TS_EXPRESSION_WRAPPERS.has(node.type)) return s(node.expression);
  switch (node.type) {
    case 'Identifier':
      h.read(scope.lookup(node.name), node.name, slot);
      return;
    case 'MemberExpression':
    case 'OptionalMemberExpression':
      s(node.object);
      if (node.computed) s(node.property);
      return;
    case 'AssignmentExpression':
      scanTarget(node.left, scope, slot, h, ctx, node.operator === '=' ? 'assign' : 'update');
      s(node.right);
      return;
    case 'UpdateExpression':
      scanTarget(node.argument, scope, slot, h, ctx, 'update');
      return;
    case 'ObjectExpression':
      for (const p of node.properties) {
        if (p.type === 'SpreadElement') s(p.argument);
        else if (p.type === 'ObjectProperty') {
          if (p.computed) s(p.key);
          s(p.value);
        } else if (p.type === 'ObjectMethod') {
          if (p.computed) s(p.key);
          enterFunction(p, scope, slot, h, ctx);
        }
      }
      return;
    case 'ClassDeclaration':
    case 'ClassExpression':
      return scanClass(node, scope, slot, h, ctx);
    case 'LabeledStatement':
      return s(node.body);
    case 'BlockStatement': {
      const bs = new Scope(scope);
      declareLexicals(h.binder, node.body, bs, h.typeOf);
      for (const st of node.body) s(st, bs);
      return;
    }
    case 'ForStatement': {
      const ls = new Scope(scope);
      if (node.init && node.init.type === 'VariableDeclaration') declareLexicals(h.binder, [node.init], ls, h.typeOf);
      s(node.init, ls);
      s(node.test, ls);
      s(node.update, ls);
      s(node.body, ls);
      return;
    }
    case 'ForInStatement':
    case 'ForOfStatement': {
      const ls = new Scope(scope);
      s(node.right);
      if (node.left && node.left.type === 'VariableDeclaration') {
        declareLexicals(h.binder, [node.left], ls, h.typeOf);
        s(node.left, ls);
      } else {
        scanTarget(node.left, ls, slot, h, ctx, 'assign');
      }
      s(node.body, ls);
      return;
    }
    case 'CatchClause': {
      const cs = new Scope(scope);
      if (node.param) {
        declarePattern(h.binder, cs, node.param, 'catch', h.typeOf);
        scanPatternDefaults(node.param, cs, slot, h, ctx);
      }
      s(node.body, cs);
      return;
    }
    case 'SwitchStatement': {
      s(node.discriminant);
      const ss = new Scope(scope);
      declareLexicals(h.binder, node.cases.flatMap((c) => c.consequent), ss, h.typeOf);
      for (const c of node.cases) {
        s(c.test, ss);
        for (const st of c.consequent) s(st, ss);
      }
      return;
    }
    case 'VariableDeclaration':
      for (const d of node.declarations) {
        scanPatternDefaults(d.id, scope, slot, h, ctx);
        s(d.init);
      }
      return;
    case 'ExportNamedDeclaration':
      if (node.declaration) s(node.declaration);
      else for (const sp of node.specifiers || []) if (sp.type === 'ExportSpecifier') s(sp.local);
      return;
    case 'ExportDefaultDeclaration':
      return s(node.declaration);
    case 'ExportSpecifier':
      return s(node.local);
    case 'JSXOpeningElement': {
      let root = node.name;
      while (root && root.type === 'JSXMemberExpression') root = root.object;
      if (root && root.type === 'JSXIdentifier' && /^[A-Z_$]/.test(root.name)) h.read(scope.lookup(root.name), root.name, slot);
      for (const a of node.attributes || []) s(a);
      return;
    }
    case 'JSXExpressionContainer':
      return s(node.expression);
    case 'JSXSpreadAttribute':
      return s(node.argument);
    default:
      for (const c of expressionChildren(node)) s(c);
  }
}
