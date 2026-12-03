import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS, MAX_SOURCE_LENGTH, MAX_NODES, MAX_EXTERNAL_NODES, MAX_CALLEE_TEXT, MAX_EDGES, MAX_DEPTH } from '../public/tools/call-graph-viewer/analyze.js';

const parse = (src) => babelParse(src, PARSER_OPTIONS);
const run = (src, options) => analyze(src, parse, options);
const names = (r) => r.nodes.map((n) => n.name);
const pairsWhere = (r, isTarget) => {
  const byId = new Map(r.nodes.map((n) => [n.id, n]));
  return r.edges
    .filter((e) => isTarget(byId.get(e.to)))
    .map((e) => `${byId.get(e.from).name}->${byId.get(e.to).name}`)
    .sort();
};
// 定義のある関数どうしの呼び出し／外部（呼び出し先を特定できなかった呼び出し）への呼び出し
const edgePairs = (r) => pairsWhere(r, (n) => n.kind !== 'external');
const externalPairs = (r) => pairsWhere(r, (n) => n.kind === 'external');

test('関数宣言・アロー関数・クラスメソッドの呼び出しを辿る', () => {
  const r = run(`
    function a() { b(); }
    const b = () => { c(); };
    class C {
      c() { this.d(); }
      d() { helper(); }
    }
    function helper() {}
    function c() { new C(); }
  `);
  assert.deepEqual(names(r).sort(), ['C.c', 'C.constructor', 'C.d', 'a', 'b', 'c', 'helper'].sort());
  assert.deepEqual(edgePairs(r), ['C.c->C.d', 'C.d->helper', 'a->b', 'b->c', 'c->C.constructor'].sort());
});

test('再帰と相互再帰がエッジになる', () => {
  const r = run('function f() { g(); f(); }\nfunction g() { f(); }');
  assert.deepEqual(edgePairs(r), ['f->f', 'f->g', 'g->f']);
});

test('同じ呼び出しが複数あっても、エッジは1本で行番号を集める', () => {
  const r = run('function a() { b();\n b(); }\nfunction b() {}');
  assert.equal(r.edges.length, 1);
  assert.deepEqual(r.edges[0].lines, [1, 2]);
});

test('TypeScript と JSX を解析できる', () => {
  const r = run(`
    function render(p: { n: number }): JSX.Element { return <div>{label(p.n)}</div>; }
    const label = (n: number): string => String(n);
  `);
  assert.deepEqual(edgePairs(r), ['render->label']);
});

test('トップレベルの呼び出しは (top-level) ノードから出る', () => {
  const r = run('function main() {}\nmain();');
  assert.deepEqual(edgePairs(r), ['(top-level)->main']);
});

test('呼び出し先が特定できないものは、外部ノードにして、件数を警告する', () => {
  const r = run('function a() { console.log(1); unknown(); }');
  assert.deepEqual(edgePairs(r), []);
  assert.deepEqual(externalPairs(r), ['a->console.log', 'a->unknown']);
  assert.equal(r.stats.unresolvedCalls, 2);
  assert.ok(r.warnings.some((w) => w.type === 'unresolved-calls'));
});

test('同名の関数があれば全てに接続し、警告する', () => {
  const r = run('function f() {}\nfunction g() { function f() {} f(); }\n');
  const fIds = r.nodes.filter((n) => n.name === 'f').map((n) => n.id).sort();
  assert.equal(fIds.length, 2);
  assert.deepEqual(r.edges.map((e) => e.to).sort(), fIds);
  assert.ok(r.edges.every((e) => r.nodes.find((n) => n.id === e.from).name === 'g'));
  assert.ok(r.warnings.some((w) => w.type === 'ambiguous-name'));
});

test('構文エラーでも例外を投げず、警告を返す', () => {
  const r = run('function ( {');
  assert.ok(r.warnings.some((w) => w.type === 'parse-error'));
});

test('パーサが例外を投げても、警告を返す', () => {
  const r = analyze('x', () => { throw new Error('boom'); });
  assert.deepEqual(r.nodes, []);
  assert.equal(r.warnings[0].type, 'parse-error');
});

test('パーサが不正な結果を返しても、警告を返す', () => {
  for (const bad of [null, undefined, 1, 'x', {}]) {
    const r = analyze('x', () => bad);
    assert.deepEqual(r.nodes, []);
    assert.equal(r.warnings[0].type, 'parse-error');
  }
});

test('不正な入力（型違い・空・過大）でも例外を投げない', () => {
  for (const bad of [null, undefined, 0, NaN, {}, [], true]) {
    assert.equal(run(bad).warnings[0].type, 'invalid-input');
  }
  for (const badParser of [null, undefined, 'x', 1, {}]) {
    assert.equal(analyze('function a(){}', badParser).warnings[0].type, 'invalid-input');
  }
  assert.deepEqual(run('').nodes, []);
  assert.deepEqual(run('   \n').warnings, []);
  assert.equal(run('x'.repeat(MAX_SOURCE_LENGTH + 1)).warnings[0].type, 'source-too-large');
});

test('ノード数の上限を超えたら打ち切って警告する', () => {
  const src = Array.from({ length: 12 }, (_, i) => `function f${i}() { f${(i + 1) % 12}(); }`).join('\n');
  const r = run(src, { maxNodes: 5 });
  assert.equal(r.nodes.filter((n) => n.kind !== 'external').length, 5);
  assert.ok(r.warnings.some((w) => w.type === 'node-limit'));
  const ids = new Set(r.nodes.map((n) => n.id));
  for (const e of r.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
});

test('maxNodes に不正な値を渡すと、既定の上限になる', () => {
  for (const bad of [0, -1, NaN, 1.5, '3', null, Infinity]) {
    assert.equal(run('function a(){}', { maxNodes: bad }).nodes.length, 1);
  }
  assert.ok(MAX_NODES > 0);
});

// 呼び出し関係（0..n-1 の有向グラフ）から関数群のソースを組み立てる
const callGraph = fc.integer({ min: 1, max: 15 }).chain((n) =>
  fc.record({
    n: fc.constant(n),
    calls: fc.uniqueArray(fc.tuple(fc.integer({ min: 0, max: n - 1 }), fc.integer({ min: 0, max: n - 1 })), {
      selector: ([a, b]) => `${a},${b}`,
      maxLength: 40,
    }),
  }),
);
const toSource = ({ n, calls }) =>
  Array.from({ length: n }, (_, i) => {
    const body = calls.filter(([a]) => a === i).map(([, b]) => `fn${b}();`).join(' ');
    return `function fn${i}() { ${body} }`;
  }).join('\n');

test('生成した呼び出し関係が、そのまま復元される', () => {
  fc.assert(fc.property(callGraph, (g) => {
    const r = run(toSource(g));
    assert.equal(r.nodes.length, g.n);
    assert.deepEqual(edgePairs(r), g.calls.map(([a, b]) => `fn${a}->fn${b}`).sort());
  }), { numRuns: 100 });
});

test('全エッジの端点は、必ずノードに存在する', () => {
  fc.assert(fc.property(callGraph, (g) => {
    const r = run(toSource(g));
    const ids = new Set(r.nodes.map((n) => n.id));
    for (const e of r.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
    assert.equal(ids.size, r.nodes.length);
  }), { numRuns: 100 });
});

test('関数の宣言順を並べ替えても、ノードと呼び出し関係は変わらない', () => {
  const shuffled = callGraph.chain((g) => fc.record({
    g: fc.constant(g),
    order: fc.shuffledSubarray(Array.from({ length: g.n }, (_, i) => i), { minLength: g.n, maxLength: g.n }),
  }));
  fc.assert(fc.property(shuffled, ({ g, order }) => {
    const fns = Array.from({ length: g.n }, (_, i) => {
      const body = g.calls.filter(([a]) => a === i).map(([, b]) => `fn${b}();`).join(' ');
      return `function fn${i}() { ${body} }`;
    });
    const a = run(fns.join('\n'));
    const b = run(order.map((i) => fns[i]).join('\n'));
    assert.deepEqual(names(a).sort(), names(b).sort());
    assert.deepEqual(edgePairs(a), edgePairs(b));
  }), { numRuns: 100 });
});

test('任意の文字列を渡しても、例外を投げず形の整った結果を返す', () => {
  fc.assert(fc.property(fc.string({ maxLength: 300 }), (s) => {
    const r = run(s);
    assert.ok(Array.isArray(r.nodes) && Array.isArray(r.edges) && Array.isArray(r.warnings));
    const ids = new Set(r.nodes.map((n) => n.id));
    for (const e of r.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
  }), { numRuns: 200 });
});

const CART = `
  class Cart {
    add(p: number) {}
    total() { return 0; }
  }
  class Shop { add() {} }
`;

test('new で作った変数経由のメソッド呼び出しを、そのクラスに接続する', () => {
  const r = run(CART + 'function main() { const c = new Cart(); c.add(1); c.total(); }');
  assert.deepEqual(edgePairs(r), ['main->Cart.add', 'main->Cart.constructor', 'main->Cart.total']);
});

test('引数や変数の型注釈から、メソッド呼び出しを接続する', () => {
  const r = run(CART + 'function f(c: Cart, s?: Shop) { c.total(); s.add(); }\nconst g = (x: Cart = make()) => x.add(1);\nconst v: Shop = make();\nv.add();');
  assert.deepEqual(edgePairs(r), ['(top-level)->Shop.add', 'f->Cart.total', 'f->Shop.add', 'g->Cart.add']);
});

test('内側の同名の変数が、外側の型を隠す', () => {
  const r = run(CART + 'function f(c: Cart) { const h = (c: Shop) => c.add(); h(); }');
  assert.deepEqual(edgePairs(r), ['f->h', 'h->Shop.add']);
  const r2 = run(CART + 'function f(c: Cart) { const h = (c) => c.add(); h(); }');
  assert.deepEqual(edgePairs(r2), ['f->h']);
  assert.deepEqual(externalPairs(r2), ['h->c.add']);
});

test('型が分からない変数の呼び出しは、外部ノードとして表示する', () => {
  const r = run(CART + 'function f(x: any, y: Cart[]) { x.add(); y.map(1); console.log(1); }');
  assert.deepEqual(externalPairs(r), ['f->Array.map', 'f->console.log', 'f->x.add']);
  assert.ok(r.nodes.filter((n) => n.kind === 'external').every((n) => n.id.startsWith('ext:')));
});

test('同じ呼び出し式は、呼び出し元が違っても1つの外部ノードにまとまり、呼び出し行を保つ', () => {
  const r = run('function a() { console.log(1);\n console.log(2); }\nfunction b() { console.log(3); }');
  const ext = r.nodes.filter((n) => n.kind === 'external');
  assert.equal(ext.length, 1);
  assert.equal(ext[0].line, 1);
  const byFrom = Object.fromEntries(r.edges.map((e) => [r.nodes.find((n) => n.id === e.from).name, e.lines]));
  assert.deepEqual(byFrom, { a: [1, 2], b: [3] });
});

test('トップレベルの未解決の呼び出しも、(top-level) から外部ノードへつながる', () => {
  const r = run('console.log(1);');
  assert.deepEqual(externalPairs(r), ['(top-level)->console.log']);
});

test('コンストラクタのないクラスの new は、暗黙のコンストラクタのノードにつなぎ、未知のクラスの new は外部ノードにする', () => {
  const r = run(CART + 'function f() { new Cart(); new Missing(); }');
  assert.deepEqual(edgePairs(r), ['f->Cart.constructor']);
  assert.deepEqual(externalPairs(r), ['f->new Missing']);
});

test('暗黙のコンストラクタは、クラスの宣言行を定義行にし、new された回数だけ呼び出し行を持つ', () => {
  const r = run('class A {\n  m() {}\n}\nfunction f() { new A();\n new A(); }');
  const ctor = r.nodes.find((n) => n.name === 'A.constructor');
  assert.equal(ctor.line, 1);
  assert.equal(ctor.implicit, true);
  assert.deepEqual(r.edges.find((e) => e.to === ctor.id).lines, [4, 5]);
});

test('new されていないクラスには、暗黙のコンストラクタのノードを作らない', () => {
  const r = run('class A { m() {} }\nclass B {}\nnew B();');
  assert.deepEqual(names(r).sort(), ['A.m', 'B.constructor', '(top-level)'].sort());
});

test('明示したコンストラクタがあるクラスには、暗黙のノードを重ねて作らない', () => {
  const r = run('class A {\n  constructor() { init(); }\n}\nfunction init() {}\nnew A();');
  const ctors = r.nodes.filter((n) => n.name === 'A.constructor');
  assert.equal(ctors.length, 1);
  assert.equal(ctors[0].implicit, undefined);
  assert.equal(ctors[0].line, 2);
  assert.deepEqual(edgePairs(r), ['(top-level)->A.constructor', 'A.constructor->init']);
});

test('クラス式に代入したクラスの new も、暗黙のコンストラクタにつなぐ', () => {
  const r = run('const K = class { m() {} };\nfunction f() { new K(); }');
  assert.deepEqual(edgePairs(r), ['f->K.constructor']);
});

test('外部ノードは、件数に上限があり、呼び出し回数の多いものを残す', () => {
  const many = Array.from({ length: MAX_EXTERNAL_NODES + 10 }, (_, i) => `ext${i}.run();`).join(' ');
  const r = run(`function f() { ${many} popular(); popular(); popular(); }`);
  const ext = r.nodes.filter((n) => n.kind === 'external');
  assert.equal(ext.length, MAX_EXTERNAL_NODES);
  assert.ok(ext.some((n) => n.name === 'popular'));
  assert.ok(r.warnings.some((w) => w.type === 'external-limit'));
  assert.equal(r.stats.unresolvedCalls, MAX_EXTERNAL_NODES + 13);
  const ids = new Set(r.nodes.map((n) => n.id));
  for (const e of r.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
});

test('外部ノードの表示名は、長さに上限がある', () => {
  const long = 'x'.repeat(MAX_CALLEE_TEXT * 3);
  const r = run(`function g() { ${long}(); }`);
  const ext = r.nodes.find((n) => n.kind === 'external');
  assert.ok(ext.name.length <= MAX_CALLEE_TEXT + 1);
});

test('ジェネリクスは基底のクラスに解決し、ユニオン・修飾名・欠損などは未解決にして、例外を投げない', () => {
  const r = run(CART + `
    function f(a: Cart<number>, b: Cart | Shop, c: ns.Cart, d: [Cart], e: typeof Cart, g = null, ...h) {
      a.total(); b.total(); c.total(); d.total(); e.total(); g.total(); h.total();
    }`);
  assert.equal(externalPairs(r).length, 6);
  assert.deepEqual(edgePairs(r), ['f->Cart.total']);
});

test('生成したインスタンス経由の呼び出しが、そのまま復元される', () => {
  fc.assert(fc.property(callGraph, (g) => {
    const methods = Array.from({ length: g.n }, (_, i) => `m${i}() {}`).join(' ');
    const fns = Array.from({ length: g.n }, (_, i) => {
      const body = g.calls.filter(([a]) => a === i).map(([, b]) => `o.m${b}();`).join(' ');
      return `function fn${i}(o: Box) { ${body} }`;
    }).join('\n');
    const r = run(`class Box { ${methods} }\n${fns}`);
    assert.deepEqual(edgePairs(r), g.calls.map(([a, b]) => `fn${a}->Box.m${b}`).sort());
    assert.equal(r.nodes.filter((n) => n.kind === 'external').length, 0);
  }), { numRuns: 100 });
});

const wellFormed = (r) => {
  assert.ok(Array.isArray(r.nodes) && Array.isArray(r.edges) && Array.isArray(r.warnings));
  const ids = new Set(r.nodes.map((n) => n.id));
  assert.equal(ids.size, r.nodes.length);
  for (const e of r.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
};

test('深くつながった式でも、スタックを溢れさせず、警告を返す', () => {
  for (const src of ['x' + '.b()'.repeat(2000), 'a' + '.b'.repeat(10000)]) {
    const r = run(src);
    wellFormed(r);
    assert.ok(r.warnings.some((w) => w.type === 'depth-limit'), src.slice(0, 20));
  }
});

test('パーサ自身がスタックを溢れさせる入力でも、例外を投げず、警告を返す', () => {
  const r = run('f('.repeat(3000) + ')'.repeat(3000));
  wellFormed(r);
  assert.ok(r.warnings.length > 0);
});

test('任意の深さの式でも、例外を投げず形の整った結果を返す', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 1500 }), fc.constantFrom('.b()', '.b', '[0]', '?.b()'), (n, unit) => {
    const r = run('function f() { x' + unit.repeat(n) + '; }');
    wellFormed(r);
    assert.equal(r.nodes.filter((n2) => n2.kind !== 'external').length, 1);
  }), { numRuns: 40 });
});

test('走査中の想定外の例外は、警告にして、それまでの結果を返す', () => {
  const hostile = () => ({
    program: { type: 'Program', body: [{ type: 'ExpressionStatement', get expression() { throw new Error('boom'); } }] },
  });
  const r = analyze('x', hostile);
  assert.ok(r.warnings.some((w) => w.type === 'analyze-error' && w.message.includes('boom')));
  wellFormed(r);
});

test('深さの上限より浅い式は、警告なしに解析する', () => {
  const r = run('function f() { x' + '.b()'.repeat(Math.floor(MAX_DEPTH / 4)) + '; }');
  assert.ok(!r.warnings.some((w) => w.type === 'depth-limit'));
});

test('同名の関数が大量にあっても、矢印の数は上限以内に収まる', () => {
  const src = Array.from({ length: 500 }, () => 'function f() { f(); }').join('\n');
  const r = run(src);
  assert.ok(r.edges.length <= MAX_EDGES);
  assert.equal(r.edges.length, MAX_EDGES);
  assert.ok(r.warnings.some((w) => w.type === 'edge-limit'));
  wellFormed(r);
});

test('矢印の上限に達しても、すでにある矢印には呼び出し行を足す', () => {
  const r = run('function a() { b();\n b(); }\nfunction b() {}\nfunction c() { b(); }', { maxEdges: 1 });
  assert.equal(r.edges.length, 1);
  assert.deepEqual(r.edges[0].lines, [1, 2]);
});

test('矢印を失った外部ノードと (top-level) は、図に残さない', () => {
  const r = run('function a() { b(); }\nfunction b() {}\nb();\nconsole.log(1);', { maxEdges: 1 });
  assert.equal(r.edges.length, 1);
  assert.deepEqual(r.nodes.map((n) => n.name).sort(), ['a', 'b']);
  wellFormed(r);
});

test('maxEdges と options に不正な値を渡すと、既定の値になる', () => {
  for (const bad of [0, -1, NaN, 1.5, '3', null, Infinity]) {
    assert.equal(run('function a(){ a(); }', { maxEdges: bad }).edges.length, 1);
  }
  for (const bad of [null, 0, 'x', true, []]) {
    assert.equal(run('function a(){ a(); }', bad).nodes.length, 1);
  }
});

test('export default の名前のないクラスのメソッドを、ノードにする', () => {
  const r = run('export default class { m() { helper(); } }\nfunction helper() {}');
  assert.deepEqual(names(r).sort(), ['(default).m', 'helper']);
  assert.deepEqual(edgePairs(r), ['(default).m->helper']);
});

test('名前のない export default の関数・アロー関数も、ノードにする', () => {
  for (const decl of ['export default function () { helper(); }', 'export default () => helper();']) {
    const r = run(decl + '\nfunction helper() {}');
    assert.deepEqual(edgePairs(r), ['(default)->helper'], decl);
    assert.ok(!names(r).includes('(top-level)'));
  }
});

test('名前のないクラス式どうしで、this のメソッド呼び出しが混ざらない', () => {
  const r = run('foo(class { a() { this.b(); } b() {} }, class { b() {} });');
  const anon = r.nodes.filter((n) => /^\(anonymous@/.test(n.name));
  assert.equal(anon.length, 3);
  assert.equal(edgePairs(r).filter((e) => e.includes('anonymous') && e.includes('.a->')).length, 1);
});

test('function 式・オブジェクトメソッド・入れ子の関数宣言の this は、外側のクラスに接続しない', () => {
  const cases = [
    'class A { m() { const o = { n() { this.k(); } }; } k() {} }',
    'class A { m() { [1].forEach(function () { this.k(); }); } k() {} }',
    'class A { m() { function h() { this.k(); } } k() {} }',
  ];
  for (const src of cases) {
    const r = run(src);
    assert.deepEqual(edgePairs(r), [], src);
  }
});

test('アロー関数とクラスプロパティの this は、クラスのメソッドに接続する', () => {
  assert.deepEqual(edgePairs(run('class A { m() { [1].forEach(() => this.k()); } k() {} }')), ['A.m->A.k']);
  assert.deepEqual(edgePairs(run('class A { f = () => this.g(); g() {} }')), ['A.f->A.g']);
  assert.deepEqual(edgePairs(run('class A { f = function () { this.g(); }; g() {} }')), ['A.f->A.g']);
});

test('ES5 式のコンストラクタ関数の new を、その関数に接続する', () => {
  const r = run('function Foo() {}\nfunction g() { new Foo(); }');
  assert.deepEqual(edgePairs(r), ['g->Foo']);
  assert.deepEqual(externalPairs(r), []);
});

test('class と同名の関数があるときは、コンストラクタを優先する', () => {
  const r = run('class Foo { constructor() {} }\nfunction g() { new Foo(); }');
  assert.deepEqual(edgePairs(r), ['g->Foo.constructor']);
});

test('分割代入・レスト引数・配列の分割・catch の変数も、外側の型を隠す', () => {
  const inner = [
    'const g = ({ c }) => c.add();',
    'const g = (...c) => c.add();',
    'const g = ([c]) => c.add();',
    'const g = ({ x: { c } }) => c.add();',
    'const g = ({ ...c }) => c.add();',
    'const g = () => { const { c } = make(); c.add(); };',
    'const g = () => { try { make(); } catch (c) { c.add(); } };',
  ];
  for (const body of inner) {
    const r = run(CART + `function f(c: Cart) { ${body} }`);
    assert.ok(!edgePairs(r).some((e) => e.endsWith('->Cart.add')), body);
    assert.ok(externalPairs(r).includes('g->c.add') || externalPairs(r).includes('f->c.add'), body);
  }
});

test('catch を抜けたあとは、外側の型が有効に戻る', () => {
  const r = run(CART + 'function f(c: Cart) { try { make(); } catch (c) { c.total(); } c.add(1); }');
  assert.deepEqual(edgePairs(r), ['f->Cart.add']);
});

test('上限で省いた関数への呼び出しは、外部ノードにせず、省略として警告する', () => {
  const r = run('function a() { b(); }\nfunction b() {}', { maxNodes: 1 });
  assert.deepEqual(names(r), ['a']);
  assert.equal(r.stats.unresolvedCalls, 0);
  assert.ok(!r.warnings.some((w) => w.type === 'unresolved-calls'));
  assert.ok(r.warnings.some((w) => w.type === 'node-limit' && w.message.includes('1 件は表示しません')));
});

test('上限で省いた関数から出る呼び出しも、未解決に数えない', () => {
  const r = run('function a() {}\nfunction b() { x(); y(); }', { maxNodes: 1 });
  assert.equal(r.stats.unresolvedCalls, 0);
  assert.equal(r.nodes.filter((n) => n.kind === 'external').length, 0);
});

test('警告の文言は、実際に点線のノードが出る件数と食い違わない', () => {
  const r = run('function a() { x(); }');
  const w = r.warnings.find((x) => x.type === 'unresolved-calls');
  assert.ok(w && !w.message.includes('点線'));
});

test('先頭が同じ長い呼び出し式は、別々の外部ノードにする', () => {
  const prefix = 'x'.repeat(MAX_CALLEE_TEXT + 10);
  const r = run(`function f() { ${prefix}a(); ${prefix}b(); ${prefix}a(); }`);
  const ext = r.nodes.filter((n) => n.kind === 'external');
  assert.equal(ext.length, 2);
  assert.equal(new Set(ext.map((n) => n.id)).size, 2);
  assert.ok(ext.every((n) => n.name.length <= MAX_CALLEE_TEXT + 1));
  const lines = r.edges.map((e) => e.lines.length).sort();
  assert.deepEqual(lines, [1, 2]);
});

test('U+2028 / U+2029 / 単独の \\r を含むソースでも、行番号は画面の行（\\n 区切り）に揃う', () => {
  const cases = ['// a\u2028b\nfunction f() {}', '// a\u2029b\nfunction f() {}', 'const s = "a\u2028b";\nfunction f() {}'];
  for (const src of cases) {
    const r = run(src);
    assert.equal(r.nodes.find((n) => n.name === 'f').line, 2, JSON.stringify(src));
  }
  const cr = run('// a\rfunction f() {}\nfunction g() { f(); }');
  assert.equal(cr.nodes.find((n) => n.name === 'f').line, 2);
  assert.equal(cr.nodes.find((n) => n.name === 'g').line, 3);
});

test('解析に渡すソースは、改行の置き換えで長さが変わらない', () => {
  let received = null;
  const src = 'a\u2028b\rc\r\nd\u2029';
  analyze(src, (t) => { received = t; return { program: { type: 'Program', body: [] } }; });
  assert.equal(received.length, src.length);
  assert.equal(received, 'a b\nc\r\nd ');
});

test('関数のノードは、関数本体の範囲を持ち、その範囲のソースが関数になっている', () => {
  const src = 'function a() {}\nconst b = (x) => x;\nclass C { m() {} f = () => 1; }\nexport default function () {}';
  const r = run(src);
  const text = (name) => { const n = r.nodes.find((x) => x.name === name); return src.slice(n.range[0], n.range[1]); };
  assert.equal(text('a'), 'function a() {}');
  assert.equal(text('b'), '(x) => x');
  assert.equal(text('C.m'), 'm() {}');
  assert.equal(text('C.f'), '() => 1');
  assert.equal(text('(default)'), 'function () {}');
  assert.deepEqual(r.nodes.find((n) => n.name === '(top-level)'), undefined);
});

test('(top-level) は、ソース全体の範囲を持つ', () => {
  const src = 'function a() {}\na();';
  const top = run(src).nodes.find((n) => n.name === '(top-level)');
  assert.deepEqual(top.range, [0, src.length]);
});

test('解決できた呼び出しだけを、呼び出し式の位置と接続先の組で返す', () => {
  const src = 'function f() { g(); console.log(1); new K(); }\nfunction g() {}\nclass K {}';
  const r = run(src);
  const idOf = (name) => r.nodes.find((n) => n.name === name).id;
  assert.deepEqual(r.calls.map((c) => src.slice(c.offset, c.offset + 1)), ['g', 'K']);
  assert.deepEqual(r.calls.map((c) => c.to), [[idOf('g')], [idOf('K.constructor')]]);
  assert.ok(r.calls.every((c) => c.from === idOf('f')));
});

test('同名の関数が複数あるときは、呼び出し 1 つに接続先を全て並べる', () => {
  const r = run('function f() {}\nfunction g() { function f() {} f(); }');
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].to.length, 2);
});

test('任意の呼び出し関係で、calls の接続元・接続先は、必ずノードに存在し、矢印の数と整合する', () => {
  fc.assert(fc.property(callGraph, (g) => {
    const r = run(toSource(g));
    const ids = new Set(r.nodes.map((n) => n.id));
    for (const c of r.calls) assert.ok(ids.has(c.from) && c.to.every((t) => ids.has(t)));
    assert.equal(r.calls.length, g.calls.length);
    assert.equal(new Set(r.calls.map((c) => c.offset)).size, r.calls.length);
  }), { numRuns: 100 });
});

test('エラー時の結果にも、calls を含める', () => {
  for (const r of [run(null), run('x'.repeat(MAX_SOURCE_LENGTH + 1)), run('function ( {')]) assert.deepEqual(r.calls, []);
});
