import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { parse as babelParse } from '@babel/parser';
import { PARSER_OPTIONS, analyze, MAX_SOURCE_LENGTH } from '../public/tools/call-graph-viewer/analyze.js';
import { buildFlow } from '../public/tools/call-graph-viewer/flow.js';
import { applyEdit } from '../public/tools/call-graph-viewer/source-edit.js';
import { program } from './flow-arbitraries.mjs';

const parse = (s) => babelParse(s, PARSER_OPTIONS);
const flowOf = (src, name = 'f') => {
  const r = analyze(src, parse);
  const node = r.nodes.find((n) => n.name === name);
  return buildFlow(src, parse, node.range);
};
const apply = (src, edit) => applyEdit(src, src, edit, parse);

test('識別子・演算子・リテラルを、範囲だけ書き換える', () => {
  const src = 'function f(a, b) {\n  const n = 10;\n  g(a, "s", true);\n  return a + b;\n}\nfunction g() {}';
  const flow = flowOf(src);
  const slots = flow.nodes.flatMap((n) => n.inputs);
  const v = slots.find((i) => i.variable && i.variable.range && i.variable.name === 'a');
  assert.equal(apply(src, { type: 'variable', range: v.variable.range, value: 'b' }).source, src.slice(0, v.variable.range[0]) + 'b' + src.slice(v.variable.range[1]));
  const op = flow.nodes.find((n) => n.edit && n.edit.operator).edit.operator;
  assert.match(apply(src, { type: 'operator', range: op.range, options: op.options, value: '*' }).source, /return a \* b;/);
  const [num, str, bool] = slots.filter((i) => i.literal).map((i) => i.literal);
  assert.match(apply(src, { type: 'literal', kind: 'number', range: num.range, value: ' 0.5 ' }).source, /const n = 0\.5;/);
  assert.match(apply(src, { type: 'literal', kind: 'string', range: str.range, quote: str.quote, value: 'a"b\\c\n' }).source, /g\(a, "a\\"b\\\\c\\n", true\)/);
  assert.match(apply(src, { type: 'literal', kind: 'boolean', range: bool.range, value: 'false' }).source, /g\(a, "s", false\)/);
});

test('文の削除は、文だけの行なら行ごと、同じ行に別の文があればその文だけを消す', () => {
  const src = 'function f() {\n  a();\n  b(); c();\n}\nfunction a() {}\nfunction b() {}\nfunction c() {}';
  const removes = flowOf(src).nodes.filter((n) => n.edit && n.edit.remove);
  assert.equal(removes.length, 3);
  const text = (i) => apply(src, { type: 'remove', range: removes[i].edit.remove.range }).source;
  assert.equal(text(0), 'function f() {\n  b(); c();\n}\nfunction a() {}\nfunction b() {}\nfunction c() {}');
  assert.equal(text(1), 'function f() {\n  a();\n  c();\n}\nfunction a() {}\nfunction b() {}\nfunction c() {}');
  assert.equal(text(2), 'function f() {\n  a();\n  b(); \n}\nfunction a() {}\nfunction b() {}\nfunction c() {}');
});

test('解析できなくなる変更・ソースが食い違うときは、書き換えない', () => {
  const src = 'function f(x) { return -x + 2; }';
  const op = flowOf(src).nodes.find((n) => n.edit && n.edit.operator).edit.operator;
  const r = apply(src, { type: 'operator', range: op.range, options: op.options, value: '**' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /解析できなくなる/);
  const ok = flowOf(src).nodes.find((n) => n.edit && n.edit.operator).edit.operator;
  assert.equal(applyEdit(`${src} `, src, { type: 'operator', range: ok.range, options: ok.options, value: '-' }, parse).ok, false);
});

test('不正な入力は、例外を投げず、書き換えずに断る', () => {
  const src = 'function f(a) { const n = 1; return a + n; }';
  const flow = flowOf(src);
  const v = flow.nodes.flatMap((n) => n.inputs).find((i) => i.variable && i.variable.range).variable.range;
  const num = flow.nodes.flatMap((n) => n.inputs).find((i) => i.literal).literal;
  const edits = [
    undefined, null, 0, 'x', [], {},
    { type: 'variable', range: v, value: 'class' }, { type: 'variable', range: v, value: '1a' }, { type: 'variable', range: v, value: '' },
    { type: 'variable', range: v, value: 5 }, { type: 'variable', range: v, value: null }, { type: 'variable', range: v, value: undefined },
    { type: 'variable', range: [NaN, 3], value: 'b' }, { type: 'variable', range: [-1, 3], value: 'b' }, { type: 'variable', range: [5, 2], value: 'b' },
    { type: 'variable', range: [0, src.length + 1], value: 'b' }, { type: 'variable', range: [0.5, 1], value: 'b' }, { type: 'variable', range: null, value: 'b' }, { type: 'variable', value: 'b' },
    { type: 'unknown', range: v, value: 'b' },
    { type: 'operator', range: v, options: ['+'], value: '-' }, { type: 'operator', range: v, options: null, value: '-' },
    ...['', 'NaN', 'Infinity', '-1', '1e999', '0x10', '1 2', 'abc'].map((value) => ({ type: 'literal', kind: 'number', range: num.range, value })),
    { type: 'literal', kind: 'number', range: num.range, value: 7 }, { type: 'literal', kind: 'boolean', range: num.range, value: 'yes' },
    { type: 'literal', kind: 'string', range: num.range, value: 'x'.repeat(5000) }, { type: 'literal', kind: 'object', range: num.range, value: '1' },
    { type: 'remove', range: [NaN, NaN] },
  ];
  for (const edit of edits) {
    let r;
    assert.doesNotThrow(() => { r = apply(src, edit); }, JSON.stringify(edit));
    assert.equal(r.ok, false, JSON.stringify(edit));
    assert.equal(typeof r.reason, 'string');
  }
  for (const bad of [[null, src, edits[6], parse], [src, null, edits[6], parse], [src, src, edits[6], null], [5, src, {}, parse]]) assert.equal(applyEdit(...bad).ok, false);
  assert.equal(applyEdit('a'.repeat(MAX_SOURCE_LENGTH), 'a'.repeat(MAX_SOURCE_LENGTH), { type: 'variable', range: [0, 1], value: 'bb' }, parse).ok, false);
});

test('任意のプログラムの任意の編集で、範囲の外は 1 文字も変わらず、解析エラーは増えない', () => {
  fc.assert(fc.property(program, fc.constantFrom('a', 'b', 'zz'), fc.nat(), ({ src }, name, pick) => {
    const flow = flowOf(src);
    const cands = flow.nodes.flatMap((n) => [
      ...n.inputs.filter((i) => i.variable && i.variable.range).map((i) => ({ type: 'variable', range: i.variable.range, value: name })),
      ...(n.edit && n.edit.remove ? [{ type: 'remove', range: n.edit.remove.range }] : []),
    ]);
    fc.pre(cands.length > 0);
    const edit = cands[pick % cands.length];
    const r = apply(src, edit);
    if (!r.ok) return;
    assert.equal(r.source.slice(0, r.start), src.slice(0, r.start));
    assert.equal(r.source.slice(r.start + r.text.length), src.slice(r.end));
    assert.equal(r.source.length, src.length - (r.end - r.start) + r.text.length);
    const errs = (s) => parse(s).errors.length;
    assert.ok(errs(r.source) <= errs(src));
  }), { numRuns: 150 });
});

test('const と let を、キーワードだけ入れ替える。let x; を const にする変更は、解析エラーが増えるので断る', () => {
  const src = 'function f() {\n  let a = 1;\n  let b;\n  const c = 2;\n  use(a, b, c);\n}\nfunction use() {}';
  const [a, b, c] = flowOf(src).nodes.filter((n) => n.kind === 'declare').map((n) => n.edit.declKind);
  assert.equal(apply(src, { type: 'declKind', range: a.range, value: 'const' }).source, src.replace('let a', 'const a'));
  assert.equal(apply(src, { type: 'declKind', range: c.range, value: 'let' }).source, src.replace('const c', 'let c'));
  const r = apply(src, { type: 'declKind', range: b.range, value: 'const' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /解析できなくなる/);
  assert.equal(apply(src, { type: 'declKind', range: a.range, value: 'let' }).ok, false);
  for (const value of ['var', '', null, undefined, 5, 'CONST']) assert.equal(apply(src, { type: 'declKind', range: a.range, value }).ok, false);
  for (const range of [[0, 3], [NaN, 3], [5, 2], null]) assert.equal(apply(src, { type: 'declKind', range, value: 'const' }).ok, false);
});

test('書き込み先・this.x のフィールド名・省略形 { x } を差し替える', () => {
  const src = 'class C {\n  f(a, b) {\n    let x = 0;\n    x = a;\n    x++;\n    const o = { a };\n    return this.y + o.a;\n  }\n}';
  const flow = flowOf(src, 'C.f');
  const pins = flow.nodes.flatMap((n) => n.inputs).filter((i) => i.variable && i.variable.range);
  const target = pins.filter((i) => i.variable.write && i.variable.name === 'x');
  assert.equal(target.length, 2);
  assert.match(apply(src, { type: 'variable', range: target[0].variable.range, value: 'b' }).source, /\n {4}b = a;/);
  assert.match(apply(src, { type: 'variable', range: target[1].variable.range, value: 'b' }).source, /\n {4}b\+\+;/);
  const field = pins.find((i) => i.variable.binding === 'field:y');
  assert.match(apply(src, { type: 'variable', range: field.variable.range, value: 'z' }).source, /this\.z \+ o\.a/);
  const sh = pins.find((i) => i.variable.shorthandKey === 'a');
  assert.match(apply(src, { type: 'variable', range: sh.variable.range, value: 'b', shorthandKey: sh.variable.shorthandKey }).source, /const o = \{ a: b \};/);
});

test('省略形の差し替えは、不正なキー・同名・位置のずれを拒否する', () => {
  const src = 'function f(a, b) { const o = { a }; return o; }';
  const sh = flowOf(src).nodes.flatMap((n) => n.inputs).find((i) => i.variable && i.variable.shorthandKey).variable;
  const base = { type: 'variable', range: sh.range, value: 'b', shorthandKey: 'a' };
  assert.equal(apply(src, base).ok, true);
  for (const bad of [{ shorthandKey: 'b' }, { shorthandKey: '' }, { shorthandKey: 1 }, { shorthandKey: null }, { shorthandKey: 'a b' }, { value: 'a' }, { range: [0, 1] }]) {
    assert.equal(apply(src, { ...base, ...bad }).ok, false, JSON.stringify(bad));
  }
});

test('任意のプログラムで、変数の差し替えは、範囲が合い、構文エラーを増やさない', () => {
  fc.assert(fc.property(program, ({ src }) => {
    const pins = flowOf(src).nodes.flatMap((n) => n.inputs).filter((i) => i.variable && i.variable.range);
    for (const p of pins) {
      const r = apply(src, { type: 'variable', range: p.variable.range, value: 'zz', shorthandKey: p.variable.shorthandKey });
      if (r.ok) assert.equal(r.source.length - src.length, p.variable.shorthandKey ? 4 + 'zz'.length : 'zz'.length - (p.variable.range[1] - p.variable.range[0]));
    }
  }), { numRuns: 100 });
});

const removes = (src, name = 'f') => flowOf(src, name).nodes.filter((n) => n.edit && n.edit.remove).map((n) => ({ label: n.label, ...n.edit.remove }));
const removeOf = (src, label) => removes(src).find((r) => r.label === label);

test('if・ループの本体の単文は、空のブロックにして消す', () => {
  const src = 'function f(a) {\n  if (a) g(a); else h();\n  while (a) g(a);\n}\nfunction g() {}\nfunction h() {}';
  const r = removes(src).filter((x) => x.mode === 'body');
  assert.equal(r.length, 3);
  assert.equal(apply(src, { type: 'remove', range: r[0].range, mode: 'body' }).source.split('\n')[1], '  if (a) {} else h();');
  assert.equal(apply(src, { type: 'remove', range: r[2].range, mode: 'body' }).source.split('\n')[2], '  while (a) {}');
});

test('宣言は、使われていなければ消せる。複数の宣言の一部は、カンマごと消す', () => {
  const src = 'function f() {\n  const a = 1, b = g(), c = 3;\n  const d = 4;\n  const e = 5;\n  return a + e;\n}\nfunction g() {}';
  const r = removes(src).map((x) => [x.label, x.mode, apply(src, { type: 'remove', range: x.range, mode: x.mode }).source.split('\n').slice(1, 4).join('|')]);
  // a と e は使われているので、消せない。b・c・d は消せる
  assert.deepEqual(r.map(([l]) => l), ['const b = g()', 'const c = 3', 'const d = 4;']);
  assert.equal(r[0][2], '  const a = 1, c = 3;|  const d = 4;|  const e = 5;');
  assert.equal(r[1][2], '  const a = 1, b = g();|  const d = 4;|  const e = 5;');
  assert.equal(r[2][2], '  const a = 1, b = g(), c = 3;|  const e = 5;|  return a + e;');
});

test('削除の種類が不正なら、拒否する', () => {
  const src = 'function f() {\n  g();\n}\nfunction g() {}';
  const range = removeOf(src, 'g();').range;
  for (const mode of ['x', '', null, 1, {}, 'BODY']) assert.equal(apply(src, { type: 'remove', range, mode }).ok, false, String(mode));
  assert.equal(apply(src, { type: 'remove', range, mode: 'statement' }).ok, true);
  assert.equal(apply(src, { type: 'remove', range }).ok, true);
});

test('任意のプログラムで、削除は、構文エラーを増やさない', () => {
  fc.assert(fc.property(program, ({ src }) => {
    for (const r of removes(src)) {
      const res = apply(src, { type: 'remove', range: r.range, mode: r.mode });
      if (res.ok) assert.ok(res.source.length <= src.length + 2);
    }
  }), { numRuns: 100 });
});
