import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import dagre from 'dagre';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS } from '../public/tools/call-graph-viewer/analyze.js';
import { buildFlow, MAX_FLOW_ARGS } from '../public/tools/call-graph-viewer/flow.js';
import {
  layoutNodes, wrapText, wirePath, wireCurve, gridLayout, makeDagreLayout,
  MIN_W, MAX_W, HEADER_H, MAX_BODY_LINES, BODY_WRAP, MAX_CALL_ROWS, MAX_ARG_ROWS,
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
const byLabel = (model, text) => model.nodes.find((n) => n.bodyLines.map((l) => l.text).join('').startsWith(text));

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

test('ヘッダは、構文の種類を表す（if / switch / for / return など）', () => {
  const m = modelOf('function f(x, xs) { if (x) return 1; switch (x) { case 1: break; default: throw e; } for (const y of xs) continue; function g() {} try { a(); } finally { b(); } }');
  const headers = m.nodes.map((n) => n.header);
  for (const h of ['開始', 'if', 'return', 'switch', 'case', 'break', 'throw', 'for', 'continue', '関数', 'try', 'finally', '終了']) assert.ok(headers.includes(h), h);
  assert.ok(m.nodes.find((n) => n.header === 'default:' || n.header === 'case'));
  checkModel(m);
});

test('呼び出しは、1 行ずつ並び、戻り値のピンを右に、引数のピンを左に持つ', () => {
  const m = modelOf('function f(x) { run(x, 2); }');
  const n = byLabel(m, 'run(x, 2);');
  assert.deepEqual(n.rows.map((r) => [r.type, r.text]), [['call', 'run'], ['arg', 'x'], ['arg', '2']]);
  assert.equal(n.rows[0].pin.x, n.x + n.width);
  assert.equal(n.rows[1].pin.x, n.x);
  checkModel(m);
});

test('呼び出し・引数が多いときは、行数に上限を設け、残りは件数の行で示す', () => {
  const args = Array.from({ length: MAX_FLOW_ARGS + 3 }, (_, i) => `a${i}`).join(', ');
  const calls = Array.from({ length: MAX_CALL_ROWS + 3 }, (_, i) => `c${i}()`).join(' + ');
  const m1 = modelOf(`function f() { run(${args}); }`);
  const n1 = byLabel(m1, 'run(');
  assert.equal(n1.rows.filter((r) => r.type === 'arg').length, Math.min(MAX_FLOW_ARGS, MAX_ARG_ROWS));
  assert.ok(n1.rows.some((r) => r.type === 'more' && r.text.includes('3 件の引数')));
  const m2 = modelOf(`function f() { x = ${calls}; }`);
  const n2 = byLabel(m2, 'x =');
  assert.equal(n2.rows.filter((r) => r.type === 'call').length, MAX_CALL_ROWS);
  assert.ok(n2.rows.some((r) => r.type === 'more' && r.text.includes('3 件の呼び出し')));
  checkModel(m1);
  checkModel(m2);
});

test('長いコードは、折り返し、行数の上限で切る', () => {
  const m = modelOf(`function f() { x = '${'a'.repeat(300)}'; }`);
  const n = m.nodes.find((x) => x.header === '文');
  assert.ok(n.bodyLines.length <= MAX_BODY_LINES);
  assert.ok(n.bodyLines.every((l) => l.text.length <= BODY_WRAP));
  checkModel(m);
});

test('入れ子の関数は、行として載せる', () => {
  const m = modelOf('function f(xs) { xs.forEach((y) => { a(y); }); }');
  const n = byLabel(m, 'xs.forEach');
  assert.deepEqual(n.rows.filter((r) => r.type === 'nested').map((r) => r.text), ['ƒ (1行目)']);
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

test('変数は、左右のデータピンになる。引数と定義は右の出力、条件・反復対象・戻り値は左の入力', () => {
  const m = modelOf('function f(xs: number[], n: number): number { let s = 0; for (const v of xs) { if (v > n) { s += v; } } return s; }');
  const labels = (n, side) => n[side].map((p) => p.label);
  assert.deepEqual(labels(m.nodes[0], 'dataOut'), ['xs: number[]', 'n: number']);
  assert.deepEqual(labels(byLabel(m, 'let s'), 'dataOut'), ['s: number']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'for'), 'dataIn'), ['反復対象: xs']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'for'), 'dataOut'), ['v']);
  assert.deepEqual(labels(m.nodes.find((n) => n.header === 'if'), 'dataIn'), ['条件: v > n']);
  assert.deepEqual(labels(m.nodes[m.nodes.length - 1], 'dataIn'), ['戻り値: number']);
  for (const n of m.nodes) {
    for (const p of n.dataIn) assert.equal(p.x, n.x);
    for (const p of n.dataOut) assert.equal(p.x, n.x + n.width);
  }
  checkModel(m);
  checkNoOverlap(m);
});

test('変数の配線は、定義の出力ピンから、読む入力ピンにつながり、戻り値の配線も含む', () => {
  const flow = flowOf('function f(x) { return x; }');
  const m = layoutNodes(flow, dagreLayout);
  const data = m.wires.filter((w) => w.kind === 'data' || w.kind === 'return');
  assert.deepEqual(data.map((w) => [w.kind, w.name]).sort(), [['data', 'x'], ['return', '戻り値']]);
  const byId = new Map(m.nodes.flatMap((n) => [...n.dataIn, ...n.dataOut]).map((p) => [p.id, p]));
  for (const w of data) assert.ok(byId.has(w.fromPin) && byId.has(w.toPin));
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
