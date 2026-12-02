import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS, MAX_SOURCE_LENGTH } from '../public/tools/call-graph-viewer/analyze.js';
import { buildFlow, MAX_FLOW_NODES, MAX_FLOW_DEPTH, MAX_FLOW_CALLS, MAX_FLOW_LABEL } from '../public/tools/call-graph-viewer/flow.js';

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
  assert.equal(flow.nodes[flow.nodes.length - 1].kind, 'end');
  const idSet = new Set(ids);
  for (const e of flow.edges) assert.ok(idSet.has(e.from) && idSet.has(e.to));
  const incoming = new Set(flow.edges.map((e) => e.to));
  const outgoing = new Set(flow.edges.map((e) => e.from));
  assert.ok(!incoming.has(flow.nodes[0].id), '開始に入る矢印がある');
  assert.ok(!outgoing.has(flow.nodes[flow.nodes.length - 1].id), '終了から出る矢印がある');
  for (const n of flow.nodes.slice(0, -1)) assert.ok(outgoing.has(n.id), `${n.label} から出る矢印が無い`);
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
  has(c, 'if (x === 1)->if (x === 2)[false:いいえ]');
  has(c, 'if (x === 2)->c();[false:いいえ]');
  checkInvariants(c);
});

test('ループは、くり返す・終わるに分かれ、本体から先頭へ戻る。break と continue をつなぐ', () => {
  const { flow } = flowOf('function f(xs) { while (xs) { if (a()) continue; if (b()) break; c(); } d(); }', 'f');
  has(flow, 'while (xs)->if (a())[true:くり返す]');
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

test('do-while は、本体の先頭へ戻る', () => {
  const { flow } = flowOf('function f() { do { a(); b(); } while (c()); d(); }', 'f');
  has(flow, 'while (c())->a();[loop:くり返す]');
  has(flow, 'while (c())->d();[false:終わる]');
  has(flow, 'b();->while (c())[next]');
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

test('throw は、try の中なら catch へ、外なら終了へ、例外の矢印でつなぐ', () => {
  const inTry = flowOf('function f() { try { throw new Error(); } catch (e) { a(); } }', 'f').flow;
  has(inTry, 'throw new Error();->catch (e)[exception:例外]');
  const outside = flowOf('function f() { throw new Error(); }', 'f').flow;
  has(outside, 'throw new Error();->終了[exception:例外]');
  checkInvariants(inTry);
  checkInvariants(outside);
});

test('ラベル付きの break / continue は、外側のループにつながる', () => {
  const { flow } = flowOf('function f() { outer: for (const a of A) { for (const b of B) { if (x) continue outer; if (y) break outer; } } z(); }', 'f');
  has(flow, 'continue outer;->for (const a of A)[loop]');
  has(flow, 'break outer;->z();[next]');
  checkInvariants(flow);
});

test('return の後ろの文は、到達できない印が付く。return は終了へつながる', () => {
  const { flow } = flowOf('function f() { a(); return 1; b(); }', 'f');
  has(flow, 'return 1;->終了[next]');
  assert.equal(flow.nodes.find((n) => n.label === 'b();').unreachable, true);
  assert.equal(flow.nodes.find((n) => n.label === 'a();').unreachable, false);
  checkInvariants(flow);
});

test('式だけのアロー関数は、return の 1 ノードになる', () => {
  const { flow } = flowOf('const g = (x) => x + h(x);\nfunction h() {}', 'g');
  assert.deepEqual(flow.nodes.map((n) => n.kind), ['start', 'jump', 'end']);
  assert.equal(flow.nodes[1].label, 'return x + h(x)');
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

test('呼び出しは、文の中でソース順に、解決できたものを analyze の結果と位置で結べる', () => {
  const src = 'function f() {\n  console.log(g(1), h(2));\n}\nfunction g() {}\nfunction h() {}';
  const { r, flow } = flowOf(src, 'f');
  const stmt = flow.nodes.find((n) => n.kind === 'stmt');
  assert.deepEqual(stmt.calls.map((c) => c.text), ['console.log', 'g', 'h']);
  const byOffset = new Map(r.calls.map((c) => [c.offset, c.to]));
  const idOf = (name) => r.nodes.find((n) => n.name === name).id;
  assert.equal(byOffset.has(stmt.calls[0].offset), false);
  assert.deepEqual(byOffset.get(stmt.calls[1].offset), [idOf('g')]);
  assert.deepEqual(byOffset.get(stmt.calls[2].offset), [idOf('h')]);
});

test('入れ子の関数は、1 つのノードに畳み、その範囲から制御フローに入れる', () => {
  const src = 'function f(xs) {\n  xs.forEach((y) => { if (y) a(y); });\n  function inner() { b(); }\n}';
  const { r, flow } = flowOf(src, 'f');
  const callback = flow.nodes.find((n) => n.label.startsWith('xs.forEach'));
  assert.equal(callback.nested.length, 1);
  assert.equal(callback.nested[0].label, 'ƒ (2行目)');
  const inner = flow.nodes.find((n) => n.kind === 'nested');
  assert.equal(inner.label, 'function inner() { b(); }');
  assert.equal(inner.nested[0].label, 'ƒ inner');
  const cbFlow = buildFlow(src, parse, callback.nested[0].range);
  checkInvariants(cbFlow);
  assert.ok(cbFlow.nodes.some((n) => n.kind === 'branch'));
  // 入れ子の関数の中の呼び出しは、外側のノードに混ざらない
  assert.deepEqual(callback.calls.map((c) => c.text), ['xs.forEach']);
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

test('1 つのノードに載せる呼び出しは上限があり、残りは件数で示す', () => {
  const calls = Array.from({ length: MAX_FLOW_CALLS + 5 }, (_, i) => `c${i}()`).join(' + ');
  const { flow } = flowOf(`function f() { x = ${calls}; }`, 'f');
  assert.equal(flow.nodes[1].calls.length, MAX_FLOW_CALLS);
  assert.equal(flow.nodes[1].callsMore, 5);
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

// --- ランダムに入れ子にした構文 ---
const list = (tie) => fc.array(tie('tree'), { maxLength: 3, depthIdentifier: 'd' });
const trees = fc.letrec((tie) => ({
  tree: fc.oneof(
    { maxDepth: 3, depthIdentifier: 'd' },
    fc.constantFrom({ t: 'simple' }, { t: 'ret' }, { t: 'throw' }, { t: 'break' }, { t: 'continue' }),
    fc.record({ t: fc.constant('if'), c: list(tie), a: fc.option(list(tie), { nil: null }) }),
    fc.record({ t: fc.constantFrom('while', 'dowhile', 'forof'), b: list(tie) }),
    fc.record({ t: fc.constant('switch'), cases: fc.array(fc.record({ test: fc.boolean(), body: list(tie) }), { maxLength: 3 }) }),
    fc.record({ t: fc.constant('try'), b: list(tie), h: fc.option(list(tie), { nil: null }), f: fc.option(list(tie), { nil: null }) }),
  ),
})).tree;

// 木から、ソースと、作られるはずのノード数（開始・終了を除く）を作る。break / continue は、使える場所でだけ使う
function render(t, ctx) {
  const many = (xs, c) => xs.map((x) => render(x, c)).reduce((a, b) => ({ src: a.src + ' ' + b.src, count: a.count + b.count }), { src: '', count: 0 });
  const wrap = (head, inner, count) => ({ src: `${head} { ${inner.src} }`, count: count + inner.count });
  switch (t.t) {
    case 'ret': return { src: 'return;', count: 1 };
    case 'throw': return { src: 'throw e;', count: 1 };
    case 'break': return ctx.loop || ctx.sw ? { src: 'break;', count: 1 } : { src: 'a();', count: 1 };
    case 'continue': return ctx.loop ? { src: 'continue;', count: 1 } : { src: 'a();', count: 1 };
    case 'if': {
      const c = wrap('if (x)', many(t.c, ctx), 1);
      if (!t.a) return c;
      const a = many(t.a, ctx);
      return { src: `${c.src} else { ${a.src} }`, count: c.count + a.count };
    }
    case 'while': return wrap('while (x)', many(t.b, { ...ctx, loop: true }), 1);
    case 'forof': return wrap('for (const y of xs)', many(t.b, { ...ctx, loop: true }), 1);
    case 'dowhile': {
      const b = many(t.b, { ...ctx, loop: true });
      return { src: `do { ${b.src} } while (x);`, count: b.count + 1 };
    }
    case 'switch': {
      let count = 1;
      const parts = t.cases.map((c, i) => {
        const b = many(c.body, { ...ctx, sw: true });
        count += 1 + b.count;
        return `${c.test || i > 0 ? `case ${i}:` : 'default:'} ${b.src}`;
      });
      return { src: `switch (x) { ${parts.join(' ')} }`, count };
    }
    case 'try': {
      const b = many(t.b, ctx);
      let src = `try { ${b.src} }`;
      let count = 1 + b.count;
      const h = t.h || (t.f ? null : []);
      if (h) {
        const hb = many(h, ctx);
        src += ` catch (e) { ${hb.src} }`;
        count += 1 + hb.count;
      }
      if (t.f) {
        const fb = many(t.f, ctx);
        src += ` finally { ${fb.src} }`;
        count += 1 + fb.count;
      }
      return { src, count };
    }
    default: return { src: 'a();', count: 1 };
  }
}

// case の重複や default の位置による構文エラーを避けるため、default は先頭の case だけにしている
const program = fc.array(trees, { maxLength: 4 }).map((xs) => {
  const r = xs.map((x) => render(x, {})).reduce((a, b) => ({ src: a.src + ' ' + b.src, count: a.count + b.count }), { src: '', count: 0 });
  return { src: `function f(x, xs) { ${r.src} }`, count: r.count };
});

test('ランダムに入れ子にした構文でも、制御フローの性質が成り立つ', () => {
  fc.assert(fc.property(program, ({ src, count }) => {
    fc.pre(count + 2 <= MAX_FLOW_NODES);
    const { flow } = flowOf(src, 'f');
    assert.deepEqual(flow.warnings, [], src);
    assert.equal(flow.nodes.length, count + 2, src);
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
