import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import dagre from 'dagre';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS } from '../public/tools/call-graph-viewer/analyze.js';
import { buildFlow, MAX_FLOW_ARGS } from '../public/tools/call-graph-viewer/flow.js';
import {
  layoutNodes, visibleEdges, wrapText, wirePath, wireCurve, gridLayout, makeDagreLayout,
  MIN_W, MAX_W, HEADER_H, MAX_BODY_LINES, MAX_CALL_ROWS,
} from '../public/tools/call-graph-viewer/node-layout.js';
import { program } from './flow-arbitraries.mjs';

const parse = (src) => babelParse(src, PARSER_OPTIONS);
const dagreLayout = makeDagreLayout(dagre);

function flowOf(src, name = 'f') {
  const r = analyze(src, parse);
  const node = r.nodes.find((n) => n.name === name);
  return buildFlow(src, parse, node.range);
}
const modelOf = (src, layoutFn = dagreLayout) => layoutNodes(flowOf(src), layoutFn);
const byLabel = (model, text) => model.nodes.find((n) => n.label.startsWith(text));

// どの結果でも成り立つ性質
function checkModel(model) {
  const ids = model.nodes.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
  const pins = new Map();
  const add = (p) => { assert.ok(!pins.has(p.id), `ピン ID が重複: ${p.id}`); assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y)); pins.set(p.id, p); };
  for (const n of model.nodes) {
    assert.ok(n.width >= MIN_W && n.width <= MAX_W, `幅 ${n.width}`);
    assert.ok(n.height > HEADER_H);
    if (n.inPin) add(n.inPin);
    for (const p of [...n.outPins, ...n.dataIn, ...n.dataOut]) add(p);
    for (const r of n.rows) if (r.pin) add(r.pin);
    for (const p of [n.inPin, ...n.outPins, ...n.dataIn, ...n.dataOut, ...n.rows.map((r) => r.pin)].filter(Boolean)) {
      assert.ok(p.y >= n.y && p.y <= n.y + n.height, 'ピンがノードの外');
      assert.ok(p.x === n.x || p.x === n.x + n.width, 'ピンがノードの左右の縁にない');
    }
    for (const l of n.bodyLines) assert.ok(l.y > n.y && l.y < n.y + n.height);
  }
  for (const w of model.wires) {
    const out = pins.get(w.fromPin);
    const to = pins.get(w.toPin);
    assert.ok(out && to, '配線のピンが無い');
    assert.ok(w.d.startsWith(`M ${Math.round(out.x * 10) / 10} ${Math.round(out.y * 10) / 10} C `), w.d);
    assert.ok(w.d.endsWith(`${Math.round(to.x * 10) / 10} ${Math.round(to.y * 10) / 10}`), w.d);
  }
  const b = model.bounds;
  for (const n of model.nodes) assert.ok(n.x >= b.x - 1e-6 && n.y >= b.y - 1e-6 && n.x + n.width <= b.x + b.width + 1e-6 && n.y + n.height <= b.y + b.height + 1e-6);
  // 配線の制御点も、境界に収まる（曲線は制御点の凸包の中に収まるので、配線が見切れない）
  for (const w of model.wires) for (const [x, y] of w.points) assert.ok(x >= b.x - 1e-6 && y >= b.y - 1e-6 && x <= b.x + b.width + 1e-6 && y <= b.y + b.height + 1e-6);
}
const overlaps = (a, b) => a.x < b.x + b.width - 0.5 && b.x < a.x + a.width - 0.5 && a.y < b.y + b.height - 0.5 && b.y < a.y + a.height - 0.5;
function checkNoOverlap(model) {
  for (let i = 0; i < model.nodes.length; i++) for (let j = i + 1; j < model.nodes.length; j++) assert.ok(!overlaps(model.nodes[i], model.nodes[j]), `${model.nodes[i].id} と ${model.nodes[j].id} が重なる`);
}

test('wrapText は、幅で折り返し、行数の上限を超える分は「…」で終える', () => {
  assert.deepEqual(wrapText('abcdef', 3, 5), ['abc', 'def']);
  assert.deepEqual(wrapText('abcdefghi', 3, 2), ['abc', 'de…']);
  assert.deepEqual(wrapText('', 3, 2), []);
  for (const bad of [null, undefined, 1, {}]) assert.deepEqual(wrapText(bad, 3, 2), []);
  assert.ok(wrapText('x'.repeat(500), 'a', 'b').length <= MAX_BODY_LINES);
});

test('任意の文字列で、wrapText の各行は幅以下で、行数は上限以下。収まるなら元に戻る', () => {
  fc.assert(fc.property(fc.string({ maxLength: 120 }), fc.integer({ min: 2, max: 20 }), fc.integer({ min: 1, max: 5 }), (t, w, m) => {
    const lines = wrapText(t, w, m);
    assert.ok(lines.length <= m);
    for (const l of lines) assert.ok(l.length <= w);
    if (t.length <= w * m) assert.equal(lines.join(''), t);
  }), { numRuns: 200 });
});

test('wirePath は、前向きにも後ろ向きにも、有限の座標の曲線を返し、不正な座標は空にする', () => {
  assert.equal(wirePath(0, 0, 100, 50), 'M 0 0 C 50 0, 50 50, 100 50');
  const back = wirePath(100, 0, 0, 50);
  assert.ok(back.startsWith('M 100 0 C ') && back.endsWith(', 0 50'));
  // 後ろ向きの配線は、始点と終点の下へ回り込む
  assert.ok(wireCurve(100, 0, 0, 50).points.slice(1, 3).every(([, y]) => y > 50));
  assert.ok(wireCurve(0, 0, 200, 50).points.slice(1, 3).every(([, y]) => y === 0 || y === 50));
  for (const bad of [NaN, Infinity, undefined, null, '1']) {
    assert.equal(wirePath(bad, 0, 1, 1), '');
    assert.deepEqual(wireCurve(bad, 0, 1, 1), { d: '', points: [] });
  }
  fc.assert(fc.property(fc.double({ min: -1e4, max: 1e4, noNaN: true }), fc.double({ min: -1e4, max: 1e4, noNaN: true }), fc.double({ min: -1e4, max: 1e4, noNaN: true }), fc.double({ min: -1e4, max: 1e4, noNaN: true }), (a, b, c, d) => {
    assert.ok(!/NaN|Infinity/.test(wirePath(a, b, c, d)));
  }), { numRuns: 200 });
});

test('分岐・ループ・try は、出口のピンが複数あり、ラベルで区別する。出口が 1 つだけなら、ラベルは付けない', () => {
  const m = modelOf('function f(x) { if (x) a(); else b(); while (x) { c(); } try { d(); } catch (e) { g(); } h(); }');
  const labels = (n) => n.outPins.map((p) => p.label);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'if')), ['はい', 'いいえ']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'while')), ['くり返す', '終わる']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'try')), ['', '例外']);
  assert.deepEqual(labels(byLabel(m, 'a();')), ['']);
  assert.equal(m.nodes[0].inPin, null);
  assert.deepEqual(m.nodes[m.nodes.length - 1].outPins, []);
  assert.ok(m.nodes.slice(1).every((n) => n.inPin));
  checkModel(m);
});

test('ヘッダは、操作の種類（と、名前・演算子）を表す', () => {
  const src = 'function f(x, xs, o) { const c = new Cart(); c.add(x); use(x); x += 1; o.p = 2; x++; delete o.k; if (x) return 1; switch (x) { case 1: break; default: throw e; } for (const y of xs) continue; function g() {} try { a(); } finally { b(); } }';
  const m = modelOf(src);
  const headers = m.nodes.map((n) => n.header);
  for (const h of ['開始', '生成: Cart', '変数宣言 const', 'メソッド: Cart.add', '関数: use', '代入 +=', 'プロパティ代入: p', '更新 ++', '式', 'if', 'return', 'switch', 'case', 'default', 'break', 'throw', 'for-of', 'continue', '関数宣言: g', 'try', 'finally', '終了']) {
    assert.ok(headers.includes(h), `${h} が無い: ${headers.join(' / ')}`);
  }
  assert.ok(!headers.includes('文'));
  checkModel(m);
});

test('メソッド実行は、対象と引数の入力ピン（左）と、戻り値の出力ピン（右）を持つ。識別子そのものの入力は、プルダウンになる', () => {
  const m = modelOf('function f(o, a) { o.run(a, a + 1); }');
  const n = byLabel(m, 'o.run');
  assert.deepEqual(n.dataIn.map((p) => [p.label, p.dropdown]), [['対象 ▾ o', true], ['引数 ▾ a', true], ['引数: ‹a + 1›', false]]);
  assert.deepEqual(n.dataOut.map((p) => p.label), ['戻り値']);
  for (const p of n.dataIn) assert.equal(p.x, n.x);
  for (const p of n.dataOut) assert.equal(p.x, n.x + n.width);
  assert.deepEqual(n.rows, []);
  checkModel(m);
});

test('プルダウンは、そのノードの位置でスコープに入っている変数を、候補（内側が先）として持ち、定義するノードを指す', () => {
  const m = modelOf('function f(a) { let x = 1; { let y = 2; use(x); } use(y); }');
  const uses = m.nodes.filter((n) => n.header === '関数: use');
  const pin = uses[0].dataIn[0];
  assert.deepEqual(pin.options.map((o) => o.name), ['y', 'a', 'x']);
  assert.equal(pin.variable.name, 'x');
  assert.equal(pin.options.find((o) => o.name === 'a').node, m.nodes[0].id);
  assert.equal(pin.options.find((o) => o.name === 'x').node, byLabel(m, 'let x').id);
  assert.equal(pin.options.find((o) => o.name === 'y').node, byLabel(m, 'let y').id);
  assert.ok(pin.options.every((o) => m.nodes.some((n) => n.id === o.node)));
  // ブロックの外では、内側の y はスコープに入らない（y は、グローバルの未定義の名前）
  assert.deepEqual(uses[1].dataIn.map((p) => p.dropdown), [false]);
  checkModel(m);
});

test('式（識別子でないもの）の入力は、プルダウンにならず、候補を持たない', () => {
  const m = modelOf('function f(x, n) { if (x && n) { a(); } }');
  const cond = m.nodes.find((n) => n.header === 'if');
  assert.deepEqual(cond.dataIn.map((p) => [p.label, p.dropdown, p.options]), [['条件: x && n', false, undefined]]);
});

test('引数が多い呼び出しは、上限までの入力ピンと、残りを 1 つにまとめたピンを持つ', () => {
  const names = Array.from({ length: MAX_FLOW_ARGS + 3 }, (_, i) => `a${i}`).join(', ');
  const m = modelOf(`function f(${names}) { run(${names}); }`);
  const n = byLabel(m, 'run(');
  assert.equal(n.dataIn.length, MAX_FLOW_ARGS + 1);
  assert.equal(n.dataIn[MAX_FLOW_ARGS].label, '引数: ほか 3 件');
  checkModel(m);
});

test('ラベルが長い式の入力は、クリップされ、ノードの幅に収まる', () => {
  const m = modelOf(`function f() { x = '${'a'.repeat(300)}'; }`);
  const n = m.nodes.find((x) => x.header.startsWith('代入'));
  assert.ok(n.dataIn.every((p) => p.label.length <= 29));
  assert.ok(n.width <= MAX_W);
  checkModel(m);
});

test('入れ子の関数は、行として載せる', () => {
  const m = modelOf('function f(xs) { xs.forEach((y) => { a(y); }); }');
  const n = m.nodes.find((x) => x.header.startsWith('関数値'));
  assert.deepEqual(n.rows.filter((r) => r.type === 'nested').map((r) => r.text), ['ƒ (1行目)']);
  checkModel(m);
});

test('矢印は、配線 1 本ずつになり、配線の端点は、ピンの座標と一致する', () => {
  const flow = flowOf('function f(xs) { for (const x of xs) { if (x) continue; a(x); } b(); }');
  const m = layoutNodes(flow, dagreLayout);
  assert.equal(m.wires.length, flow.edges.length + flow.dataWires.length);
  checkModel(m);
  // 後ろ向きの配線（ループの戻り）を含む
  assert.ok(m.wires.some((w) => w.kind === 'loop'));
});

test('ランダムに入れ子にした構文でも、ピン・配線・境界の性質が成り立ち、ノードは重ならない', () => {
  fc.assert(fc.property(program, ({ src }) => {
    const flow = flowOf(src);
    for (const layoutFn of [dagreLayout, undefined]) {
      const m = layoutNodes(flow, layoutFn);
      assert.equal(m.nodes.length, flow.nodes.length, src);
      assert.equal(m.wires.length, flow.edges.length + flow.dataWires.length, src);
      assert.deepEqual(m.warnings, []);
      checkModel(m);
      checkNoOverlap(m);
    }
  }), { numRuns: 150 });
});

test('同じ入力なら、同じ結果になる', () => {
  fc.assert(fc.property(program, ({ src }) => {
    const flow = flowOf(src);
    assert.deepEqual(layoutNodes(flow, dagreLayout), layoutNodes(flow, dagreLayout));
  }), { numRuns: 50 });
});

test('配置の関数が例外・不正な結果を返しても、単純な並べ方で続け、警告する', () => {
  const flow = flowOf('function f(x) { if (x) a(); b(); }');
  const bads = [
    () => { throw new Error('boom'); },
    () => null,
    () => ({}),
    () => new Map(),
    (items) => new Map(items.map((i) => [i.id, { x: NaN, y: 0 }])),
    (items) => new Map(items.map((i, k) => [i.id, k === 0 ? { x: 0 } : { x: 1, y: 1 }])),
  ];
  for (const bad of bads) {
    const m = layoutNodes(flow, bad);
    assert.equal(m.nodes.length, flow.nodes.length);
    assert.ok(m.warnings.some((w) => w.type === 'layout-error'));
    checkModel(m);
    checkNoOverlap(m);
  }
  const none = layoutNodes(flow);
  assert.deepEqual(none.warnings, []);
  assert.equal(none.nodes.length, flow.nodes.length);
});

test('不正な flow を渡しても、例外を投げず、空の結果を返す', () => {
  for (const bad of [null, undefined, 0, 'x', [], {}, { nodes: 1, edges: [] }, { nodes: [], edges: null }]) {
    const m = layoutNodes(bad, dagreLayout);
    assert.deepEqual(m.nodes, []);
    assert.deepEqual(m.wires, []);
  }
  assert.deepEqual(layoutNodes({ nodes: [], edges: [] }, dagreLayout).bounds, { x: 0, y: 0, width: 0, height: 0 });
});

test('不正なノード・矢印は、読み飛ばし、残りで続ける', () => {
  const flow = {
    nodes: [
      { id: 'a', kind: 'start', label: '開始' },
      { id: 'a', kind: 'stmt', label: '重複' },
      { id: '', kind: 'stmt', label: '空の ID' },
      null,
      7,
      { id: 'b', kind: 'stmt', label: 123, line: NaN, endLine: 'x', calls: 'x', nested: null, callsMore: -5 },
      { id: 'c', kind: 'unknown-kind', label: 'x'.repeat(5000), calls: [null, { text: 5, args: [1, 'ok'] }] },
      { id: 'd', kind: 'end' },
    ],
    edges: [
      { from: 'a', to: 'b', kind: 'next' },
      { from: 'b', to: 'zzz', kind: 'next' },
      { from: 'zzz', to: 'b' },
      null,
      { from: 'b', to: 'c', kind: 5, label: {} },
      { from: 'c', to: 'd' },
    ],
    warnings: [],
  };
  const m = layoutNodes(flow, dagreLayout);
  assert.deepEqual(m.nodes.map((n) => n.id), ['a', 'b', 'c', 'd']);
  assert.ok(m.warnings.some((w) => w.type === 'layout-edges'));
  assert.equal(m.wires.length, 3);
  checkModel(m);
  checkNoOverlap(m);
});

test('任意の（壊れた）グラフでも、例外を投げず、整った結果を返す', () => {
  const kind = fc.constantFrom('start', 'end', 'stmt', 'branch', 'loop', 'jump', 'try', 'catch', 'finally', 'case', 'nested', 'x');
  const node = fc.record({ id: fc.constantFrom('a', 'b', 'c', 'd', 'e'), kind, label: fc.oneof(fc.string({ maxLength: 80 }), fc.constant(undefined), fc.integer()), line: fc.oneof(fc.integer(), fc.constant(NaN)), calls: fc.oneof(fc.array(fc.record({ text: fc.string({ maxLength: 20 }), args: fc.array(fc.string({ maxLength: 10 }), { maxLength: 7 }) }), { maxLength: 7 }), fc.constant(null)) });
  const edge = fc.record({ from: fc.constantFrom('a', 'b', 'c', 'd', 'e', 'z'), to: fc.constantFrom('a', 'b', 'c', 'd', 'e', 'z'), kind: fc.constantFrom('next', 'true', 'false', 'loop', 'exception', 'fallthrough', 'zzz'), label: fc.option(fc.constantFrom('はい', 'いいえ', '例外'), { nil: undefined }) });
  fc.assert(fc.property(fc.array(node, { maxLength: 8 }), fc.array(edge, { maxLength: 12 }), (nodes, edges) => {
    for (const layoutFn of [dagreLayout, undefined]) {
      const m = layoutNodes({ nodes, edges, warnings: [] }, layoutFn);
      checkModel(m);
      checkNoOverlap(m);
    }
  }), { numRuns: 200 });
});

test('gridLayout は、すべてのノードに有限の座標を割り当てる', () => {
  const items = Array.from({ length: 30 }, (_, i) => ({ id: `n${i}`, width: 150 + i, height: 60 }));
  const pos = gridLayout(items);
  assert.equal(pos.size, 30);
  for (const p of pos.values()) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));
});

test('変数は、左右のデータピンになる。引数と定義は右の出力、条件・反復対象・return の値は左の入力', () => {
  const m = modelOf('function f(xs: number[], n: number): number { let s = 0; for (const v of xs) { if (v > n) { s += v; } } return s; }');
  const labels = (n, side) => n[side].map((p) => p.label);
  assert.deepEqual(labels(m.nodes[0], 'dataOut'), ['xs: number[]', 'n: number']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === '変数宣言 let'), 'dataOut'), ['s: number']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'for-of'), 'dataIn'), ['反復対象 ▾ xs']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'for-of'), 'dataOut'), ['v']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'if'), 'dataIn'), ['条件: ‹v > n›']);
  assert.deepEqual(labels(m.nodes[m.nodes.length - 1], 'dataIn'), ['値 ▾ s']);
  assert.equal(m.nodes[m.nodes.length - 1].header, 'return: number');
  for (const n of m.nodes) {
    for (const p of n.dataIn) assert.equal(p.x, n.x);
    for (const p of n.dataOut) assert.equal(p.x, n.x + n.width);
  }
  checkModel(m);
  checkNoOverlap(m);
});

test('配線は、値の受け渡し（value）・変数の定義元（read）に分かれ、ピンの座標につながる', () => {
  const flow = flowOf('function f(c) { const t = g(c.size()); return t; }');
  const m = layoutNodes(flow, dagreLayout);
  const kinds = (k) => m.wires.filter((w) => w.kind === k).map((w) => w.name).sort();
  assert.deepEqual(kinds('value'), ['', '']);
  assert.deepEqual(kinds('read'), ['c', 't']);
  assert.deepEqual(kinds('return'), []);
  const byId = new Map(m.nodes.flatMap((n) => [...n.dataIn, ...n.dataOut]).map((p) => [p.id, p]));
  for (const w of m.wires.filter((x) => x.kind === 'value' || x.kind === 'read' || x.kind === 'return')) assert.ok(byId.has(w.fromPin) && byId.has(w.toPin));
  checkModel(m);
});

test('変数の配線が、表示されていないピンや、壊れた形のときは、読み飛ばして警告する', () => {
  const flow = flowOf('function f(x) { return x; }');
  const broken = {
    ...flow,
    dataWires: [
      ...flow.dataWires,
      { from: { node: 'f0', pin: 'zzz' }, to: { node: 'f1', pin: 'i0' }, name: 'x', kind: 'data' },
      { from: { node: 'none', pin: 'o0' }, to: { node: 'f1', pin: 'i0' }, name: 'x', kind: 'data' },
      null,
      7,
      { from: null, to: {} },
    ],
  };
  const m = layoutNodes(broken, dagreLayout);
  assert.equal(m.wires.length, flow.edges.length + flow.dataWires.length);
  assert.ok(m.warnings.some((w) => w.type === 'layout-data'));
  checkModel(m);
  for (const bad of [null, 'x', 5, {}]) assert.equal(layoutNodes({ ...flow, dataWires: bad }, dagreLayout).wires.length, flow.edges.length);
});

test('変数のピンが多いノードでも、行と幅が、ピンとラベルを収められる', () => {
  const params = Array.from({ length: 12 }, (_, i) => `argument${i}: SomeVeryLongTypeName${i}`).join(', ');
  const m = modelOf(`function f(${params}) { g(); }`);
  const start = m.nodes[0];
  assert.equal(start.dataOut.length, 12);
  assert.ok(start.height > HEADER_H + 12 * 20 - 1);
  assert.ok(start.width <= MAX_W);
  checkModel(m);
});

test('後ろ向きの変数の配線は、実行の配線より、小さく回り込む', () => {
  assert.ok(wireCurve(100, 0, 0, 50, true).points[1][1] < wireCurve(100, 0, 0, 50).points[1][1]);
});

test('演算・配列・オブジェクトのノードは、種類ごとのヘッダと、要素ごとの入力ピンを持つ', () => {
  const m = layoutNodes(flowOf('function f(a, b) { const v = [a + 1, !b, { k: a }]; }'), dagreLayout);
  assert.deepEqual(m.nodes.map((n) => n.header), ['開始', '演算: +', '単項演算: !', 'オブジェクト', '配列', '変数宣言 const', '終了']);
  const arr = m.nodes.find((n) => n.header === '配列');
  assert.deepEqual(arr.dataIn.map((p) => p.label), ['要素: ‹a + 1›', '要素: ‹!b›', '要素: ‹{…}›']);
  assert.deepEqual(arr.dataOut.map((p) => p.label), ['戻り値: Array']);
  checkModel(m);
  checkNoOverlap(m);
});

test('フィールドのノードは、フィールドのプルダウンを持ち、候補は、代入するノードを指す（無ければ選べない）', () => {
  const src = 'class A {\n  reset() { this.items = []; use(this.items); }\n  other() { return this.rate + this.items.length; }\n}';
  const r = analyze(src, parse);
  const flow = buildFlow(src, parse, r.nodes.find((n) => n.name === 'A.reset').range);
  const m = layoutNodes(flow, dagreLayout);
  const prop = m.nodes.find((n) => n.header === 'フィールド: items');
  const pin = prop.dataIn[0];
  assert.deepEqual([pin.label, pin.dropdown], ['フィールド ▾ items', true]);
  assert.deepEqual(pin.options.map((o) => [o.name, o.kind, o.node]), [['items', 'field', m.nodes.find((n) => n.header === 'プロパティ代入: items').id], ['rate', 'field', null]]);
  assert.equal(pin.variable.binding, 'field:items');
  checkModel(m);
});

test('準備のノード（演算・配列・変数宣言など）は、実行ピンを持たず、実行線はそれを飛ばしてつながる', () => {
  const m = layoutNodes(flowOf('function f(xs) { const c = new Cart(); for (const p of [100, 250]) { c.add(p); } if (c.total() > 0) { show(c); } }'), dagreLayout);
  const execKinds = ['start', 'new', 'loop', 'method', 'branch', 'func', 'end'];
  const pure = m.nodes.filter((n) => n.pure);
  // if の条件の中の呼び出し（c.total()）も、実行線から外れる
  assert.deepEqual(pure.map((n) => n.kind).sort(), ['array', 'binop', 'declare', 'method']);
  for (const n of pure) assert.deepEqual([n.inPin, n.outPins], [null, []]);
  for (const n of m.nodes.filter((x) => !x.pure)) assert.ok(execKinds.includes(n.kind), n.kind);
  const head = new Map(m.nodes.map((n) => [n.id, n.header]));
  const exec = m.wires.filter((w) => ['next', 'true', 'false', 'loop'].includes(w.kind)).map((w) => `${head.get(w.from)}->${head.get(w.to)}`);
  assert.ok(exec.includes('生成: Cart->ループ') || exec.some((e) => e.startsWith('生成: Cart->for-of')), exec.join(' / '));
  assert.ok(exec.every((e) => !/変数宣言|配列|演算/.test(e)), exec.join(' / '));
  checkModel(m);
  checkNoOverlap(m);
});

test('準備のノードを飛ばした実行の辺は、準備でないノードの間の到達関係を変えない（ランダムな文の並び）', () => {
  fc.assert(fc.property(program, (src) => {
    let flow;
    try {
      flow = flowOf(src);
    } catch {
      return;
    }
    if (!flow.nodes.length) return;
    const pureIds = new Set(flow.nodes.filter((n) => n.pure).map((n) => n.id));
    const reach = (edges, from) => {
      const out = new Map();
      for (const e of edges) (out.get(e.from) || out.set(e.from, []).get(e.from)).push(e.to);
      const seen = new Set();
      const stack = [...(out.get(from) || [])];
      while (stack.length) {
        const id = stack.pop();
        if (seen.has(id)) continue;
        seen.add(id);
        stack.push(...(out.get(id) || []));
      }
      return seen;
    };
    const shown = visibleEdges(flow.nodes, flow.edges);
    for (const e of shown) assert.ok(!pureIds.has(e.from) && !pureIds.has(e.to));
    for (const n of flow.nodes.filter((x) => !pureIds.has(x.id))) {
      const before = [...reach(flow.edges, n.id)].filter((id) => !pureIds.has(id)).sort();
      const after = [...reach(shown, n.id)].sort();
      assert.deepEqual(after, before);
    }
    const m = layoutNodes(flow, dagreLayout);
    checkModel(m);
    checkNoOverlap(m);
  }), { numRuns: 80 });
});

test('準備のノードの配置・入力が不正でも、例外を投げず、ノードは重ならない', () => {
  assert.doesNotThrow(() => visibleEdges([], []));
  assert.deepEqual(visibleEdges([{ id: 'a', pure: true }], [{ from: 'a', to: 'a', kind: 'next' }]), []);
  // 準備のノードだけが循環していても、止まる
  const nodes = [{ id: 's', kind: 'start' }, { id: 'p', pure: true }, { id: 'q', pure: true }];
  const edges = [{ from: 's', to: 'p', kind: 'next' }, { from: 'p', to: 'q', kind: 'next' }, { from: 'q', to: 'p', kind: 'next' }];
  assert.deepEqual(visibleEdges(nodes, edges), []);
  const failing = () => { throw new Error('x'); };
  const m = layoutNodes(flowOf('function f(a) { const v = a + 1; use(v * 2); }'), failing);
  assert.ok(m.warnings.some((w) => w.type === 'layout-error'));
  checkNoOverlap(m);
});

// --- ノード上の編集 ---
test('リテラルの入力は、種類と値を持つピンになり、演算子と削除は、ノードの編集情報になる', () => {
  const m = modelOf('function f(a) {\n  const n = 10;\n  g(a, "s", true);\n  return a + n;\n}\nfunction g() {}');
  const lits = m.nodes.flatMap((n) => n.dataIn.filter((p) => p.literal).map((p) => `${p.literal.kind}:${p.literal.text}`));
  assert.deepEqual(lits, ['number:10', 'string:s', 'boolean:true']);
  assert.ok(m.nodes.flatMap((n) => n.dataIn).filter((p) => p.literal).every((p) => !p.dropdown));
  const op = m.nodes.find((n) => n.kind === 'binop');
  assert.deepEqual(op.edit.operator.options.includes('-'), true);
  assert.equal(op.edit.operator.text, '+');
  assert.equal(m.nodes.find((n) => n.header.startsWith('関数: g')).edit.remove, true);
  assert.equal(m.nodes.find((n) => n.kind === 'start').edit.remove, false);
  checkModel(m);
  checkNoOverlap(m);
});

test('壊れた編集情報は、無視される（例外を投げず、編集できない）', () => {
  const flow = flowOf('function f(a) { g(a, 1); }\nfunction g() {}');
  const bad = {
    ...flow,
    nodes: flow.nodes.map((n, i) => ({
      ...n,
      edit: [null, 5, { operator: { options: 'x' }, remove: 3 }, { operator: null }][i % 4],
      inputs: n.inputs.map((s) => ({ ...s, literal: [null, 7, { kind: 'object', text: 1 }, { kind: 'number' }][i % 4] })),
    })),
  };
  const m = layoutNodes(bad, dagreLayout);
  for (const n of m.nodes) {
    assert.ok(n.edit.operator === null || Array.isArray(n.edit.operator.options));
    assert.equal(typeof n.edit.remove, 'boolean');
    for (const p of n.dataIn) if (p.literal) assert.ok(['number', 'string', 'boolean'].includes(p.literal.kind) && typeof p.literal.text === 'string');
  }
  checkModel(m);
});

test('const のチェックボックスの情報は、ノードの編集情報になる。壊れた値は、持たない', () => {
  const m = modelOf('function f(a) { const x = 1; let y = 2; y = 3; var v = 4; use(x, y, v); }\nfunction use() {}');
  const ks = m.nodes.filter((n) => n.kind === 'declare').map((n) => n.edit.declKind);
  assert.deepEqual(ks.map((k) => k && [k.kind, k.canConst]), [['const', true], ['let', false], null]);
  assert.match(ks[1].reason, /再代入/);
  const flow = flowOf('function f() { const x = 1; }');
  for (const declKind of [null, 5, { kind: 'var' }, { kind: 'const', canConst: 'yes', reason: 3 }]) {
    const bad = layoutNodes({ ...flow, nodes: flow.nodes.map((n) => ({ ...n, edit: { declKind } })) }, dagreLayout);
    for (const n of bad.nodes) assert.ok(n.edit.declKind === null || (['const', 'let'].includes(n.edit.declKind.kind) && typeof n.edit.declKind.canConst === 'boolean' && typeof n.edit.declKind.reason === 'string'));
  }
});

test('const / let のトグルの行は、const・let の宣言ノードにだけあり、ノードの内側に収まる', () => {
  const m = modelOf('function f(xs) { const a = 1; let b = 2; var c = 3; for (const x of xs) {} use(a, b, c); }\nfunction use() {}');
  const withKind = m.nodes.filter((n) => n.rows.some((r) => r.type === 'kind'));
  assert.deepEqual(withKind.map((n) => n.edit.declKind.kind), ['const', 'let']);
  assert.ok(m.nodes.filter((n) => n.kind === 'declare').length > withKind.length);
  for (const n of withKind) {
    const r = n.rows.find((x) => x.type === 'kind');
    assert.ok(r.x >= n.x && r.x + 112 <= n.x + n.width && r.y > n.y && r.y < n.y + n.height, n.header);
    assert.equal(n.rows.filter((x) => x.type === 'kind').length, 1);
  }
  checkModel(m);
  checkNoOverlap(m);
});
