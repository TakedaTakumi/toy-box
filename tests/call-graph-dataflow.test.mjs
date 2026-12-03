import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { parse as babelParse } from '@babel/parser';
import { analyze, PARSER_OPTIONS } from '../public/tools/call-graph-viewer/analyze.js';
import { buildFlow } from '../public/tools/call-graph-viewer/flow.js';
import { buildDataflow, MAX_DATA_WIRES, MAX_DATAFLOW_PASSES } from '../public/tools/call-graph-viewer/dataflow.js';
import { Scope, createBinder, patternIdentifiers, hoistDeclarations, declareLexicals, scan, MAX_SCAN_DEPTH } from '../public/tools/call-graph-viewer/bindings.js';

const parse = (src) => babelParse(src, PARSER_OPTIONS);

function flowOf(src, name = 'f') {
  const r = analyze(src, parse);
  const node = r.nodes.find((n) => n.name === name);
  assert.ok(node && node.range, `関数 ${name} が見つからない`);
  return buildFlow(src, parse, node.range);
}

// 「変数名: 定義ノード.出力 -> 読むノード.入力」の一覧
function wires(flow) {
  const node = new Map(flow.nodes.map((n) => [n.id, n]));
  const outName = (n, pin) => (n.outputs.find((o) => o.id === pin) || {}).name;
  const inName = (n, pin) => {
    const s = n.inputs.find((i) => i.id === pin);
    return s ? `${s.role}${s.role === '引数' || s.role === '対象' ? ':' + s.text : ''}` : pin;
  };
  return flow.dataWires
    .filter((w) => w.kind !== 'value')
    .map((w) => `${w.name}: ${node.get(w.from.node).label}.${outName(node.get(w.from.node), w.from.pin)} -> ${node.get(w.to.node).label}.${inName(node.get(w.to.node), w.to.pin)}`)
    .sort();
}
const dataOnly = (flow) => wires({ ...flow, dataWires: flow.dataWires.filter((w) => w.kind === 'read') });

test('関数の引数は、開始ノードの出力になり、読む文につながる。戻り値は、終了ノードに集まる', () => {
  const flow = flowOf('function f(x, y) { return x + y; }');
  assert.deepEqual(flow.nodes[0].outputs.map((o) => o.name), ['x', 'y']);
  assert.deepEqual(wires(flow), [
    'x: 開始.x -> x + y.左辺',
    'y: 開始.y -> x + y.右辺',
    '戻り値: return x + y;.戻り値 -> 終了.戻り値',
  ]);
});

test('宣言した変数は、読む文につながる', () => {
  const flow = flowOf('function f() { const c = 1; use(c); }');
  assert.deepEqual(wires(flow), ['c: const c = 1;.c -> use(c);.引数:c']);
});

test('再代入のあとは、新しい定義だけが届く', () => {
  const flow = flowOf('function f() { let x = 1; x = 2; use(x); }');
  assert.deepEqual(wires(flow), ['x: x = 2;.x -> use(x);.引数:x']);
});

test('if / else の合流では、両方の代入が 1 つのピンに届く。else がなければ、宣言も届く', () => {
  const merge = flowOf('function f(c) { let x = 0; if (c) { x = 1; } else { x = 2; } use(x); }');
  assert.deepEqual(wires(merge).filter((w) => w.startsWith('x:')), ['x: x = 1;.x -> use(x);.引数:x', 'x: x = 2;.x -> use(x);.引数:x']);
  assert.ok(wires(merge).includes('c: 開始.c -> if (c).条件'));
  const noElse = flowOf('function f(c) { let x = 0; if (c) { x = 1; } use(x); }');
  assert.deepEqual(wires(noElse).filter((w) => w.startsWith('x:')), ['x: let x = 0;.x -> use(x);.引数:x', 'x: x = 1;.x -> use(x);.引数:x']);
});

test('ループで更新される変数は、ループの前後の定義と、ループ自身の定義が届く', () => {
  const flow = flowOf('function f(xs) { let s = 0; for (const v of xs) { s += v; } return s; }');
  assert.deepEqual(dataOnly(flow).filter((w) => w.startsWith('s:')), [
    's: let s = 0;.s -> return s;.値',
    's: let s = 0;.s -> s += v;.対象:s',
    's: s += v;.s -> return s;.値',
    's: s += v;.s -> s += v;.対象:s',
  ]);
  assert.ok(dataOnly(flow).includes('v: for (const v of xs).v -> s += v;.値'));
  assert.ok(dataOnly(flow).includes('xs: 開始.xs -> for (const v of xs).反復対象'));
});

test('for 文は、初期化・条件・更新が、別のノードになり、ループ変数は、初期化と更新の両方の定義が、条件と本体に届く', () => {
  const flow = flowOf('function f(n) { for (let i = 0; i < n; i++) { use(i); } }');
  const w = dataOnly(flow);
  const head = 'for (let i = 0; i < n; i++)';
  assert.deepEqual(flow.nodes.map((x) => x.label), ['開始', 'let i = 0', 'i < n', head, 'use(i);', 'i++', '終了']);
  assert.ok(w.includes('i: let i = 0.i -> i < n.左辺'));
  assert.ok(w.includes('i: i++.i -> i < n.左辺'));
  assert.ok(w.includes('i: let i = 0.i -> use(i);.引数:i'));
  assert.ok(w.includes('i: i++.i -> use(i);.引数:i'));
  assert.ok(w.includes('i: let i = 0.i -> i++.対象:i'));
  assert.ok(w.includes('n: 開始.n -> i < n.右辺'));
});

test('ブロックの中で宣言した同名の変数は、外側の変数を隠す', () => {
  const flow = flowOf('function f() { let x = 1; { let x = 2; a(x); } b(x); }');
  assert.deepEqual(wires(flow), ['x: let x = 1;.x -> b(x);.引数:x', 'x: let x = 2;.x -> a(x);.引数:x']);
});

test('クロージャが読む外側の変数は、そのクロージャを含む文につながる。クロージャの引数や内側の変数は、つながない', () => {
  const flow = flowOf('function f(xs) { const k = 2; xs.forEach((y) => { const z = y; use(k + z); }); }');
  const w = wires(flow);
  assert.equal(w.filter((x) => x.startsWith('k:')).length, 1);
  assert.ok(w.find((x) => x.startsWith('k: const k = 2;.k -> (y) =>') && x.endsWith('.捕獲')));
  assert.ok(w.some((x) => x.startsWith('xs: 開始.xs -> xs.forEach') && x.endsWith('.対象:xs')));
  assert.ok(!w.some((x) => x.startsWith('y:') || x.startsWith('z:')));
});

test('var は、関数の先頭に巻き上げられる。宣言より前の読み出しには、定義が届かない', () => {
  const flow = flowOf('function f() { a(x); var x = 1; b(x); }');
  assert.deepEqual(wires(flow), ['x: var x = 1;.x -> b(x);.引数:x']);
  const inBlock = flowOf('function f(c) { if (c) { var x = 1; } b(x); }');
  assert.deepEqual(wires(inBlock).filter((w) => w.startsWith('x:')), ['x: var x = 1;.x -> b(x);.引数:x']);
});

test('catch の例外は、catch の出力になり、catch の中で読める。外では隠れる', () => {
  const flow = flowOf('function f(e) { try { a(); } catch (e) { b(e); } c(e); }');
  assert.deepEqual(wires(flow).filter((w) => w.startsWith('e:')), ['e: catch (e).e -> b(e);.引数:e', 'e: 開始.e -> c(e);.引数:e']);
});

test('try の中の代入は、catch と finally に届く（例外は、途中のどこからでも起きる）', () => {
  const flow = flowOf('function f() { let x = 0; try { x = 1; a(); } catch (e) { b(x); } finally { c(x); } }');
  const w = wires(flow).filter((x) => x.startsWith('x:'));
  assert.deepEqual(w, [
    'x: let x = 0;.x -> b(x);.引数:x',
    'x: let x = 0;.x -> c(x);.引数:x',
    'x: x = 1;.x -> b(x);.引数:x',
    'x: x = 1;.x -> c(x);.引数:x',
  ]);
});

test('分割代入・レスト・デフォルト値の変数も、定義になる', () => {
  const flow = flowOf('function f({ a, b: [c] }, ...rest) { const { p, q = a } = obj; const [m, ...n] = rest; }');
  assert.deepEqual(flow.nodes[0].outputs.map((o) => o.name), ['a', 'c', 'rest']);
  const decls = flow.nodes.filter((n) => n.kind === 'declare');
  assert.deepEqual(decls[0].outputs.map((o) => o.name), ['p', 'q']);
  assert.deepEqual(decls[1].outputs.map((o) => o.name), ['m', 'n']);
  assert.ok(wires(flow).includes('a: 開始.a -> const { p, q = a } = obj;.初期値'));
  assert.ok(wires(flow).includes('rest: 開始.rest -> const [m, ...n] = rest;.初期値'));
});

test('外側の変数やグローバルの読み出しは、配線にならない', () => {
  const flow = flowOf('function f() { console.log(z, undefined); }');
  assert.deepEqual(flow.dataWires, []);
});

test('更新式（i++、+=）は、元の値を読み、新しい定義になる', () => {
  const flow = flowOf('function f() { let i = 0; i++; a(i); }');
  assert.deepEqual(wires(flow), ['i: i++;.i -> a(i);.引数:i', 'i: let i = 0;.i -> i++;.対象:i']);
});

test('入れ子の関数宣言は、関数名を定義する。呼び出しの対象としての関数名は、配線にしない', () => {
  const flow = flowOf('function f() { function g() {} h(g); g(); }');
  assert.deepEqual(wires(flow), ['g: function g() {}.g -> h(g);.引数:g']);
});

test('プロパティへの代入や中身の変更は、変数の定義にしない（読み出しだけを集める）', () => {
  const flow = flowOf('function f(o, xs) { o.x = 1; xs.push(2); }');
  assert.deepEqual(flow.nodes.flatMap((n) => n.outputs.filter((x) => x.binding).map((x) => x.name)), ['o', 'xs']);
  assert.ok(wires(flow).some((w) => w.startsWith('o: 開始.o -> o.x = 1;')));
  assert.ok(wires(flow).some((w) => w.startsWith('xs: 開始.xs -> xs.push(2);') && w.endsWith('.対象:xs')));
});

test('型は、注釈と初期値から分かる範囲で付く。戻り値の型は、終了ノードに付く', () => {
  const flow = flowOf('function f(a: number, c: Cart): string { const x = new Cart(); const n = 1; const s = `t`; const b = true; const u = g(); return "a"; }');
  assert.deepEqual(flow.nodes[0].outputs.map((o) => [o.name, o.type]), [['a', 'number'], ['c', 'Cart']]);
  const types = Object.fromEntries(flow.nodes.flatMap((n) => n.outputs.filter((o) => o.binding)).map((o) => [o.name, o.type]));
  assert.equal(types.x, 'Cart');
  assert.equal(types.n, 'number');
  assert.equal(types.s, 'string');
  assert.equal(types.b, 'boolean');
  assert.equal(types.u, null);
  assert.equal(flow.nodes[flow.nodes.length - 1].inputs[0].text, 'string');
});

test('switch の判定値・case の値と、case の中の宣言のスコープ', () => {
  const flow = flowOf('function f(x) { switch (x) { case 1: let y = 2; a(y); break; default: b(x); } }');
  const w = wires(flow);
  assert.ok(w.includes('x: 開始.x -> switch (x).判定値'));
  assert.ok(w.includes('y: let y = 2;.y -> a(y);.引数:y'));
  assert.ok(w.includes('x: 開始.x -> b(x);.引数:x'));
});

test('throw の式と、return のない式本体のアロー関数', () => {
  const flow = flowOf('function f(e) { throw e; }');
  assert.deepEqual(wires(flow), ['e: 開始.e -> throw e;.例外']);
  const arrow = flowOf('const f = (a, b) => a * b;');
  assert.deepEqual(wires(arrow), ['a: 開始.a -> a * b.左辺', 'b: 開始.b -> a * b.右辺', '戻り値: return a * b.戻り値 -> 終了.戻り値']);
});

test('トップレベルの変数も、流れを追える', () => {
  const src = 'const a = 1;\nuse(a);';
  const r = analyze(src, parse);
  const top = r.nodes.find((n) => n.name === '(top-level)');
  const flow = buildFlow(src, parse, top.range, { program: true });
  assert.deepEqual(wires(flow), ['a: const a = 1;.a -> use(a);.引数:a']);
});

test('メソッド実行は、対象と引数ごとに、入力スロットを持つ。識別子そのものの入力は、プルダウンになる', () => {
  const flow = flowOf('function f(o, a, b) { o.run(a, b + 1); }');
  const n = flow.nodes[2];
  assert.equal(n.kind, 'method');
  assert.equal(n.title, 'run');
  assert.deepEqual(n.inputs.map((i) => `${i.role}:${i.text}`), ['対象:o', '引数:a', '引数:‹b + 1›']);
  assert.deepEqual(n.inputs.map((i) => i.variable && i.variable.name), ['o', 'a', undefined]);
  assert.deepEqual(n.inputs.map((i) => i.reads.map((r) => r.name)), [['o'], ['a'], []]);
  assert.deepEqual(n.outputs.map((o) => o.special), ['result']);
});

test('呼び出し以外の式（条件・代入の値など）に含まれる識別子は、式のテキストのまま、読み出しとして追う', () => {
  const flow = flowOf('function f(x, limit) { if (x && limit) { a(); } }');
  const cond = flow.nodes.find((n) => n.kind === 'branch');
  assert.equal(cond.inputs[0].text, 'x && limit');
  assert.equal(cond.inputs[0].variable, undefined);
  assert.deepEqual(cond.inputs[0].reads.map((r) => r.name), ['x', 'limit']);
});

test('同じノードの、別々の入力スロットが同じ変数を読むと、スロットごとに配線が引かれる', () => {
  const flow = flowOf('function f(a) { g(a, a); }');
  assert.equal(wires(flow).length, 2);
});

test('データの配線の端点は、必ずノードの入出力に存在し、読む変数と定義する変数が一致する', () => {
  const flow = flowOf('function f(xs, n) { let s = 0; for (const v of xs) { if (v > n) { s += v; } else { s -= 1; } } return s; }');
  const node = new Map(flow.nodes.map((x) => [x.id, x]));
  assert.ok(flow.dataWires.length > 0);
  for (const w of flow.dataWires) {
    const from = node.get(w.from.node);
    const to = node.get(w.to.node);
    assert.ok(from && to);
    const out = from.outputs.find((o) => o.id === w.from.pin);
    const slot = to.inputs.find((i) => i.id === w.to.pin);
    assert.ok(out && slot);
    if (w.kind === 'read') {
      assert.equal(slot.reads.find((r) => r.binding === out.binding).name, w.name);
      assert.equal(out.name, w.name);
    }
  }
  assert.deepEqual(flow, flowOf('function f(xs, n) { let s = 0; for (const v of xs) { if (v > n) { s += v; } else { s -= 1; } } return s; }'));
});

test('配線が多すぎるときは、上限で打ち切り、警告する', () => {
  const n = 70;
  const branches = Array.from({ length: n }, (_, i) => `if (c) x = ${i}; else `).join('') + 'x = -1;';
  const uses = Array.from({ length: n }, () => 'u(x);').join(' ');
  const flow = flowOf(`function f(c) { let x = 0; ${branches} ${uses} }`);
  assert.equal(flow.dataWires.length, MAX_DATA_WIRES);
  assert.ok(flow.warnings.some((w) => w.type === 'dataflow-limit'));
});

test('入れ子が深い式でも、例外を投げず、警告する', () => {
  const deep = 'x' + '.b()'.repeat(MAX_SCAN_DEPTH);
  const flow = flowOf(`function f(x) { ${deep}; y = x; }`);
  assert.ok(flow.nodes.length >= 2);
  assert.ok(flow.warnings.some((w) => w.type === 'flow-depth-limit'));
});

// --- buildDataflow 単体 ---
test('buildDataflow は、壊れた入力でも例外を投げない', () => {
  const nodes = [
    { id: 'a', kind: 'start', outputs: [{ id: 'o0', name: 'x', binding: 'b0' }, null, { id: 'o1', binding: null }] },
    { id: 'b', kind: 'stmt', inputs: [{ id: 'i0', reads: [{ binding: 'b0', name: 'x' }, { binding: 'zzz', name: 'z' }] }, { id: 'i1' }, { id: 'i2', reads: null }] },
    { id: 'c', kind: 'end', inputs: [{ id: 'ret', reads: [] }], dataPreds: ['a', 'nope', 7] },
    { id: 'd', kind: 'stmt', outputs: [{ id: 'ret', special: 'return' }] },
  ].map((n) => ({ inputs: [], outputs: [], ...n })).filter((n) => n.outputs !== null);
  nodes[0].outputs = nodes[0].outputs.filter(Boolean);
  const edges = [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'x', to: 'b' }, { from: 'b', to: 'x' }, { from: 'd', to: 'c' }];
  const { wires: w } = buildDataflow(nodes, edges);
  assert.ok(w.some((x) => x.from.node === 'a' && x.to.node === 'b' && x.name === 'x'));
  assert.ok(w.some((x) => x.kind === 'return' && x.from.node === 'd' && x.to.node === 'c'));
  assert.deepEqual(buildDataflow([], []).wires, []);
});

test('buildDataflow は、収束に何度も反復が要る並びでも、上限で止まり、警告する', () => {
  // 逆順に並べた長い鎖：1 回の反復で 1 ノードずつしか伝わらない
  const n = MAX_DATAFLOW_PASSES + 50;
  const nodes = Array.from({ length: n }, (_, i) => ({
    id: `n${i}`,
    kind: i === 0 ? 'start' : 'stmt',
    inputs: i === n - 1 ? [{ id: 'i0', reads: [{ binding: 'b', name: 'x' }] }] : [],
    outputs: i === 0 ? [{ id: 'o0', name: 'x', binding: 'b' }] : [],
  })).reverse();
  const edges = Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` }));
  const r = buildDataflow(nodes, edges);
  assert.ok(r.warnings.some((w) => w.type === 'dataflow-limit'));
  // 正しい順に並べれば、1 回で収束し、配線ができる
  const ok = buildDataflow([...nodes].reverse(), edges);
  assert.deepEqual(ok.warnings, []);
  assert.equal(ok.wires.length, 1);
});

// --- 独立実装（素朴な全経路探索）との照合 ---
const V = 3;
const idx = fc.integer({ min: 0, max: V - 1 });
const trees = fc.letrec((tie) => ({
  tree: fc.oneof(
    { maxDepth: 3, depthIdentifier: 'd' },
    fc.record({ t: fc.constant('assign'), to: idx, from: idx }),
    fc.record({ t: fc.constant('use'), a: idx, b: idx }),
    fc.record({ t: fc.constant('ret'), a: idx }),
    fc.record({ t: fc.constant('throw'), a: idx }),
    fc.constantFrom({ t: 'break' }, { t: 'continue' }),
    fc.record({ t: fc.constant('if'), c: idx, y: tie('list'), n: fc.option(tie('list'), { nil: null }) }),
    fc.record({ t: fc.constantFrom('while', 'forof'), c: idx, b: tie('list') }),
    fc.record({ t: fc.constant('switch'), c: idx, cases: fc.array(tie('list'), { maxLength: 3 }) }),
    fc.record({ t: fc.constant('try'), b: tie('list'), h: tie('list'), f: fc.option(tie('list'), { nil: null }) }),
  ),
  list: fc.array(tie('tree'), { maxLength: 3, depthIdentifier: 'd' }),
})).tree;

function render(t, ctx) {
  const many = (xs, c) => xs.map((x) => render(x, c)).join(' ');
  switch (t.t) {
    case 'assign': return `v${t.to} = v${t.from} + 1;`;
    case 'use': return `use(v${t.a}, v${t.b});`;
    case 'ret': return `return v${t.a};`;
    case 'throw': return `throw v${t.a};`;
    case 'break': return ctx.loop || ctx.sw ? 'break;' : 'use(v0, v0);';
    case 'continue': return ctx.loop ? 'continue;' : 'use(v1, v1);';
    case 'if': return `if (v${t.c}) { ${many(t.y, ctx)} }${t.n ? ` else { ${many(t.n, ctx)} }` : ''}`;
    case 'while': return `while (v${t.c}) { ${many(t.b, { ...ctx, loop: true })} }`;
    case 'forof': return `for (const w of xs) { ${many(t.b, { ...ctx, loop: true })} }`;
    case 'switch': return `switch (v${t.c}) { ${t.cases.map((c, i) => `case ${i}: ${many(c, { ...ctx, sw: true })}`).join(' ')} }`;
    case 'try': return `try { ${many(t.b, ctx)} } catch (e) { ${many(t.h, ctx)} }${t.f ? ` finally { ${many(t.f, ctx)} }` : ''}`;
    default: return '';
  }
}
const program = fc.array(trees, { maxLength: 4 }).map((xs) => `function f(v0, v1, v2, xs) { ${xs.map((x) => render(x, {})).join(' ')} }`);

// 変数 v* について、「定義ノードから、他の定義を通らずに、読むノードに着く」経路があるかを、探索で調べる
function referenceWires(flow) {
  const succ = new Map(flow.nodes.map((n) => [n.id, []]));
  for (const e of flow.edges) succ.get(e.from).push(e.to);
  for (const n of flow.nodes) for (const p of n.dataPreds || []) succ.get(p).push(n.id);
  const defines = (n, name) => n.outputs.some((o) => o.binding && o.name === name);
  const out = new Set();
  for (const d of flow.nodes) {
    for (const o of d.outputs) {
      if (!o.binding || !/^v\d$/.test(o.name)) continue;
      const seen = new Set();
      const queue = [...succ.get(d.id)];
      while (queue.length) {
        const u = queue.pop();
        if (seen.has(u)) continue;
        seen.add(u);
        const un = flow.nodes.find((x) => x.id === u);
        for (const slot of un.inputs) if (slot.reads.some((r) => r.name === o.name)) out.add(`${d.id}|${o.id}>${u}|${slot.id}|${o.name}`);
        if (defines(un, o.name)) continue;
        queue.push(...succ.get(u));
      }
    }
  }
  return out;
}

test('ランダムな代入・分岐・ループ・try でも、到達定義が、素朴な全経路探索と一致する', () => {
  fc.assert(fc.property(program, (src) => {
    const flow = flowOf(src);
    assert.deepEqual(flow.warnings, [], src);
    const actual = new Set(flow.dataWires.filter((w) => w.kind === 'read' && /^v\d$/.test(w.name)).map((w) => `${w.from.node}|${w.from.pin}>${w.to.node}|${w.to.pin}|${w.name}`));
    assert.deepEqual([...actual].sort(), [...referenceWires(flow)].sort(), src);
  }), { numRuns: 300 });
});

test('同じ入力なら、同じ配線になる', () => {
  fc.assert(fc.property(program, (src) => {
    assert.deepEqual(flowOf(src).dataWires, flowOf(src).dataWires);
  }), { numRuns: 50 });
});

// --- bindings 単体 ---
test('patternIdentifiers は、分割代入・レスト・デフォルト値の中の変数名を、順に集める', () => {
  const ast = parse('function f({ a, b: [c, ...d], ...e }, g = 1, [h = 2]) {}');
  const fn = ast.program.body[0];
  assert.deepEqual(fn.params.flatMap((p) => patternIdentifiers(p)).map((i) => i.name), ['a', 'c', 'd', 'e', 'g', 'h']);
  assert.deepEqual(patternIdentifiers(null), []);
});

test('hoistDeclarations と declareLexicals は、var と let/const のスコープを分ける', () => {
  const stmts = parse('var a = 1; if (x) { var b = 2; let c = 3; } function g() { var d; } let e; const k = 1; class K {} import m from "m";').program.body;
  const binder = createBinder();
  const fn = new Scope(null, true);
  hoistDeclarations(binder, stmts, fn);
  assert.deepEqual([...fn.names.keys()].sort(), ['a', 'b', 'g']);
  declareLexicals(binder, stmts, fn);
  assert.deepEqual([...fn.names.keys()].sort(), ['K', 'a', 'b', 'e', 'g', 'k', 'm']);
  assert.equal(fn.names.get('m').kind, 'import');
  assert.equal(fn.names.get('K').kind, 'class');
});

test('scan は、不正な入力・深すぎる入力でも、例外を投げない', () => {
  const hooks = { binder: createBinder(), typeOf: () => null, read() {}, write() {}, pinnedCall: () => null };
  const ctx = () => ({ depth: 0, exceeded: false, nested: 0 });
  for (const bad of [null, undefined, 0, 'x', {}, { type: 5 }, { type: 'Unknown' }, { type: 'Identifier', name: 'q' }]) {
    scan(bad, new Scope(null, true), { reads: [] }, hooks, ctx());
  }
  const deep = parse('x' + '.a'.repeat(1000) + ';').program.body[0];
  const c = ctx();
  scan(deep, new Scope(null, true), { reads: [] }, hooks, c);
  assert.equal(c.exceeded, true);
});

test('任意の文字列でも、制御フローと変数の流れの作成で、例外を投げない', () => {
  fc.assert(fc.property(fc.string({ maxLength: 120 }), (s) => {
    const flow = buildFlow(`function f(a) { ${s} }`, parse, [0, 18 + s.length + 2]);
    assert.ok(Array.isArray(flow.dataWires));
  }), { numRuns: 150 });
});

test('関数値のノードは、捕獲する変数の定義を受け取る。再代入のあとは、新しい定義が届く', () => {
  const flow = flowOf('function f(xs) { let k = 1; k = 2; xs.map((x) => x + k); }');
  assert.deepEqual(wires(flow).filter((x) => x.startsWith('k:')), ['k: k = 2;.k -> (x) => x + k.捕獲']);
});
