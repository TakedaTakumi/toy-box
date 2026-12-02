import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS, MAX_SOURCE_LENGTH, MAX_NODES } from '../public/tools/call-graph-viewer/analyze.js';

const parse = (src) => babelParse(src, PARSER_OPTIONS);
const run = (src, options) => analyze(src, parse, options);
const names = (r) => r.nodes.map((n) => n.name);
const edgePairs = (r) => {
  const nameOf = new Map(r.nodes.map((n) => [n.id, n.name]));
  return r.edges.map((e) => `${nameOf.get(e.from)}->${nameOf.get(e.to)}`).sort();
};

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
  assert.deepEqual(names(r).sort(), ['C.c', 'C.d', 'a', 'b', 'c', 'helper'].sort());
  assert.deepEqual(edgePairs(r), ['C.c->C.d', 'C.d->helper', 'a->b', 'b->c'].sort());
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

test('呼び出し先が特定できないものは件数だけ警告する', () => {
  const r = run('function a() { console.log(1); unknown(); }');
  assert.equal(r.edges.length, 0);
  assert.equal(r.stats.unresolvedCalls, 2);
  assert.ok(r.warnings.some((w) => w.type === 'unresolved-calls'));
});

test('同名の関数があれば全てに接続し、警告する', () => {
  const r = run('function f() {}\nfunction g() { function f() {} f(); }\n');
  assert.equal(r.edges.length, 2);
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
  assert.equal(r.nodes.length, 5);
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

test('同じ入力なら、結果は常に同じ', () => {
  fc.assert(fc.property(callGraph, (g) => {
    const src = toSource(g);
    assert.deepEqual(run(src), run(src));
  }), { numRuns: 50 });
});

test('任意の文字列を渡しても、例外を投げず形の整った結果を返す', () => {
  fc.assert(fc.property(fc.string({ maxLength: 300 }), (s) => {
    const r = run(s);
    assert.ok(Array.isArray(r.nodes) && Array.isArray(r.edges) && Array.isArray(r.warnings));
    const ids = new Set(r.nodes.map((n) => n.id));
    for (const e of r.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
  }), { numRuns: 200 });
});
