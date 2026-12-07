import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS, MAX_SOURCE_LENGTH } from '../public/tools/call-graph-viewer/analyze.js';
import { program } from './flow-arbitraries.mjs';
import { buildFlow, MAX_FLOW_NODES, MAX_FLOW_DEPTH, MAX_FLOW_CALLS, MAX_FLOW_LABEL, MAX_FLOW_ARGS, MAX_FLOW_OPS, MAX_FLOW_SLOT_LABEL } from '../public/tools/call-graph-viewer/flow.js';

const parse = (src) => babelParse(src, PARSER_OPTIONS);

// 名前で選んだ関数の制御フローを作る
function flowOf(src, name, options) {
  const r = analyze(src, parse);
  const node = r.nodes.find((n) => n.name === name);
  assert.ok(node && node.range, `関数 ${name} が見つからない`);
  return { r, flow: buildFlow(src, parse, node.range, options) };
}
const labelOf = (flow) => new Map(flow.nodes.map((n) => [n.id, n.label]));
// 「元ラベル->先ラベル[種類:ラベル]」の一覧
const edgeList = (flow) => {
  const l = labelOf(flow);
  return flow.edges.map((e) => `${l.get(e.from)}->${l.get(e.to)}[${e.kind}${e.label ? ':' + e.label : ''}]`).sort();
};
const has = (flow, edge) => assert.ok(edgeList(flow).includes(edge), `${edge} が無い: ${edgeList(flow).join(' / ')}`);
const hasNot = (flow, edge) => assert.ok(!edgeList(flow).includes(edge), `${edge} がある`);

// どの結果でも成り立つ性質
function checkInvariants(flow) {
  const ids = flow.nodes.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(flow.nodes.length >= 2);
  assert.equal(flow.nodes[0].kind, 'start');
  const ends = flow.nodes.filter((n) => n.kind === 'end');
  assert.ok(ends.length <= 1, '終了ノードが複数ある');
  if (ends.length) assert.equal(flow.nodes[flow.nodes.length - 1].kind, 'end');
  const idSet = new Set(ids);
  for (const e of flow.edges) assert.ok(idSet.has(e.from) && idSet.has(e.to));
  const incoming = new Set(flow.edges.map((e) => e.to));
  const outgoing = new Set(flow.edges.map((e) => e.from));
  assert.ok(!incoming.has(flow.nodes[0].id), '開始に入る矢印がある');
  for (const n of ends) assert.ok(!outgoing.has(n.id), '終了から出る矢印がある');
  // 行き止まりにできるのは、終了と、return・throw・break・continue だけ（下の例外を除く）
  // throw だけが入る finally は、その先（到達しない文を含む）も行き止まりにできる
  const afterFinally = new Set();
  const queue = flow.nodes.filter((n) => n.kind === 'finally').map((n) => n.id);
  const queueHadFinally = queue.length > 0;
  while (queue.length) {
    const id = queue.pop();
    if (afterFinally.has(id)) continue;
    afterFinally.add(id);
    for (const e of flow.edges) if (e.from === id) queue.push(e.to);
  }
  for (const n of flow.nodes) if (n.kind !== 'end') assert.ok(outgoing.has(n.id) || n.kind === 'jump' || afterFinally.has(n.id) || (n.unreachable && queueHadFinally), `${n.label} から出る矢印が無い`);
  for (const e of flow.edges) assert.ok(!(flow.nodes.find((n) => n.id === e.from).kind === 'jump' && /^return\b/.test(flow.nodes.find((n) => n.id === e.from).label)), 'return から出る矢印がある');
  // 到達可能性を独立に計算して、unreachable の印と一致するか
  const adj = new Map();
  for (const e of flow.edges) (adj.get(e.from) || adj.set(e.from, []).get(e.from)).push(e.to);
  const seen = new Set([flow.nodes[0].id]);
  const stack = [flow.nodes[0].id];
  while (stack.length) for (const to of adj.get(stack.pop()) || []) if (!seen.has(to)) (seen.add(to), stack.push(to));
  for (const n of flow.nodes) assert.equal(n.unreachable, !seen.has(n.id), n.label);
}

test('直列の文は、開始から終了まで順に並ぶ', () => {
  const { flow } = flowOf('function f() { a(); b(); }', 'f');
  assert.deepEqual(edgeList(flow), ['a();->b();[next]', 'b();->終了[next]', '開始->a();[next]']);
  checkInvariants(flow);
});

test('if / else は、はい・いいえに分かれ、次の文で合流する', () => {
  const { flow } = flowOf('function f(x) { if (x) { a(); } else { b(); } c(); }', 'f');
  has(flow, 'if (x)->a();[true:はい]');
  has(flow, 'if (x)->b();[false:いいえ]');
  has(flow, 'a();->c();[next]');
  has(flow, 'b();->c();[next]');
  checkInvariants(flow);
});

test('else のない if は、いいえが次の文につながる。else if は連鎖する', () => {
  const { flow } = flowOf('function f(x) { if (x) a(); b(); }', 'f');
  has(flow, 'if (x)->b();[false:いいえ]');
  const c = flowOf('function f(x) { if (x === 1) a(); else if (x === 2) b(); else c(); }', 'f').flow;
  has(c, 'if (x === 1)->x === 2[false:いいえ]');
  has(c, 'if (x === 2)->c();[false:いいえ]');
  checkInvariants(c);
});

test('ループは、くり返す・終わるに分かれ、本体から先頭へ戻る。break と continue をつなぐ', () => {
  const { flow } = flowOf('function f(xs) { while (xs) { if (a()) continue; if (b()) break; c(); } d(); }', 'f');
  has(flow, 'while (xs)->a()[true:くり返す]');
  has(flow, 'while (xs)->d();[false:終わる]');
  has(flow, 'c();->while (xs)[loop]');
  has(flow, 'continue;->while (xs)[loop]');
  has(flow, 'break;->d();[next]');
  checkInvariants(flow);
});

test('for / for-of / for-in の見出しを、ラベルにする', () => {
  const src = 'function f(xs, o) { for (let i = 0; i < 3; i++) a(); for (const x of xs) b(); for (const k in o) c(); }';
  const { flow } = flowOf(src, 'f');
  const labels = flow.nodes.filter((n) => n.kind === 'loop').map((n) => n.label);
  assert.deepEqual(labels, ['for (let i = 0; i < 3; i++)', 'for (const x of xs)', 'for (const k in o)']);
  checkInvariants(flow);
});

test('do-while は、本体の先頭へ戻る。条件の呼び出しは、毎回、本体のあとに実行される', () => {
  const { flow } = flowOf('function f() { do { a(); b(); } while (c()); d(); }', 'f');
  has(flow, 'while (c())->a();[loop:くり返す]');
  has(flow, 'while (c())->d();[false:終わる]');
  has(flow, 'b();->c()[next]');
  has(flow, 'c()->while (c())[next]');
  checkInvariants(flow);
});

test('switch は、case へ分かれ、fallthrough と break と default を表す', () => {
  const { flow } = flowOf('function f(x) { switch (x) { case 1: a(); case 2: b(); break; default: c(); } d(); }', 'f');
  has(flow, 'switch (x)->case 1:[next]');
  has(flow, 'switch (x)->default:[next]');
  has(flow, 'a();->case 2:[fallthrough:つづく]');
  has(flow, 'break;->d();[next]');
  has(flow, 'c();->d();[next]');
  assert.ok(!edgeList(flow).some((e) => e.includes('該当なし')));
  const noDefault = flowOf('function f(x) { switch (x) { case 1: a(); } d(); }', 'f').flow;
  has(noDefault, 'switch (x)->d();[false:該当なし]');
  checkInvariants(flow);
  checkInvariants(noDefault);
});

test('try / catch / finally は、例外の矢印と、finally への合流を表す', () => {
  const { flow } = flowOf('function f() { try { a(); } catch (e) { b(); } finally { c(); } d(); }', 'f');
  has(flow, 'try->catch (e)[exception:例外]');
  has(flow, 'a();->finally[next]');
  has(flow, 'b();->finally[next]');
  has(flow, 'finally->c();[next]');
  has(flow, 'c();->d();[next]');
  checkInvariants(flow);
});

test('throw は、try の中なら catch へ例外の矢印でつなぐ。外なら終端になる', () => {
  const inTry = flowOf('function f() { try { throw new Error(); } catch (e) { a(); } }', 'f').flow;
  has(inTry, 'throw new Error();->catch (e)[exception:例外]');
  const outside = flowOf('function f() { throw new Error(); }', 'f').flow;
  assert.deepEqual(edgeList(outside), ['new Error()->throw new Error();[next]', '開始->new Error()[next]']);
  assert.ok(!outside.nodes.some((n) => n.kind === 'end'));
  checkInvariants(inTry);
  checkInvariants(outside);
});

test('ラベル付きの break / continue は、外側のループにつながる', () => {
  const { flow } = flowOf('function f() { outer: for (const a of A) { for (const b of B) { if (x) continue outer; if (y) break outer; } } z(); }', 'f');
  has(flow, 'continue outer;->for (const a of A)[loop]');
  has(flow, 'break outer;->z();[next]');
  checkInvariants(flow);
});

test('return の後ろの文は、到達できない印が付く。return は終端で、終了へはつながらない', () => {
  const { flow } = flowOf('function f() { a(); return 1; b(); }', 'f');
  assert.ok(!edgeList(flow).some((e) => e.startsWith('return 1;->')));
  has(flow, 'b();->終了[next]');
  assert.equal(flow.nodes.find((n) => n.label === 'b();').unreachable, true);
  assert.equal(flow.nodes.find((n) => n.label === 'a();').unreachable, false);
  checkInvariants(flow);
});

test('式だけのアロー関数は、式の中の呼び出しを取り出し、return のノードで受ける', () => {
  const { flow } = flowOf('const g = (x) => x + h(x);\nfunction h() {}', 'g');
  assert.deepEqual(flow.nodes.map((n) => n.kind), ['start', 'func', 'binop', 'jump']);
  assert.equal(flow.nodes[3].label, 'return x + h(x)');
  assert.equal(flow.nodes[3].inputs[0].text, '‹x + h(x)›');
  assert.equal(flow.nodes[2].inputs[1].text, '‹h›');
  assert.deepEqual(flow.nodes[1].calls.map((c) => c.text), ['h']);
  checkInvariants(flow);
});

test('メソッドとクラスプロパティの関数、(top-level) の制御フローも作る', () => {
  const src = 'class A {\n  m() { a(); }\n  f = () => { b(); };\n}\nconst x = 1;\nif (x) a();';
  const r = analyze(src, parse);
  for (const name of ['A.m', 'A.f', '(top-level)']) {
    const node = r.nodes.find((n) => n.name === name);
    assert.ok(node && node.range, name);
    const flow = buildFlow(src, parse, node.range, { program: node.kind === 'module' });
    checkInvariants(flow);
  }
  const top = buildFlow(src, parse, r.nodes.find((n) => n.name === '(top-level)').range, { program: true });
  assert.equal(top.title, '(top-level)');
  assert.ok(top.nodes.some((n) => n.label === 'const x = 1;'));
});

test('暗黙のコンストラクタと外部ノードは、範囲を持たない', () => {
  const r = analyze('class A {}\nnew A();\nconsole.log(1);', parse);
  for (const n of r.nodes.filter((x) => x.implicit || x.kind === 'external')) assert.equal(n.range, undefined, n.name);
});

test('呼び出しは、評価順に独立したノードになり、各ノードの呼び出しの位置は、analyze の結果と結べる', () => {
  const src = 'function f() {\n  console.log(g(1), h(2));\n}\nfunction g() {}\nfunction h() {}';
  const { r, flow } = flowOf(src, 'f');
  assert.deepEqual(flow.nodes.slice(1, 4).map((n) => [n.kind, n.title]), [['func', 'g'], ['func', 'h'], ['method', 'log']]);
  const byOffset = new Map(r.calls.map((c) => [c.callId, c.to]));
  const idOf = (name) => r.nodes.find((n) => n.name === name).id;
  const [g, h, log] = flow.nodes.slice(1, 4);
  assert.equal(byOffset.has(log.calls[0].callId), false);
  assert.deepEqual(byOffset.get(g.calls[0].callId), [idOf('g')]);
  assert.deepEqual(byOffset.get(h.calls[0].callId), [idOf('h')]);
  assert.equal(log.label, 'console.log(g(1), h(2));');
});

test('入れ子の関数は、1 つのノードに畳み、その範囲から制御フローに入れる', () => {
  const src = 'function f(xs) {\n  xs.forEach((y) => { if (y) a(y); });\n  function inner() { b(); }\n}';
  const { r, flow } = flowOf(src, 'f');
  const callback = flow.nodes.find((n) => n.kind === 'closure');
  assert.equal(callback.nested.length, 1);
  assert.equal(callback.nested[0].label, 'ƒ (2行目)');
  const inner = flow.nodes.find((n) => n.kind === 'nested');
  assert.equal(inner.label, 'function inner() { b(); }');
  assert.equal(inner.nested[0].label, 'ƒ inner');
  const cbFlow = buildFlow(src, parse, callback.nested[0].range);
  checkInvariants(cbFlow);
  assert.ok(cbFlow.nodes.some((n) => n.kind === 'branch'));
  // 入れ子の関数の中の呼び出しは、外側のノードに混ざらない
  assert.deepEqual(callback.calls.map((c) => c.text), []);
  assert.deepEqual(flow.nodes.find((n) => n.title === 'forEach').calls.map((c) => c.text), ['xs.forEach']);
  assert.equal(r.nodes.some((n) => n.name === 'inner'), true);
});

test('ラベルは長さに上限があり、改行や連続する空白は 1 つにまとめる', () => {
  const long = 'x'.repeat(MAX_FLOW_LABEL * 2);
  const { flow } = flowOf(`function f() {\n  a(\n    ${long}\n  );\n}`, 'f');
  const stmt = flow.nodes[1];
  assert.ok(stmt.label.length <= MAX_FLOW_LABEL + 1);
  assert.ok(!/[\n ]{2}/.test(stmt.label));
  assert.equal(stmt.line, 2);
  assert.equal(stmt.endLine, 4);
});

test('1 つの式から取り出す操作の数には上限がある。超えた呼び出しは、式の中に残り、件数で示す', () => {
  const calls = Array.from({ length: MAX_FLOW_OPS + 10 }, (_, i) => `c${i}()`).join(' + ');
  const { flow } = flowOf(`function f() { x = ${calls}; }`, 'f');
  const funcs = flow.nodes.filter((n) => n.kind === 'func').length;
  assert.equal(funcs + flow.nodes.filter((n) => n.kind === 'binop').length, MAX_FLOW_OPS);
  const assign = flow.nodes.find((n) => n.kind === 'assign');
  assert.equal(assign.calls.length, MAX_FLOW_CALLS);
  assert.equal(assign.callsMore, MAX_FLOW_OPS + 10 - funcs - MAX_FLOW_CALLS);
  checkInvariants(flow);
});

test('文が多すぎるときは、先頭の上限件数で打ち切り、警告する。開始と終了は残る', () => {
  const body = Array.from({ length: MAX_FLOW_NODES + 50 }, (_, i) => `a${i}();`).join(' ');
  const { flow } = flowOf(`function f() { ${body} }`, 'f');
  assert.equal(flow.nodes.length, MAX_FLOW_NODES + 1);
  assert.ok(flow.warnings.some((w) => w.type === 'flow-node-limit'));
  checkInvariants(flow);
  const small = flowOf('function f() { a(); b(); c(); }', 'f', { maxNodes: 2 }).flow;
  assert.ok(small.warnings.some((w) => w.type === 'flow-node-limit'));
  checkInvariants(small);
});

test('深くネストした文は、深さの上限で打ち切り、警告する', () => {
  const n = MAX_FLOW_DEPTH + 50;
  const { flow } = flowOf(`function f() { ${'if (x) {'.repeat(n)} a(); ${'}'.repeat(n)} }`, 'f');
  assert.ok(flow.warnings.some((w) => w.type === 'flow-depth-limit'));
  checkInvariants(flow);
});

test('maxNodes に不正な値を渡すと、既定の上限になる', () => {
  for (const bad of [0, -1, NaN, 1.5, '3', null, Infinity]) {
    assert.equal(flowOf('function f() { a(); }', 'f', { maxNodes: bad }).flow.nodes.length, 3);
  }
  for (const bad of [null, 0, 'x', true, []]) {
    assert.equal(flowOf('function f() { a(); }', 'f', bad).flow.nodes.length, 3);
  }
});

test('不正な入力でも、例外を投げず、警告を返す', () => {
  const ok = 'function f() { a(); }';
  const range = analyze(ok, parse).nodes[0].range;
  const warn = (flow, type) => { assert.deepEqual(flow.nodes, []); assert.equal(flow.warnings[0].type, type); };
  for (const bad of [null, undefined, 0, NaN, {}, [], true]) warn(buildFlow(bad, parse, range), 'invalid-input');
  for (const bad of [null, undefined, 'x', 1, {}]) warn(buildFlow(ok, bad, range), 'invalid-input');
  for (const bad of [null, undefined, 0, 'ab', [0], [1, 2, 3], [5, 2], [3, 3], [NaN, 4], [0, Infinity], [1.5, 9], ['0', '9'], [-1, 9], {}]) {
    warn(buildFlow(ok, parse, bad), 'invalid-input');
  }
  warn(buildFlow('x'.repeat(MAX_SOURCE_LENGTH + 1), parse, range), 'source-too-large');
  warn(buildFlow(ok, parse, [0, 5]), 'not-found');
  warn(buildFlow(ok, parse, [1, 999]), 'not-found');
  warn(buildFlow(ok, () => { throw new Error('boom'); }, range), 'parse-error');
  for (const junk of [null, undefined, 1, 'x', {}]) warn(buildFlow(ok, () => junk, range), 'parse-error');
});

test('ソースを編集して範囲がずれたときは、見つからない旨を警告する', () => {
  const { r } = flowOf('function f() { a(); }', 'f');
  const edited = '// 追記\nfunction f() { a(); }';
  const flow = buildFlow(edited, parse, r.nodes[0].range);
  assert.equal(flow.nodes.length, 0);
  assert.equal(flow.warnings[0].type, 'not-found');
});

test('走査中の想定外の例外は、警告にして、それまでの結果を返す', () => {
  const src = 'x();';
  const hostile = () => ({ program: { type: 'Program', start: 0, end: src.length, get body() { throw new Error('boom'); } } });
  const flow = buildFlow(src, hostile, [0, src.length], { program: true });
  assert.ok(flow.warnings.some((w) => w.type === 'flow-error' && w.message.includes('boom')));
});

test('U+2028 / U+2029 / 単独の \\r を含むソースでも、行番号は画面の行に揃う', () => {
  const src = '// a b\nfunction f() {\n  a();\r  b();\n}';
  const { flow } = flowOf(src, 'f');
  assert.deepEqual(flow.nodes.map((n) => n.line), [2, 3, 4, 5]);
});

test('構文エラーを含むソースでも、回復できた範囲で作り、警告を返す', () => {
  const { flow } = flowOf('function f() { a(); let x = 1; let x = 2; b(); }', 'f');
  assert.equal(flow.nodes.length, 6);
  assert.ok(flow.warnings.some((w) => w.type === 'parse-error'));
});

test('ランダムに入れ子にした構文でも、制御フローの性質が成り立つ', () => {
  fc.assert(fc.property(program, ({ src, count }) => {
    fc.pre(count + 2 <= MAX_FLOW_NODES);
    const { flow } = flowOf(src, 'f');
    assert.deepEqual(flow.warnings, [], src);
    const hasEnd = flow.nodes.some((n) => n.kind === 'end');
    assert.equal(flow.nodes.length, count + 1 + (hasEnd ? 1 : 0), src);
    checkInvariants(flow);
  }), { numRuns: 300 });
});

test('同じ入力なら、同じ制御フローになる', () => {
  fc.assert(fc.property(program, ({ src }) => {
    assert.deepEqual(flowOf(src, 'f').flow, flowOf(src, 'f').flow);
  }), { numRuns: 50 });
});

test('任意の文字列と範囲を渡しても、例外を投げず、形の整った結果を返す', () => {
  fc.assert(fc.property(fc.string({ maxLength: 200 }), fc.anything(), (s, range) => {
    const flow = buildFlow(s, parse, range);
    assert.ok(Array.isArray(flow.nodes) && Array.isArray(flow.edges) && Array.isArray(flow.warnings));
  }), { numRuns: 200 });
  fc.assert(fc.property(fc.string({ maxLength: 200 }), fc.integer({ min: 0, max: 50 }), fc.integer({ min: 1, max: 80 }), (s, a, len) => {
    const flow = buildFlow(s, parse, [a, a + len]);
    const ids = new Set(flow.nodes.map((n) => n.id));
    for (const e of flow.edges) assert.ok(ids.has(e.from) && ids.has(e.to));
  }), { numRuns: 200 });
});

test('関数がソース全体を占めていても、トップレベルと取り違えない', () => {
  const src = 'function f() { a(); }';
  const r = analyze(src, parse);
  const f = r.nodes.find((n) => n.name === 'f');
  assert.deepEqual(f.range, [0, src.length]);
  assert.equal(buildFlow(src, parse, f.range).title, 'function f()');
  assert.equal(buildFlow(src, parse, f.range, { program: true }).title, '(top-level)');
});

test('呼び出しの引数は、入力スロットになる。個数と長さに上限があり、残りは 1 つのスロットにまとめる', () => {
  const long = 'z'.repeat(100);
  const { flow } = flowOf(`function f(x, a, b, c, xs) { run(x, 1 + 2, '${long}', ...xs, a, b, c); new K(1); noargs(); }`, 'f');
  const [run, k, noargs] = ['run', 'K', 'noargs'].map((name) => flow.nodes.find((n) => n.title === name));
  assert.equal(run.inputs.length, MAX_FLOW_ARGS + 1);
  assert.deepEqual(run.inputs.slice(0, 2).map((i) => i.text), ['x', '‹1 + 2›']);
  assert.ok(run.inputs[2].text.length <= MAX_FLOW_SLOT_LABEL + 1);
  assert.equal(run.inputs[MAX_FLOW_ARGS].text, 'ほか 1 件');
  assert.deepEqual(run.inputs[MAX_FLOW_ARGS].reads.map((r) => r.name), ['c']);
  assert.deepEqual(k.inputs.map((i) => i.text), ['1']);
  assert.deepEqual(noargs.inputs, []);
});

// --- 1 操作 = 1 ノード ---
const kinds = (flow) => flow.nodes.map((n) => n.kind);
const valueWires = (flow) => flow.dataWires.filter((w) => w.kind === 'value').map((w) => `${flow.nodes.find((n) => n.id === w.from.node).label}->${flow.nodes.find((n) => n.id === w.to.node).label}`);

test('入れ子の呼び出しは、評価順（内側が先）の独立したノードになり、結果が次のノードの入力に配線される', () => {
  const { flow } = flowOf('function f(c) { console.log(format(String(c.total()))); }', 'f');
  assert.deepEqual(flow.nodes.slice(1, 5).map((n) => `${n.kind}:${n.title}`), ['method:total', 'func:String', 'func:format', 'method:log']);
  assert.deepEqual(flow.nodes.slice(1, 5).map((n) => n.inputs.map((i) => i.text).join(',')), ['c', '‹total›', '‹String›', 'console,‹format›']);
  assert.deepEqual(valueWires(flow), ['c.total()->String(c.total())', 'String(c.total())->format(String(c.total()))', 'format(String(c.total()))->console.log(format(String(c.total())));']);
  has(flow, 'c.total()->String(c.total())[next]');
  assert.equal(flow.nodes[4].label, 'console.log(format(String(c.total())));');
  checkInvariants(flow);
});

test('生成は「生成」ノード、変数の宣言は「変数宣言」ノードになり、生成の出力が宣言の初期値に配線される', () => {
  const { flow } = flowOf('function f(p) { const c = new Cart(p); }', 'f');
  assert.deepEqual(kinds(flow), ['start', 'new', 'declare', 'end']);
  const [, made, decl] = flow.nodes;
  assert.equal(made.title, 'Cart');
  assert.deepEqual(made.outputs.map((o) => [o.id, o.type]), [['r', 'Cart']]);
  assert.deepEqual(decl.inputs.map((i) => [i.role, i.text, i.values]), [['初期値', '‹new Cart›', [made.id]]]);
  assert.deepEqual(decl.outputs.map((o) => [o.name, o.type]), [['c', 'Cart']]);
  assert.equal(decl.op, 'const');
  assert.equal(decl.label, 'const c = new Cart(p);');
  assert.deepEqual(valueWires(flow), ['new Cart(p)->const c = new Cart(p);']);
});

test('「文」のノードは作らない。式の文は、呼び出し・代入・更新・プロパティ代入・式のどれかになる', () => {
  const src = 'function f(o, xs, i) { run(); o.m(); x = 1; x += g(); o.p = 2; o[k] = 3; i++; ++i; [a, b] = h(); delete o.x; o.n++; a && b(); }';
  const { flow } = flowOf(src, 'f');
  assert.ok(!kinds(flow).includes('stmt'));
  assert.deepEqual(kinds(flow), ['start', 'func', 'method', 'assign', 'func', 'assign', 'setprop', 'setprop', 'update', 'update', 'func', 'assign', 'expr', 'update', 'expr', 'end']);
  const byLabel = (l) => flow.nodes.find((n) => n.label === l);
  assert.equal(byLabel('x += g();').op, '+=');
  assert.equal(byLabel('o.p = 2;').title, 'p');
  assert.deepEqual(byLabel('o[k] = 3;').inputs.map((i) => i.role), ['対象', 'キー', '値']);
  assert.equal(byLabel('i++;').op, '++');
  assert.deepEqual(byLabel('[a, b] = h();').outputs.map((o) => o.binding && o.name), []);
});

test('代入は、対象（変数）と値の入力を持ち、新しい定義を出力する。値の呼び出しは、先に実行される', () => {
  const { flow } = flowOf('function f(x) { x += g(x); }', 'f');
  assert.deepEqual(kinds(flow), ['start', 'func', 'assign', 'end']);
  const assign = flow.nodes[2];
  assert.deepEqual(assign.inputs.map((i) => `${i.role}:${i.text}`), ['対象:x', '値:‹g›']);
  assert.deepEqual(assign.inputs[0].variable, { name: 'x', binding: assign.inputs[0].variable.binding, range: [16, 17], write: true });
  assert.deepEqual(assign.inputs[0].reads.map((r) => r.name), ['x']);
  assert.deepEqual(assign.outputs.map((o) => o.name), ['x']);
  assert.deepEqual(valueWires(flow), ['g(x)->x += g(x);']);
});

test('実行されないことがある呼び出し（&& || ?? ?: ?.）は、取り出さず、式の中に残す', () => {
  for (const expr of ['a && f()', 'a || f()', 'a ?? f()', 'c ? f() : g()', 'o?.f()', 'a?.b.c(d())', '(a, b) && f()']) {
    const { flow } = flowOf(`function f(a, c, o) { const v = ${expr}; }`, 'f');
    assert.deepEqual(kinds(flow), ['start', 'declare', 'end'], expr);
    assert.ok(flow.nodes[1].calls.length >= 1, expr);
  }
  // 条件付きの左側と、常に実行される部分は、取り出す
  const { flow } = flowOf('function f(a) { const v = g() && h(); const w = c(a ? 1 : 2) + k(); }', 'f');
  assert.deepEqual(kinds(flow), ['start', 'func', 'declare', 'func', 'func', 'binop', 'declare', 'end']);
  assert.deepEqual(flow.nodes.filter((n) => n.kind === 'func').map((n) => n.title), ['g', 'c', 'k']);
  assert.equal(flow.nodes[2].inputs[0].text, '‹g› && h()');
});

test('入れ子の関数の中の呼び出しは、取り出さない（その関数の中で扱う）', () => {
  const { flow } = flowOf('function f(xs) { xs.forEach((y) => { use(y); }); }', 'f');
  assert.deepEqual(flow.nodes.slice(1, 3).map((n) => n.kind), ['closure', 'method']);
  assert.ok(!flow.nodes.some((n) => n.title === 'use'));
  assert.equal(flow.nodes[1].nested.length, 1);
  assert.equal(flow.nodes[2].nested.length, 0);
});

test('await は、呼び出しのノードに付ける。await する式が呼び出しでなければ、式のノード', () => {
  const { flow } = flowOf('async function f(p) { await g(); const x = await h(p); await p; }', 'f');
  assert.deepEqual(kinds(flow), ['start', 'func', 'func', 'declare', 'expr', 'end']);
  assert.equal(flow.nodes[1].awaited, true);
  assert.equal(flow.nodes[2].awaited, true);
  assert.equal(flow.nodes[3].inputs[0].text, '‹h›');
  assert.equal(flow.nodes[4].awaited, undefined);
});

test('ループの条件の呼び出しは、毎回実行されるよう、ループの先頭の前に置き、戻りの矢印の行き先にする', () => {
  const { flow } = flowOf('function f() { while (more()) { work(); } }', 'f');
  assert.deepEqual(flow.nodes.slice(1, 4).map((n) => n.label), ['more()', 'while (more())', 'work();']);
  has(flow, '開始->more()[next]');
  has(flow, 'more()->while (more())[next]');
  has(flow, 'work();->more()[loop]');
  hasNot(flow, 'work();->while (more())[loop]');
  checkInvariants(flow);
});

test('for 文は、初期化は 1 回、条件は毎回、更新は本体のあとのノードになる', () => {
  const { flow } = flowOf('function f() { for (let i = 0; ok(i); step(i)) { body(); } }', 'f');
  assert.deepEqual(flow.nodes.slice(1, 6).map((n) => n.label), ['let i = 0', 'ok(i)', 'for (let i = 0; ok(i); step(i))', 'body();', 'step(i)']);
  has(flow, 'let i = 0->ok(i)[next]');
  has(flow, 'step(i)->ok(i)[loop]');
  has(flow, 'for (let i = 0; ok(i); step(i))->終了[false:終わる]');
  assert.deepEqual(flow.nodes[3].inputs.map((i) => i.text), ['‹ok›']);
  checkInvariants(flow);
});

test('continue は、for 文の更新のノードに進む', () => {
  const { flow } = flowOf('function f(n) { for (let i = 0; i < n; i++) { if (i) continue; use(i); } }', 'f');
  has(flow, 'continue;->i++[next]');
  has(flow, 'i++->i < n[loop]');
  checkInvariants(flow);
});

test('if・switch・return・throw の式の中の呼び出しも、先に実行するノードに取り出す', () => {
  const { flow } = flowOf('function f(x) { switch (g(x)) { case h(): return k(); default: throw m(); } }', 'f');
  assert.deepEqual(flow.nodes.slice(1, 10).map((n) => n.label), ['g(x)', 'switch (g(x))', 'h()', 'case h():', 'k()', 'return k();', 'default:', 'm()', 'throw m();']);
  has(flow, 'g(x)->switch (g(x))[next]');
  has(flow, 'switch (g(x))->h()[next]');
  has(flow, 'h()->case h():[next]');
  has(flow, 'k()->return k();[next]');
  checkInvariants(flow);
});

test('クラス・import・関数宣言は、専用の種類のノードになる', () => {
  const src = "import a from 'x';\nclass K extends a {}\nfunction g() {}\nuse(a);";
  const r = analyze(src, parse);
  const top = r.nodes.find((n) => n.name === '(top-level)');
  const flow = buildFlow(src, parse, top.range, { program: true });
  assert.deepEqual(kinds(flow), ['start', 'import', 'class', 'nested', 'func', 'end']);
  assert.deepEqual(flow.nodes.slice(1, 4).map((n) => n.title), ["'x'", 'K', 'g']);
  checkInvariants(flow);
});

test('ノードは、その位置でスコープに入っている変数の一覧（プルダウンの候補）を持つ', () => {
  const { flow } = flowOf('function f(a) { let x = 1; { let x = 2; let y = 3; use(x); } use(x); }', 'f');
  const names = (n) => flow.scopes[n.scope].map((id) => flow.bindings[id].name);
  const uses = flow.nodes.filter((n) => n.title === 'use');
  assert.deepEqual(names(uses[0]), ['x', 'y', 'a']);
  assert.deepEqual(names(uses[1]), ['a', 'x']);
  // 内側の x は、外側の x を隠す（候補は 1 つ）
  assert.equal(flow.bindings[flow.scopes[uses[0].scope][0]].kind, 'let');
  assert.ok(Object.values(flow.bindings).every((b) => ['param', 'var', 'let', 'const', 'catch'].includes(b.kind)));
});

test('ランダムな構文でも、スコープの一覧は、全てのノードが参照し、束縛の表に存在する', () => {
  fc.assert(fc.property(program, ({ src }) => {
    const { flow } = flowOf(src, 'f');
    for (const n of flow.nodes) {
      assert.ok(flow.scopes[n.scope], src);
      for (const id of flow.scopes[n.scope]) assert.ok(flow.bindings[id], src);
    }
  }), { numRuns: 100 });
});

test('取り出した操作のノードは、必ず結果を、どこかの入力スロットに配線される（式の中の呼び出しの場合）', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom('a', 'b', 'c'), { minLength: 1, maxLength: 5 }), (names) => {
    // 入れ子の呼び出し a(b(c(...)))
    const expr = names.reduceRight((inner, n) => `${n}(${inner})`, 'x');
    const { flow } = flowOf(`function f(x) { y = ${expr}; }`, 'f');
    const ops = flow.nodes.filter((n) => n.kind === 'func');
    assert.equal(ops.length, names.length);
    const wired = new Set(flow.dataWires.filter((w) => w.kind === 'value').map((w) => w.from.node));
    assert.equal(wired.size, names.length);
    assert.deepEqual(ops.map((n) => n.title), [...names].reverse());
    checkInvariants(flow);
  }), { numRuns: 60 });
});

// --- 演算ノード ---
test('算術・比較・単項演算は、評価順に独立したノードになり、論理演算・三項・実行されない側は式のまま', () => {
  const ops = (src) => flowOf(`function f(a, b, c, o) { ${src} }`, 'f').flow;
  const arith = ops('const v = a + b * c;');
  assert.deepEqual(arith.nodes.slice(1, -2).map((n) => n.label), ['b * c', 'a + b * c']);
  assert.equal(arith.nodes[1].kind, 'binop');
  assert.deepEqual(arith.nodes[2].inputs.map((i) => `${i.role}:${i.text}`), ['左辺:a', '右辺:‹b * c›']);
  assert.equal(arith.nodes[2].inputs[0].variable.name, 'a');
  assert.deepEqual(valueWires(arith), ['b * c->a + b * c', 'a + b * c->const v = a + b * c;']);

  const unary = ops('const v = !a; const w = -b; const t = typeof c;');
  assert.deepEqual(unary.nodes.filter((n) => n.kind === 'unop').map((n) => n.title), ['!', '-', 'typeof']);
  assert.deepEqual(unary.nodes.find((n) => n.title === 'typeof').outputs.map((o) => o.type), ['string']);
  assert.deepEqual(ops('const v = a < b;').nodes[1].outputs.map((o) => o.type), ['boolean']);

  // 論理演算の左側は常に実行されるので取り出す。右側と、三項の分岐先は、実行されないことがあるので式のまま
  assert.deepEqual(kinds(ops('const v = a + 1 && b + 2;')), ['start', 'binop', 'declare', 'end']);
  assert.equal(ops('const v = a + 1 && b + 2;').nodes[2].inputs[0].text, '‹a + 1› && b + 2');
  assert.deepEqual(kinds(ops('const v = c ? a + 1 : b + 2;')), ['start', 'declare', 'end']);
  // 左辺の ?. は式のままだが、外側の + は常に実行される
  assert.deepEqual(kinds(ops('const v = o?.x + 1;')), ['start', 'binop', 'declare', 'end']);
  assert.deepEqual(kinds(ops('const v = o?.f(a + 1);')), ['start', 'declare', 'end']);
  // delete は値の演算ではない
  assert.deepEqual(kinds(ops('delete o.x;')), ['start', 'expr', 'end']);
  // 呼び出しと組み合わさったときは、内側が先
  const mixed = ops('const v = a + g(b) * 2;');
  assert.deepEqual(mixed.nodes.slice(1, -2).map((n) => n.kind), ['func', 'binop', 'binop']);
  checkInvariants(mixed);
});

// 演算子と呼び出しからなる、ランダムな式
const operandTree = fc.letrec((tie) => ({
  expr: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constantFrom('a', 'b', 'c', '1', '"s"', 'g()'),
    fc.tuple(tie('expr'), fc.constantFrom('+', '-', '*', '/', '%', '<', '<=', '===', '!=', '**'), tie('expr')).map(([l, op, r]) => `(${l} ${op} ${r})`),
    fc.tuple(fc.constantFrom('!', '-', 'typeof '), tie('expr')).map(([op, e]) => `(${op}${e})`),
  ),
})).expr;

test('演算を含むランダムな式でも、演算子の数だけノードができ、結果は必ず後ろのノードへ配線される', () => {
  fc.assert(fc.property(operandTree, (expr) => {
    const { flow } = flowOf(`function f(a, b, c) { const v = ${expr}; }`, 'f');
    checkInvariants(flow);
    const opCount = (expr.match(/\*\*|===|!=|<=|[+\-*/%<!]|typeof/g) || []).length;
    const made = flow.nodes.filter((n) => n.kind === 'binop' || n.kind === 'unop').length;
    // 負の数のリテラルは無く、'-' は必ず演算子
    assert.equal(made, Math.min(opCount, MAX_FLOW_OPS - flow.nodes.filter((n) => n.kind === 'func').length));
    const index = new Map(flow.nodes.map((n, i) => [n.id, i]));
    for (const w of flow.dataWires.filter((x) => x.kind === 'value')) assert.ok(index.get(w.from.node) < index.get(w.to.node));
    for (const n of flow.nodes.filter((x) => x.kind === 'binop')) assert.equal(n.inputs.length, 2);
  }), { numRuns: 200 });
});

test('演算ノードも、外部入力として不正なソースや範囲でも例外を投げない', () => {
  for (const bad of ['function f() { 1 + ; }', 'function f() { a + }', 'function f() { !! }']) {
    assert.doesNotThrow(() => buildFlow(bad, parse, [0, bad.length]));
  }
});

// --- 配列・オブジェクト ---
test('配列・オブジェクトのリテラルは、要素・プロパティを入力にするノードになり、for-of の反復対象にもつながる', () => {
  const lit = (src) => flowOf(`function f(a, b, o) { ${src} }`, 'f').flow;
  const arr = lit('const xs = [a, 1, g()];');
  assert.deepEqual(kinds(arr), ['start', 'func', 'array', 'declare', 'end']);
  const arrNode = arr.nodes[2];
  assert.deepEqual(arrNode.inputs.map((i) => `${i.role}:${i.text}`), ['要素:a', '要素:1', '要素:‹g›']);
  assert.deepEqual(arrNode.outputs.map((o) => o.type), ['Array']);
  assert.equal(arr.nodes[3].outputs[0].type, 'Array');

  const forOf = lit('for (const x of [a, b]) { use(x); }');
  assert.deepEqual(kinds(forOf), ['start', 'array', 'loop', 'func', 'end']);
  const loop = forOf.nodes.find((n) => n.kind === 'loop');
  assert.equal(loop.inputs[0].role, '反復対象');
  assert.equal(loop.inputs[0].text, '‹[…]›');
  assert.deepEqual(valueWires(forOf), ['[a, b]->for (const x of [a, b])']);

  const obj = lit('const p = { a, k: b + 1, ...o, m() { return 1; }, ["z" + a]: 2 };');
  const objNode = obj.nodes.find((n) => n.kind === 'object');
  assert.deepEqual(objNode.inputs.map((i) => `${i.role}:${i.text}`), ['a:a', 'k:‹b + 1›', '…:...o', 'm:ƒ', '["z" + a]:2']);
  assert.equal(objNode.nested.length, 1);
  assert.equal(objNode.outputs[0].type, 'object');
});

test('配列・オブジェクトの要素の数と、実行されないことがある場所での扱い', () => {
  const many = Array.from({ length: MAX_FLOW_ARGS + 4 }, (_, i) => i).join(', ');
  const { flow } = flowOf(`function f() { const xs = [${many}]; const o = {${Array.from({ length: MAX_FLOW_ARGS + 2 }, (_, i) => `k${i}: ${i}`).join(', ')}}; }`, 'f');
  const [a, o] = [flow.nodes.find((n) => n.kind === 'array'), flow.nodes.find((n) => n.kind === 'object')];
  assert.equal(a.inputs.length, MAX_FLOW_ARGS + 1);
  assert.equal(a.inputs[MAX_FLOW_ARGS].text, 'ほか 4 件');
  assert.equal(o.inputs[MAX_FLOW_ARGS].text, 'ほか 2 件');
  const cond = flowOf('function f(c) { const v = c && [1, 2]; const w = c ? {} : [3]; }', 'f').flow;
  assert.deepEqual(kinds(cond), ['start', 'declare', 'declare', 'end']);
  assert.deepEqual(kinds(flowOf('function f() { const e = []; const o = {}; }', 'f').flow), ['start', 'array', 'declare', 'object', 'declare', 'end']);
  checkInvariants(flow);
});

// リテラルの入れ子。作ったノードの数を、生成した構造から数えて照合する
const literalTree = fc.letrec((tie) => ({
  lit: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constantFrom('a', '1', '"s"').map((src) => ({ src, arrays: 0, objects: 0 })),
    fc.array(tie('lit'), { maxLength: 4 }).map((items) => ({ src: `[${items.map((i) => i.src).join(', ')}]`, arrays: 1 + items.reduce((s, i) => s + i.arrays, 0), objects: items.reduce((s, i) => s + i.objects, 0) })),
    fc.array(tie('lit'), { maxLength: 4 }).map((items) => ({ src: `{${items.map((i, k) => `k${k}: ${i.src}`).join(', ')}}`, arrays: items.reduce((s, i) => s + i.arrays, 0), objects: 1 + items.reduce((s, i) => s + i.objects, 0) })),
  ),
})).lit;

test('入れ子の配列・オブジェクトでも、リテラルの数だけノードができ、内側が先に並ぶ', () => {
  fc.assert(fc.property(literalTree, ({ src, arrays, objects }) => {
    const { flow } = flowOf(`function f(a) { const v = ${src}; }`, 'f');
    checkInvariants(flow);
    assert.equal(flow.nodes.filter((n) => n.kind === 'array').length, arrays);
    assert.equal(flow.nodes.filter((n) => n.kind === 'object').length, objects);
    const index = new Map(flow.nodes.map((n, i) => [n.id, i]));
    for (const w of flow.dataWires.filter((x) => x.kind === 'value')) assert.ok(index.get(w.from.node) < index.get(w.to.node));
  }), { numRuns: 150 });
});

// --- this.フィールドの読み出し ---
const CART = 'class Cart {\n  constructor() { this.items = []; this.rate = 0.1; }\n  add(p) { this.items.push(p); this.log(p); }\n  total() { return sum(this.items) * tax(this.rate); }\n  reset() { this.items = []; use(this.items); this.rate += 1; }\n  log(m) {}\n}';

test('this.名前 の読み出しは、フィールドのノードになり、ほかのノードの入力につながる。候補は、クラスのフィールド', () => {
  const add = flowOf(CART, 'Cart.add').flow;
  assert.deepEqual(kinds(add), ['start', 'prop', 'method', 'method', 'end']);
  const prop = add.nodes[1];
  assert.equal(prop.title, 'items');
  assert.deepEqual(prop.inputs.map((i) => [i.role, i.text, i.variable.name]), [['フィールド', 'items', 'items']]);
  assert.deepEqual(prop.inputs[0].options.map((o) => o.name), ['items', 'rate']);
  assert.deepEqual(prop.outputs.map((o) => [o.name, o.special]), [['items', 'result']]);
  assert.equal(add.nodes[2].inputs[0].text, '‹items›');
  assert.deepEqual(valueWires(add), ['this.items->this.items.push(p);']);
  // this.log(p) の this は、読み出しではない
  assert.equal(add.nodes[3].inputs[0].text, 'this');

  const total = flowOf(CART, 'Cart.total').flow;
  assert.deepEqual(total.nodes.slice(1, -1).map((n) => n.kind + ':' + n.title), ['prop:items', 'func:sum', 'prop:rate', 'func:tax', 'binop:*']);
  checkInvariants(total);
});

test('this.名前 への代入・更新は、読み出しのノードにしない。プルダウンの候補は、同じ関数の中の代入ノードを指す', () => {
  const ctor = flowOf(CART, 'Cart.constructor').flow;
  assert.deepEqual(kinds(ctor), ['start', 'array', 'setprop', 'setprop', 'end']);
  assert.deepEqual(ctor.nodes.filter((n) => n.kind === 'setprop').map((n) => n.field), ['items', 'rate']);
  const reset = flowOf(CART, 'Cart.reset').flow;
  assert.deepEqual(kinds(reset), ['start', 'array', 'setprop', 'prop', 'func', 'setprop', 'end']);
  const prop = reset.nodes.find((n) => n.kind === 'prop');
  const setItems = reset.nodes.find((n) => n.kind === 'setprop' && n.field === 'items');
  assert.deepEqual(prop.inputs[0].options.map((o) => [o.name, o.node]), [['items', setItems.id], ['rate', reset.nodes.find((n) => n.field === 'rate').id]]);
  assert.deepEqual(kinds(flowOf('class A { m() { this.n++; this.n--; delete this.n; } }', 'A.m').flow), ['start', 'update', 'update', 'expr', 'end']);
});

test('this.名前 は、実行されないことがある場所と、クラスの外でも、扱いが決まっている', () => {
  assert.deepEqual(kinds(flowOf('class A { m(a) { return a && this.x; } }', 'A.m').flow), ['start', 'jump']);
  const outside = flowOf('function f() { return this.x; }', 'f').flow;
  assert.deepEqual(kinds(outside), ['start', 'prop', 'jump']);
  assert.deepEqual(outside.nodes[1].inputs[0].options.map((o) => o.name), ['x']);
  assert.deepEqual(kinds(flowOf('class A { m() { return this.a.b + this[k]; } }', 'A.m').flow), ['start', 'prop', 'binop', 'jump']);
});

test('this.F の読み出しだけがフィールドのノードになる（ランダムな文の並び）', () => {
  const stmt = fc.tuple(fc.constantFrom('read', 'write', 'inc', 'addAssign', 'call'), fc.constantFrom('a', 'b', 'c'));
  fc.assert(fc.property(fc.array(stmt, { maxLength: 12 }), (list) => {
    const body = list.map(([k, f]) => ({ read: `use(this.${f});`, write: `this.${f} = 1;`, inc: `this.${f}++;`, addAssign: `this.${f} += 2;`, call: `this.${f}();` })[k]).join(' ');
    const { flow } = flowOf(`class A { m() { ${body} } }`, 'A.m');
    checkInvariants(flow);
    assert.equal(flow.nodes.filter((n) => n.kind === 'prop').length, list.filter(([k]) => k === 'read').length);
    assert.equal(flow.nodes.filter((n) => n.kind === 'setprop' || n.kind === 'update').length, list.filter(([k]) => k === 'write' || k === 'inc' || k === 'addAssign').length);
  }), { numRuns: 150 });
});

// --- 関数値（クロージャ） ---
test('関数式・アロー関数は、関数値のノードになり、捕獲する外側の変数を入力にして、受け取る側へ配線される', () => {
  const { flow } = flowOf('function f(xs, k, m) { const ys = xs.map((x) => x * k + m); }', 'f');
  assert.deepEqual(kinds(flow), ['start', 'closure', 'method', 'declare', 'end']);
  const [fn, map] = [flow.nodes[1], flow.nodes[2]];
  assert.deepEqual(fn.inputs.map((i) => `${i.role}:${i.text}`), ['捕獲:k, m']);
  assert.deepEqual(fn.inputs[0].reads.map((r) => r.name), ['k', 'm']);
  assert.deepEqual(fn.outputs.map((o) => [o.name, o.special]), [['関数', 'result']]);
  assert.equal(fn.nested.length, 1);
  assert.deepEqual(map.inputs.map((i) => `${i.role}:${i.text}`), ['対象:xs', '引数:‹ƒ›']);
  assert.deepEqual(map.inputs.map((i) => i.reads.map((r) => r.name)), [['xs'], []]);
  assert.deepEqual(valueWires(flow).slice(0, 1), [`${fn.label}->${map.label}`]);
  // 捕獲する変数がなければ、入力は無い
  assert.deepEqual(flowOf('function f(xs) { xs.map((x) => x + 1); }', 'f').flow.nodes[1].inputs, []);
});

test('関数値は、実行されないことがある場所と、オブジェクトの中・宣言の初期値でも、扱いが決まっている', () => {
  assert.deepEqual(kinds(flowOf('function f(c) { const g = c && (() => 1); }', 'f').flow), ['start', 'declare', 'end']);
  assert.deepEqual(kinds(flowOf('function f() { const g = function named() { return 1; }; }', 'f').flow), ['start', 'closure', 'declare', 'end']);
  assert.equal(flowOf('function f() { const g = function named() { return 1; }; }', 'f').flow.nodes[1].title, 'named');
  assert.deepEqual(kinds(flowOf('function f(k) { const o = { run: () => k, id: 1 }; }', 'f').flow), ['start', 'closure', 'object', 'declare', 'end']);
  assert.deepEqual(kinds(flowOf('function f() { (function () { a(); })(); }', 'f').flow), ['start', 'closure', 'expr', 'end']);
  // 関数宣言と、クラス・オブジェクトのメソッドは、関数値のノードにしない
  assert.deepEqual(kinds(flowOf('function f() { function g() {} const o = { m() {} }; }', 'f').flow), ['start', 'nested', 'object', 'declare', 'end']);
});

test('関数値のノードは、外側の関数ごとに、一番外側のものだけができる（ランダムな文の並び）', () => {
  const stmt = fc.constantFrom('cb', 'fe', 'plain');
  fc.assert(fc.property(fc.array(stmt, { maxLength: 10 }), (list) => {
    const body = list.map((k) => ({ cb: 'use(() => { inner(() => 1); });', fe: 'const g = function () { return k; };', plain: 'use(1);' })[k]).join(' ');
    const { flow } = flowOf(`function f(k) { ${body} }`, 'f');
    checkInvariants(flow);
    const closures = flow.nodes.filter((n) => n.kind === 'closure');
    assert.equal(closures.length, list.filter((k) => k !== 'plain').length);
    for (const c of closures) assert.equal(c.nested.length, 1);
    assert.ok(!flow.nodes.some((n) => n.title === 'inner'));
  }), { numRuns: 100 });
});

test('準備のノード（演算・配列・オブジェクト・フィールド・関数値・変数宣言）にだけ、pure が付く。実行の辺は、解析のために残る', () => {
  const { flow } = flowOf('class A { m(k) { const a = [k]; this.n = a.length + 1; use(this.n, () => k); } }', 'A.m');
  const pureKinds = new Set(flow.nodes.filter((n) => n.pure).map((n) => n.kind));
  assert.deepEqual([...pureKinds].sort(), ['array', 'binop', 'closure', 'declare', 'prop']);
  for (const n of flow.nodes.filter((x) => !x.pure)) assert.ok(['start', 'end', 'setprop', 'func', 'method', 'new', 'branch', 'loop', 'jump'].includes(n.kind), n.kind);
  // 準備のノードにも、実行の辺がつながっている（変数の定義が届く範囲を求めるため）
  const ids = new Set(flow.edges.flatMap((e) => [e.from, e.to]));
  for (const n of flow.nodes.filter((x) => x.pure)) assert.ok(ids.has(n.id), n.label);
});

test('if の条件の中の呼び出しは、実行線から外れ、if の入力に値でつながる。元の辺は残る', () => {
  const { flow } = flowOf('function f(c) { g(); if (c.total() > 0) { h(); } }\nfunction g() {} function h() {}', 'f');
  const byTitle = (t) => flow.nodes.find((n) => n.title === t || n.label === t);
  const total = flow.nodes.find((n) => n.kind === 'method');
  const branch = flow.nodes.find((n) => n.kind === 'branch');
  assert.equal(total.pure, true);
  assert.ok(flow.edges.some((e) => e.to === total.id));
  assert.ok(flow.edges.some((e) => e.from === total.id));
  assert.ok(branch && !branch.pure && byTitle);
  // while の条件は、くり返しのたびに実行されるため、実行線に残る
  const w = flowOf('function f(c) { while (c.next()) { h(); } }\nfunction h() {}', 'f').flow;
  assert.ok(w.nodes.filter((n) => n.kind === 'method').every((n) => !n.pure));
});

// --- return・throw は終端 ---
test('すべての経路が return・throw で終わる関数には、終了ノードが無い', () => {
  for (const body of ['return 1;', 'if (x) { return 1; } else { throw e; }', 'switch (x) { case 1: return 1; default: return 2; }', 'try { return a(); } catch (e) { throw e; }']) {
    const { flow } = flowOf(`function f(x) { ${body} }`, 'f');
    assert.ok(!flow.nodes.some((n) => n.kind === 'end'), body);
    checkInvariants(flow);
  }
});

test('末尾まで到達する経路があるときだけ、終了ノードを置く。早期 return はそこへつながらない', () => {
  const { flow } = flowOf('function f(x) { if (x) { return 1; } a(); }', 'f');
  assert.equal(flow.nodes.filter((n) => n.kind === 'end').length, 1);
  has(flow, 'a();->終了[next]');
  assert.ok(!edgeList(flow).some((e) => e.startsWith('return 1;->')));
  checkInvariants(flow);
  const noReturn = flowOf('function g() { a(); }', 'g').flow;
  assert.equal(noReturn.nodes.filter((n) => n.kind === 'end').length, 1);
});

test('try の中の throw は、これまでどおり catch へつながり、finally を通る return も終端になる', () => {
  const { flow } = flowOf('function f() { try { throw e; } catch (x) { return 1; } finally { a(); } }', 'f');
  has(flow, 'throw e;->catch (x)[exception:例外]');
  checkInvariants(flow);
});

test('return の題は、戻り値の型の注釈があればそれを含む', () => {
  const typed = flowOf('function f(): number { return 1; }', 'f').flow.nodes.find((n) => n.kind === 'jump');
  assert.equal(typed.title, 'return: number');
  const plain = flowOf('function f() { return 1; }', 'f').flow.nodes.find((n) => n.kind === 'jump');
  assert.equal(plain.title, 'return');
});

test('末尾に return を並べたランダムな関数でも、終了ノードの有無と行き止まりの性質が成り立つ', () => {
  const stmt = fc.constantFrom('a();', 'return 1;', 'throw e;', 'if (x) { return 2; }', 'if (x) { a(); } else { return 3; }', 'while (x) { break; }');
  fc.assert(fc.property(fc.array(stmt, { maxLength: 8 }), (list) => {
    const { flow } = flowOf(`function f(x) { ${list.join(' ')} }`, 'f');
    checkInvariants(flow);
    const endEdges = flow.edges.filter((e) => flow.nodes.find((n) => n.id === e.to).kind === 'end');
    const hasEnd = flow.nodes.some((n) => n.kind === 'end');
    assert.equal(hasEnd, endEdges.length > 0);
  }), { numRuns: 150 });
});

// --- レビュー指摘の修正 ---
test('チェーン呼び出しは、外側と内側で別の callId になり、それぞれの接続先に結べる', () => {
  const src = 'class B { a() { return this; } b() {} run() { this.a().b(); } }';
  const { r, flow } = flowOf(src, 'B.run');
  const targets = new Map(r.calls.map((c) => [c.callId, c.to]));
  const [a, b] = flow.nodes.filter((n) => n.kind === 'method');
  assert.notEqual(a.calls[0].callId, b.calls[0].callId);
  assert.deepEqual(targets.get(a.calls[0].callId), [r.nodes.find((n) => n.name === 'B.a').id]);
  // .b() は、受け手の型が分からないので、接続先を持たない（B.a の接続先を引き継がない）
  assert.equal(targets.has(b.calls[0].callId), false);
  assert.equal(new Set(r.calls.map((c) => c.callId)).size, r.calls.length);
});

test('任意の長さのチェーン呼び出しでも、呼び出しの callId は重ならない', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 12 }), fc.boolean(), (n, nested) => {
    const chain = 'x' + '.m()'.repeat(n);
    const src = `function f(x) { ${nested ? `g(${chain}, ${chain})` : chain}; }\nfunction g() {}`;
    const { flow } = flowOf(src, 'f');
    const keys = flow.nodes.flatMap((nd) => (nd.calls || []).map((c) => c.callId));
    assert.ok(keys.every((k) => Number.isInteger(k) && k >= 0));
    assert.equal(new Set(keys).size, keys.length);
  }), { numRuns: 60 });
});

test('catch のない try-finally は、throw だけが入るとき、finally の後ろへ進まず、外側の try に例外を渡す', () => {
  const only = flowOf('function f() { try { throw e; } finally { a(); } b(); }', 'f').flow;
  has(only, 'throw e;->finally[exception:例外]');
  assert.equal(only.nodes.find((n) => n.label === 'b();').unreachable, true);
  checkInvariants(only);
  const nested = flowOf('function f() { try { try { throw e; } finally { a(); } } catch (x) { c(); } }', 'f').flow;
  has(nested, 'a();->catch (x)[exception:例外]');
  checkInvariants(nested);
  // 正常に終わる経路があるなら、後ろへ進む
  const both = flowOf('function f(x) { try { if (x) { throw e; } } finally { a(); } b(); }', 'f').flow;
  assert.equal(both.nodes.find((n) => n.label === 'b();').unreachable, false);
});

test('ラベルを重ねても、どのラベルでも continue・break できる', () => {
  const loop = flowOf('function f() { a: b: while (x) { continue a; } }', 'f').flow;
  has(loop, 'continue a;->while (x)[loop]');
  const block = flowOf('function f() { a: b: { break a; } z(); }', 'f').flow;
  has(block, 'break a;->z();[next]');
  for (const l of ['a', 'b', 'c']) checkInvariants(flowOf(`function f() { a: b: c: while (x) { continue ${l}; } }`, 'f').flow);
});

// --- 編集用のソース範囲 ---
const rangeText = (src, r) => src.slice(r[0], r[1]);
const editsOf = (flow) => flow.nodes.flatMap((n) => [
  ...(n.inputs || []).flatMap((i) => [i.variable && i.variable.range ? ['variable', i.variable.range, i.variable.name] : null, i.literal ? ['literal', i.literal.range, i.literal.text] : null]),
  ...(n.edit && n.edit.operator ? [['operator', n.edit.operator.range, n.edit.operator.text]] : []),
  ...(n.edit && n.edit.remove ? [['remove', n.edit.remove.range, null]] : []),
].filter(Boolean));

test('識別子・リテラル・演算子・文の範囲は、ソースの該当部分を指す', () => {
  const src = 'function f(a, b) {\n  const n = 10;\n  g(a, "s", true);\n  const c = (a) +  /* c */ b;\n  return a >= n;\n}\nfunction g() {}';
  const { flow } = flowOf(src, 'f');
  const edits = editsOf(flow);
  for (const [kind, range, text] of edits) {
    if (kind === 'string') continue;
    if (kind === 'variable' || kind === 'operator') assert.equal(rangeText(src, range), text, kind);
  }
  assert.deepEqual(edits.filter(([k]) => k === 'literal').map(([, r]) => rangeText(src, r)), ['10', '"s"', 'true']);
  assert.deepEqual(edits.filter(([k]) => k === 'operator').map(([, r]) => rangeText(src, r)), ['>=']);
  assert.deepEqual(edits.filter(([k]) => k === 'remove').map(([, r]) => rangeText(src, r)), ['g(a, "s", true);', 'const c = (a) +  /* c */ b;']);
});

test('書き込み先・省略形のプロパティは差し替えられ、if の本体の文は、空のブロックにして削除する', () => {
  const { flow } = flowOf('function f(a, b) { let x = 0; x = a; const o = { a, k: b }; if (a) g(b); }\nfunction g() {}', 'f');
  const vars = editsOf(flow).filter(([k]) => k === 'variable').map(([, , name]) => name);
  assert.deepEqual(vars.sort(), ['a', 'a', 'a', 'b', 'b', 'x']);
  assert.equal(flow.nodes.find((n) => n.label === 'g(b);').edit.remove.mode, 'body');
  assert.equal(flow.nodes.find((n) => n.label === 'x = a;').edit.remove.mode, undefined);
});

test('任意のプログラムで、編集の範囲は、ソースの中にあり、示す文字列が合う', () => {
  fc.assert(fc.property(program, ({ src }) => {
    const { flow } = flowOf(src, 'f');
    for (const [kind, range, text] of editsOf(flow)) {
      assert.ok(Number.isInteger(range[0]) && Number.isInteger(range[1]) && range[0] >= 0 && range[0] <= range[1] && range[1] <= src.length, kind);
      if (kind === 'variable' || kind === 'operator') assert.equal(rangeText(src, range), text);
    }
  }), { numRuns: 150 });
});

// --- const / let の切替 ---
const declKinds = (src, name = 'f') => flowOf(src, name).flow.nodes.filter((n) => n.kind === 'declare').map((n) => n.edit && n.edit.declKind);

test('const / let の宣言は、キーワードの範囲と、const にできるかを持つ', () => {
  const src = 'function f(a) {\n  const x = 1;\n  let y = 2;\n  let z = 3;\n  z = 4;\n  let w;\n  var v = 5;\n  use(x, y, z, w, v);\n}\nfunction use() {}';
  const [x, y, z, w, v] = declKinds(src);
  assert.equal(src.slice(...x.range), 'const');
  assert.equal(src.slice(...y.range), 'let');
  assert.deepEqual([x.kind, x.canConst, y.kind, y.canConst], ['const', true, 'let', true]);
  assert.equal(z.canConst, false);
  assert.match(z.reason, /再代入/);
  assert.equal(w.canConst, false);
  assert.match(w.reason, /初期値/);
  assert.equal(v, undefined);
});

test('再代入は、代入・更新・分割代入・入れ子の関数の中・for-of の左辺でも検出する', () => {
  for (const use of ['x = 2;', 'x += 2;', 'x++;', '[x] = [1];', '({ x } = o);', '(() => { x = 2; })();', 'for (x of xs) {}', 'for (x in o) {}']) {
    const [k] = declKinds(`function f(o, xs) { let x = 1; ${use} }`);
    assert.equal(k.canConst, false, use);
  }
  const [free] = declKinds('function f(o) { let x = 1; o.x = 2; use(x); }\nfunction use() {}');
  assert.equal(free.canConst, true);
});

test('複数の変数を宣言するときは shared、ループ変数・declare・var は対象外', () => {
  const all = declKinds('function f(xs) { const a = 1, b = 2; for (const x of xs) {} for (let i = 0; i < 1; i++) {} }');
  const ks = all.filter(Boolean);
  assert.deepEqual(ks.map((k) => k.shared), [true, true]);
  assert.ok(all.length > ks.length);
  assert.equal(ks[0].range[0], ks[1].range[0]);
  assert.deepEqual(declKinds('declare const q: number;\nfunction f() {}', 'f'), []);
});

test('const の切替の情報は、任意のプログラムで、範囲がキーワードを指す', () => {
  fc.assert(fc.property(program, ({ src }) => {
    const { flow } = flowOf(src, 'f');
    for (const n of flow.nodes) {
      const k = n.edit && n.edit.declKind;
      if (!k) continue;
      assert.ok(['const', 'let'].includes(src.slice(k.range[0], k.range[1])));
      assert.equal(src.slice(k.range[0], k.range[1]), k.kind);
      assert.equal(typeof k.canConst, 'boolean');
    }
  }), { numRuns: 150 });
});
