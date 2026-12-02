import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { countLines, lineRange } from '../public/tools/call-graph-viewer/lines.js';
import { visibleGraph, nextEdgeLine, initialJump } from '../public/tools/call-graph-viewer/graph-view.js';

// 画面の改行（テキスト欄の \n）。U+2028 / U+2029 は、テキスト欄では改行として描画されないので、行末の文字として扱う
const BREAKS = ['\n', '\r\n'];
const lineText = fc.string({ maxLength: 8 }).map((s) => s.replace(/[\r\n]/g, ''));
const docParts = fc.array(fc.tuple(lineText, fc.constantFrom(...BREAKS)), { maxLength: 12 });

test('行数は、\\n と \\r\\n を改行として数え、U+2028 / U+2029 は数えない', () => {
  assert.equal(countLines(''), 1);
  assert.equal(countLines('a\nb'), 2);
  assert.equal(countLines('a\r\nb'), 2);
  assert.equal(countLines('a\n'), 2);
  assert.equal(countLines('a\u2028b\u2029c'), 1);
});

test('lineRange は、各行の位置を返し、範囲外・不正な値は null を返す', () => {
  const text = 'ab\r\ncd\u2028ef\ngh';
  assert.deepEqual(lineRange(text, 1), { start: 0, end: 2 });
  assert.deepEqual(lineRange(text, 2), { start: 4, end: 9 });
  assert.deepEqual(lineRange(text, 3), { start: 10, end: 12 });
  for (const bad of [0, -1, 4, 1.5, NaN, Infinity, '1', null, undefined]) assert.equal(lineRange(text, bad), null, String(bad));
  for (const badText of [null, undefined, 1, {}]) assert.equal(lineRange(badText, 1), null);
});

test('任意の文書で、lineRange が切り出す行は、元の行の内容と一致する', () => {
  fc.assert(fc.property(docParts, lineText, (parts, last) => {
    const lines = [...parts.map(([t]) => t), last];
    const text = parts.map(([t, b]) => t + b).join('') + last;
    assert.equal(countLines(text), lines.length);
    lines.forEach((t, i) => {
      const r = lineRange(text, i + 1);
      assert.equal(text.slice(r.start, r.end), t);
    });
    assert.equal(lineRange(text, lines.length + 1), null);
  }), { numRuns: 200 });
});

const graph = {
  nodes: [
    { id: 'm', name: '(top-level)', kind: 'module', line: 1 },
    { id: 'a', name: 'a', kind: 'function', line: 2 },
    { id: 'e', name: 'console.log', kind: 'external', line: 3 },
  ],
  edges: [{ from: 'm', to: 'e', lines: [9] }, { from: 'a', to: 'e', lines: [3] }],
  warnings: [],
};

test('外部を表示するときは、結果をそのまま返す', () => {
  assert.equal(visibleGraph(graph, true), graph);
});

test('外部を隠すと、外部ノードとその矢印、矢印を失った (top-level) を除く', () => {
  const v = visibleGraph(graph, false);
  assert.deepEqual(v.nodes.map((n) => n.id), ['a']);
  assert.deepEqual(v.edges, []);
});

test('外部を隠しても、残る呼び出しを持つ (top-level) は残す', () => {
  const g = { ...graph, edges: [...graph.edges, { from: 'm', to: 'a', lines: [1] }] };
  const v = visibleGraph(g, false);
  assert.deepEqual(v.nodes.map((n) => n.id), ['m', 'a']);
  assert.deepEqual(v.edges, [{ from: 'm', to: 'a', lines: [1] }]);
});

test('visibleGraph は、入力を書き換えず、不正な入力でも例外を投げない', () => {
  const before = JSON.stringify(graph);
  visibleGraph(graph, false);
  assert.equal(JSON.stringify(graph), before);
  for (const bad of [null, undefined, 0, 'x', {}, { nodes: 1, edges: [] }, { nodes: [], edges: null }]) {
    assert.deepEqual(visibleGraph(bad, false), { nodes: [], edges: [], warnings: [] });
  }
});

test('任意のグラフで、外部を隠した結果の矢印の端点は、必ずノードに存在する', () => {
  const node = fc.record({ id: fc.constantFrom('a', 'b', 'c', 'd'), kind: fc.constantFrom('function', 'method', 'external', 'module'), name: fc.string(), line: fc.integer({ min: 1, max: 9 }) });
  const edge = fc.record({ from: fc.constantFrom('a', 'b', 'c', 'd'), to: fc.constantFrom('a', 'b', 'c', 'd'), lines: fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 3 }) });
  fc.assert(fc.property(fc.uniqueArray(node, { selector: (n) => n.id }), fc.array(edge, { maxLength: 8 }), (nodes, edges) => {
    const v = visibleGraph({ nodes, edges, warnings: [] }, false);
    const ids = new Set(v.nodes.map((n) => n.id));
    assert.ok(v.nodes.every((n) => n.kind !== 'external'));
    for (const e of v.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
  }), { numRuns: 200 });
});

test('同じ矢印を続けてクリックすると、呼び出し行を順に巡回し、別の矢印では先頭に戻る', () => {
  let state = initialJump;
  const seq = [];
  for (let i = 0; i < 5; i++) {
    const r = nextEdgeLine(state, 'e1', [10, 20, 30]);
    state = r.state;
    seq.push(r.line);
  }
  assert.deepEqual(seq, [10, 20, 30, 10, 20]);
  assert.equal(nextEdgeLine(state, 'e2', [7, 8]).line, 7);
  assert.equal(nextEdgeLine(initialJump, 'e1', [10, 20]).line, 10);
});

test('呼び出し行が空・不正なときは、行を返さず、状態を初期化する', () => {
  for (const bad of [[], null, undefined, 'x', 3]) {
    const r = nextEdgeLine({ id: 'e1', index: 0 }, 'e1', bad);
    assert.equal(r.line, null);
    assert.deepEqual(r.state, initialJump);
  }
});
