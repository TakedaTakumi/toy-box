// 式・変数・フィールドの型を、軽量に推論する（型チェッカではない）。分からないものは null を返し、推測で補わない。
// analyze.js（呼び出しグラフ）と flow.js（関数の中の図）で共有する。DOM にもパーサにも依存しない
import { childNodes } from './ast-util.js';

export const MAX_TYPE_DEPTH = 40;
export const MAX_FIELD_SCAN_NODES = 5000;

const PRIMITIVES = { number: 'Number', string: 'String', boolean: 'Boolean', bigint: 'BigInt', symbol: 'Symbol' };
const KEYWORD_TYPES = {
  TSNumberKeyword: 'Number', TSStringKeyword: 'String', TSBooleanKeyword: 'Boolean', TSBigIntKeyword: 'BigInt', TSSymbolKeyword: 'Symbol',
};
// 型を特定できない TypeScript のキーワード（型の文面では、クラス名と区別できない）
const UNTYPED_KEYWORDS = new Set(['any', 'unknown', 'never', 'void', 'object', 'null', 'undefined', 'this']);
const ARRAY_GENERICS = new Set(['Array', 'ReadonlyArray']);
const NULLISH = new Set(['TSNullKeyword', 'TSUndefinedKeyword', 'TSVoidKeyword']);
const TS_VALUE_WRAPPERS = new Set(['TSNonNullExpression', 'TSSatisfiesExpression', 'ParenthesizedExpression']);

const methods = (names, returns = {}) => Object.fromEntries(names.split(' ').map((n) => [n, returns[n] || null]));
const toArray = { splice: 'Array', slice: 'Array', concat: 'Array', map: 'Array', filter: 'Array', flat: 'Array', flatMap: 'Array', reverse: 'Array', sort: 'Array', fill: 'Array', copyWithin: 'Array', toSorted: 'Array', toReversed: 'Array', toSpliced: 'Array', with: 'Array', join: 'String', toString: 'String', indexOf: 'Number', lastIndexOf: 'Number', findIndex: 'Number', findLastIndex: 'Number', push: 'Number', unshift: 'Number', includes: 'Boolean', some: 'Boolean', every: 'Boolean' };
const toString = { split: 'Array', indexOf: 'Number', lastIndexOf: 'Number', charCodeAt: 'Number', codePointAt: 'Number', localeCompare: 'Number', search: 'Number', startsWith: 'Boolean', endsWith: 'Boolean', includes: 'Boolean' };

// 組み込みの型のメソッド → 戻り値の型（分からなければ null）。表にあるメソッドだけを、型つきの名前（Array.push）で表示する
export const BUILTIN_METHODS = {
  Array: methods('push pop shift unshift splice slice concat map filter flat flatMap reverse sort fill copyWithin join toString indexOf lastIndexOf findIndex findLastIndex includes some every find findLast forEach reduce reduceRight keys values entries at toSorted toReversed toSpliced with', toArray),
  String: methods('trim trimStart trimEnd toUpperCase toLowerCase toLocaleUpperCase toLocaleLowerCase slice substring substr replace replaceAll padStart padEnd repeat concat normalize charAt at split indexOf lastIndexOf charCodeAt codePointAt localeCompare startsWith endsWith includes match matchAll search toString', { ...toString, trim: 'String', trimStart: 'String', trimEnd: 'String', toUpperCase: 'String', toLowerCase: 'String', toLocaleUpperCase: 'String', toLocaleLowerCase: 'String', slice: 'String', substring: 'String', substr: 'String', replace: 'String', replaceAll: 'String', padStart: 'String', padEnd: 'String', repeat: 'String', concat: 'String', normalize: 'String', charAt: 'String', at: 'String', toString: 'String' }),
  Map: methods('get set has delete clear forEach keys values entries', { set: 'Map', has: 'Boolean', delete: 'Boolean' }),
  Set: methods('add has delete clear forEach keys values entries', { add: 'Set', has: 'Boolean', delete: 'Boolean' }),
  WeakMap: methods('get set has delete', { set: 'WeakMap', has: 'Boolean', delete: 'Boolean' }),
  WeakSet: methods('add has delete', { add: 'WeakSet', has: 'Boolean', delete: 'Boolean' }),
  Promise: methods('then catch finally', { then: 'Promise', catch: 'Promise', finally: 'Promise' }),
  Number: methods('toFixed toString toPrecision toExponential toLocaleString', { toFixed: 'String', toString: 'String', toPrecision: 'String', toExponential: 'String', toLocaleString: 'String' }),
  RegExp: methods('test exec', { test: 'Boolean' }),
  Date: methods('getTime toISOString toString toLocaleString toLocaleDateString toLocaleTimeString getFullYear getMonth getDate getDay getHours getMinutes getSeconds', { getTime: 'Number', toISOString: 'String', toString: 'String', toLocaleString: 'String', toLocaleDateString: 'String', toLocaleTimeString: 'String', getFullYear: 'Number', getMonth: 'Number', getDate: 'Number', getDay: 'Number', getHours: 'Number', getMinutes: 'Number', getSeconds: 'Number' }),
};

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export const isBuiltinType = (type) => typeof type === 'string' && own(BUILTIN_METHODS, type);

// type の組み込みメソッド method について { returns }。表に無ければ null
export function builtinMethod(type, method) {
  if (!isBuiltinType(type) || typeof method !== 'string' || !own(BUILTIN_METHODS[type], method)) return null;
  return { returns: BUILTIN_METHODS[type][method] };
}

// 型つきの名前（Array.push）。組み込みの型で、表にあるメソッドのときだけ返す
export function qualifiedBuiltinName(type, method) {
  return builtinMethod(type, method) ? `${type}.${method}` : null;
}

const isNode = (n) => n !== null && typeof n === 'object' && typeof n.type === 'string';

// 型の注釈（TSTypeAnnotation または型のノード）→ 正規化した型名（Array・String・Cart など）。分からなければ null
export function typeFromAnnotation(annotation, depth = 0) {
  if (!isNode(annotation) || depth > MAX_TYPE_DEPTH) return null;
  const down = (n) => typeFromAnnotation(n, depth + 1);
  switch (annotation.type) {
    case 'TSTypeAnnotation':
      return down(annotation.typeAnnotation);
    case 'TSArrayType':
    case 'TSTupleType':
      return 'Array';
    case 'TSTypeOperator':
      return down(annotation.typeAnnotation);
    case 'TSParenthesizedType':
      return down(annotation.typeAnnotation);
    case 'TSLiteralType': {
      const t = annotation.literal && annotation.literal.type;
      return t === 'StringLiteral' || t === 'TemplateLiteral' ? 'String' : t === 'NumericLiteral' ? 'Number' : t === 'BooleanLiteral' ? 'Boolean' : null;
    }
    case 'TSUnionType': {
      // null / undefined を除いて、残りが 1 種類なら、その型
      const kinds = new Set((annotation.types || []).filter((t) => isNode(t) && !NULLISH.has(t.type)).map(down));
      return kinds.size === 1 && !kinds.has(null) ? [...kinds][0] : null;
    }
    case 'TSTypeReference': {
      const name = annotation.typeName && annotation.typeName.type === 'Identifier' ? annotation.typeName.name : null;
      if (!name) return null;
      return ARRAY_GENERICS.has(name) ? 'Array' : name;
    }
    default:
      return own(KEYWORD_TYPES, annotation.type) ? KEYWORD_TYPES[annotation.type] : null;
  }
}

// 型の文面（number[]・Array<T>・Map<K, V>・Cart・number など）→ 正規化した型名。flow.js の変数の型（文面）に使う
export function typeFromText(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (t === '' || t.length > 200) return null;
  if (/^(readonly\s+)?[\w$.<>, \[\]]*\[\]$/.test(t) || /^(Readonly)?Array\s*</.test(t)) return 'Array';
  if (own(PRIMITIVES, t)) return PRIMITIVES[t];
  const generic = /^([A-Za-z_$][\w$]*)\s*</.exec(t);
  if (generic) return generic[1];
  return /^[A-Za-z_$][\w$]*$/.test(t) && !UNTYPED_KEYWORDS.has(t) ? t : null;
}

// env: { varType(name), fieldType(name), className }。式の型を、正規化した型名で返す。分からなければ null
export function typeOfExpr(node, env = {}, depth = 0) {
  if (!isNode(node) || depth > MAX_TYPE_DEPTH) return null;
  const down = (n) => typeOfExpr(n, env, depth + 1);
  const e = env && typeof env === 'object' ? env : {};
  switch (node.type) {
    case 'ArrayExpression': return 'Array';
    case 'StringLiteral':
    case 'TemplateLiteral': return 'String';
    case 'NumericLiteral': return 'Number';
    case 'BooleanLiteral': return 'Boolean';
    case 'BigIntLiteral': return 'BigInt';
    case 'RegExpLiteral': return 'RegExp';
    case 'ThisExpression': return typeof e.className === 'string' ? e.className : null;
    case 'NewExpression': return node.callee && node.callee.type === 'Identifier' ? node.callee.name : null;
    case 'Identifier': return typeof e.varType === 'function' ? e.varType(node.name) || null : null;
    case 'MemberExpression':
    case 'OptionalMemberExpression':
      if (node.computed || !node.object || node.object.type !== 'ThisExpression' || !node.property || node.property.type !== 'Identifier') return null;
      return typeof e.fieldType === 'function' ? e.fieldType(node.property.name) || null : null;
    case 'CallExpression':
    case 'OptionalCallExpression': {
      const c = node.callee;
      if (!c || (c.type !== 'MemberExpression' && c.type !== 'OptionalMemberExpression') || c.computed || !c.property || c.property.type !== 'Identifier') return null;
      const m = builtinMethod(down(c.object), c.property.name);
      return m ? m.returns : null;
    }
    case 'TSAsExpression':
    case 'TSTypeAssertion':
      return typeFromAnnotation(node.typeAnnotation) || down(node.expression);
    case 'ConditionalExpression': {
      const [a, b] = [down(node.consequent), down(node.alternate)];
      return a && a === b ? a : null;
    }
    case 'LogicalExpression': {
      const [a, b] = [down(node.left), down(node.right)];
      return a && a === b ? a : null;
    }
    default:
      return TS_VALUE_WRAPPERS.has(node.type) ? down(node.expression) : null;
  }
}

const keyOf = (key) => (key && key.type === 'Identifier' ? key.name : key && key.type === 'PrivateName' && key.id ? `#${key.id.name}` : null);

// クラスのフィールド名 → 型。宣言の型注釈・初期値・コンストラクタの引数プロパティ・コンストラクタの this.名前 = 式 から求める（最初に分かったものを採る）
export function collectFieldTypes(classNode, className = null) {
  const fields = new Map();
  if (!isNode(classNode) || !classNode.body || !Array.isArray(classNode.body.body)) return fields;
  const set = (name, type) => {
    if (name && type && !fields.has(name)) fields.set(name, type);
  };
  const base = { className, fieldType: (n) => fields.get(n) || null, varType: () => null };
  for (const m of classNode.body.body) {
    if (m.type === 'ClassProperty' || m.type === 'ClassPrivateProperty' || m.type === 'ClassAccessorProperty') {
      if (!m.computed) set(keyOf(m.key), typeFromAnnotation(m.typeAnnotation) || typeOfExpr(m.value, base));
    }
  }
  for (const m of classNode.body.body) {
    if (m.type !== 'ClassMethod' || m.kind !== 'constructor' || !m.body) continue;
    const params = new Map();
    for (const p of m.params || []) {
      const id = p && p.type === 'TSParameterProperty' ? p.parameter : p;
      const target = id && id.type === 'AssignmentPattern' ? id.left : id;
      if (target && target.type === 'Identifier') {
        const t = typeFromAnnotation(target.typeAnnotation);
        params.set(target.name, t);
        if (p.type === 'TSParameterProperty') set(target.name, t);
      }
    }
    const env = { ...base, varType: (n) => params.get(n) || null };
    // 入れ子の関数の中の this は別物なので、たどらない
    const stack = [m.body];
    let scanned = 0;
    while (stack.length && scanned++ < MAX_FIELD_SCAN_NODES) {
      const n = stack.pop();
      if (/Function|Method/.test(n.type) && n !== m.body) continue;
      if (n.type === 'AssignmentExpression' && n.operator === '=' && n.left && n.left.type === 'MemberExpression' && !n.left.computed
        && n.left.object && n.left.object.type === 'ThisExpression') {
        set(keyOf(n.left.property), typeOfExpr(n.right, env));
      }
      const kids = [...childNodes(n)];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  return fields;
}
