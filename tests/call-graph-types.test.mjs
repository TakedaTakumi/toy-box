import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS } from '../public/tools/call-graph-viewer/analyze.js';
import { buildFlow } from '../public/tools/call-graph-viewer/flow.js';
import {
  typeFromAnnotation, typeFromText, typeOfExpr, collectFieldTypes, builtinMethod, qualifiedBuiltinName, isBuiltinType, BUILTIN_METHODS, MAX_TYPE_DEPTH,
} from '../public/tools/call-graph-viewer/types.js';

const parse = (src) => babelParse(src, PARSER_OPTIONS);
const exprOf = (src) => parse(`(${src});`).program.body[0].expression;
const annotationOf = (type) => parse(`let v: ${type};`).program.body[0].declarations[0].id.typeAnnotation;
const classOf = (src) => parse(src).program.body.find((n) => n.type === 'ClassDeclaration');

test('型注釈を、正規化した型名にする（配列・プリミティブ・ジェネリクス・ユニオン）', () => {
  const cases = {
    'number[]': 'Array', 'Array<string>': 'Array', 'ReadonlyArray<Cart>': 'Array', '[number, string]': 'Array', 'readonly string[]': 'Array',
    number: 'Number', string: 'String', boolean: 'Boolean', bigint: 'BigInt', symbol: 'Symbol',
    Cart: 'Cart', 'Map<string, number>': 'Map', 'Set<number>': 'Set', 'Promise<void>': 'Promise',
    'Cart | null': 'Cart', 'string | undefined': 'String', 'string | number': null, '"a"': 'String', '1': 'Number', true: 'Boolean',
    any: null, unknown: null, 'A.B': null, '() => void': null, '{ a: 1 }': null,
  };
  for (const [src, expected] of Object.entries(cases)) assert.equal(typeFromAnnotation(annotationOf(src)), expected, src);
});

test('型の文面も、同じ規則で正規化する。注釈と文面で、結果が一致する', () => {
  for (const src of ['number[]', 'Array<string>', 'number', 'string', 'boolean', 'Cart', 'Map<string, number>', 'Promise<void>', 'any', 'string | number']) {
    assert.equal(typeFromText(src), typeFromAnnotation(annotationOf(src)), src);
  }
  assert.equal(typeFromText('Map<K, V>'), 'Map');
  assert.equal(typeFromText('Item[]'), 'Array');
});

test('式の型：リテラル・new・変数・フィールド・組み込みメソッドの戻り値・as', () => {
  const env = { className: 'Cart', varType: (n) => ({ xs: 'Array', s: 'String', c: 'Cart' })[n] || null, fieldType: (n) => ({ items: 'Array' })[n] || null };
  const cases = {
    '[1]': 'Array', '"a"': 'String', '`a${1}`': 'String', 1: 'Number', true: 'Boolean', '/a/': 'RegExp', 'new Map()': 'Map', 'new Foo(1)': 'Foo',
    xs: 'Array', s: 'String', c: 'Cart', unknown: null, this: 'Cart', 'this.items': 'Array', 'this.nope': null, 'this[items]': null,
    'xs.map(f)': 'Array', 'xs.map(f).filter(g)': 'Array', 'xs.join(",")': 'String', 's.split(",")': 'Array', 's.trim().length': null,
    'xs.nope()': null, 'this.items.push(1)': 'Number', 'xs.find(f)': null, 'a ? xs : xs': 'Array', 'a ? xs : s': null, 'xs as Cart': 'Cart', 'xs!': 'Array',
  };
  for (const [src, expected] of Object.entries(cases)) assert.equal(typeOfExpr(exprOf(src), env), expected, src);
});

test('クラスのフィールドの型：型注釈・初期値・引数プロパティ・コンストラクタの代入（最初に分かったものを採る）', () => {
  const cls = classOf('class A { items = []; label: string; n = 0; constructor(private tags: string[], x: Map<string, number>) { this.label = "a"; this.map = x; this.n = "s"; this.list = this.items.slice(); if (x) { this.deep = new Set(); } const f = () => { this.hidden = []; }; } }');
  const f = collectFieldTypes(cls, 'A');
  assert.deepEqual([...f.entries()].sort(), [['deep', 'Set'], ['items', 'Array'], ['label', 'String'], ['list', 'Array'], ['map', 'Map'], ['n', 'Number'], ['tags', 'Array']]);
});

test('組み込みメソッドの表：表にあるものだけ型つきの名前になる', () => {
  assert.equal(qualifiedBuiltinName('Array', 'push'), 'Array.push');
  assert.equal(qualifiedBuiltinName('String', 'trim'), 'String.trim');
  assert.equal(qualifiedBuiltinName('Array', 'nope'), null);
  assert.equal(qualifiedBuiltinName('Cart', 'add'), null);
  // Object.prototype のプロパティ名は、表のメソッドとして扱わない
  for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    if (k !== 'toString') assert.equal(builtinMethod('Array', k), null, k);
    assert.equal(builtinMethod('__proto__', k), null);
    assert.equal(isBuiltinType(k), false, k);
  }
  assert.equal(builtinMethod('Array', 'toString').returns, 'String');
  for (const [type, table] of Object.entries(BUILTIN_METHODS)) {
    for (const [m, ret] of Object.entries(table)) assert.ok(ret === null || /^[A-Z][A-Za-z]+$/.test(ret), `${type}.${m} の戻り値 ${ret}`);
  }
});

test('不正な入力（null・undefined・型違い・未知のノード・深い入れ子）でも、例外を投げず null を返す', () => {
  const junk = [null, undefined, 0, NaN, '', 'x', [], {}, { type: 1 }, { type: 'Nope' }, { type: 'Identifier' }, { type: 'MemberExpression' }, { type: 'CallExpression', callee: {} }, { type: 'TSTypeReference' }, { type: 'TSUnionType', types: [null, 1] }];
  for (const j of junk) {
    assert.doesNotThrow(() => typeFromAnnotation(j));
    assert.doesNotThrow(() => typeOfExpr(j));
    assert.doesNotThrow(() => typeOfExpr(j, null));
    assert.doesNotThrow(() => typeOfExpr(j, { varType: 1, fieldType: 'x' }));
    assert.doesNotThrow(() => typeFromText(j));
    assert.doesNotThrow(() => collectFieldTypes(j));
    assert.equal(typeFromAnnotation(j), null);
  }
  assert.equal(typeFromText('a'.repeat(500)), null);
  assert.equal(builtinMethod(null, 'x'), null);
  assert.equal(builtinMethod('Array', 5), null);
  let deep = { type: 'Identifier', name: 'x' };
  for (let i = 0; i < MAX_TYPE_DEPTH * 3; i++) deep = { type: 'ConditionalExpression', test: null, consequent: { type: 'Identifier', name: 'x' }, alternate: deep };
  assert.equal(typeOfExpr(deep, { varType: () => 'Array' }), null);
  let longUnion = { type: 'TSNumberKeyword' };
  for (let i = 0; i < MAX_TYPE_DEPTH * 3; i++) longUnion = { type: 'TSTypeOperator', typeAnnotation: longUnion };
  assert.equal(typeFromAnnotation(longUnion), null);
});

test('ランダムな式でも、型の推論は例外を投げず、結果は null か型名の文字列', () => {
  const atom = fc.constantFrom('a', 'xs', 's', '(1)', '"s"', '[1]', 'new Foo()', 'this.items', 'this', 'f()', '/r/');
  const expr = fc.letrec((tie) => ({
    e: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      atom,
      fc.tuple(tie('e'), fc.constantFrom('map', 'filter', 'join', 'trim', 'push', 'nope', 'then'), tie('e')).map(([o, m, a]) => `${o}.${m}(${a})`),
      fc.tuple(tie('e'), tie('e'), tie('e')).map(([c, a, b]) => `(${c} ? ${a} : ${b})`),
      fc.tuple(tie('e'), fc.constantFrom('Cart', 'string', 'number[]')).map(([e, t]) => `(${e} as ${t})`),
    ),
  })).e;
  const env = { className: 'A', varType: (n) => ({ xs: 'Array', s: 'String' })[n] || null, fieldType: (n) => (n === 'items' ? 'Array' : null) };
  fc.assert(fc.property(expr, (src) => {
    const t = typeOfExpr(exprOf(src), env);
    assert.ok(t === null || (typeof t === 'string' && t.length > 0));
    // 同じ式なら、同じ型
    assert.equal(typeOfExpr(exprOf(src), env), t);
  }), { numRuns: 200 });
});

// --- 呼び出しグラフ・関数の中の図への反映 ---
const SAMPLE = `class Cart {
  items = [];
  total() { return this.items.reduce((a, b) => a + b, 0); }
  add(p: number) { this.items.push(p); }
}
class Shop {
  cart = new Cart();
  names: string[] = [];
  run(s: string) {
    this.cart.add(1);
    this.names.push(s.trim());
    const xs = [1, 2];
    xs.map((x) => x).filter(Boolean).join(',');
    this.nope.push(1);
    other.method();
  }
}`;

test('呼び出しグラフの外部ノードは、受け手の型つきの名前になり、同じ名前は 1 つにまとまる', () => {
  const r = analyze(SAMPLE, parse);
  const external = r.nodes.filter((n) => n.kind === 'external').map((n) => n.name).sort();
  assert.deepEqual(external, ['Array.filter', 'Array.join', 'Array.map', 'Array.push', 'Array.reduce', 'String.trim', 'other.method', 'this.nope.push']);
  const byName = new Map(r.nodes.map((n) => [n.name, n]));
  // フィールドの型がユーザー定義のクラスなら、フィールド経由の呼び出しも、定義につながる
  const edge = r.edges.find((e) => r.nodes.find((n) => n.id === e.from).name === 'Shop.run' && r.nodes.find((n) => n.id === e.to).name === 'Cart.add');
  assert.ok(edge, 'Shop.run -> Cart.add');
  // this.items.push（Cart.add の中）と this.names.push（Shop.run の中）は、同じ Array.push 1 件
  const push = byName.get('Array.push');
  assert.equal(r.edges.filter((e) => e.to === push.id).length, 2);
});

test('関数の中の図のメソッド実行ノードは、型つきの名前をヘッダ用の title に持つ', () => {
  const r = analyze(SAMPLE, parse);
  const flowTitles = (name) => {
    const f = buildFlow(SAMPLE, parse, r.nodes.find((n) => n.name === name).range);
    return f.nodes.filter((n) => n.kind === 'method').map((n) => n.title);
  };
  assert.deepEqual(flowTitles('Shop.run'), ['Cart.add', 'String.trim', 'Array.push', 'Array.map', 'Array.filter', 'Array.join', 'push', 'method']);
  assert.deepEqual(flowTitles('Cart.add'), ['Array.push']);
  assert.deepEqual(flowTitles('Cart.total'), ['Array.reduce']);
});

test('型つきの名前の推論は、ランダムなメソッド呼び出しでも、例外を投げず、解析結果の不変条件を保つ', () => {
  const stmt = fc.tuple(fc.constantFrom('this.items', 'xs', 's', 'this.cart', 'unknown', '[1]', '"s"'), fc.constantFrom('push', 'map', 'trim', 'add', 'nope', 'constructor', 'toString'))
    .map(([o, m]) => `${o}.${m}(1);`);
  fc.assert(fc.property(fc.array(stmt, { maxLength: 10 }), (list) => {
    const src = `class Cart { add(){} }\nclass A { items = []; cart = new Cart(); m(xs: number[], s: string) { ${list.join(' ')} } }`;
    const r = analyze(src, parse);
    const ids = new Set(r.nodes.map((n) => n.id));
    for (const e of r.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
    const names = r.nodes.map((n) => n.name);
    assert.equal(new Set(names.filter((n) => n.startsWith('Array.') || n.startsWith('String.'))).size, names.filter((n) => n.startsWith('Array.') || n.startsWith('String.')).length);
    const m = r.nodes.find((n) => n.name === 'A.m');
    const flow = buildFlow(src, parse, m.range);
    assert.equal(flow.nodes[0].kind, 'start');
  }), { numRuns: 100 });
});
