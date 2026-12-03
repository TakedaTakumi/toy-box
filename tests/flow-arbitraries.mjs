import fc from 'fast-check';

// ランダムに入れ子にした構文（制御フローとノードレイアウトのテストで共有する）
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
export const program = fc.array(trees, { maxLength: 4 }).map((xs) => {
  const r = xs.map((x) => render(x, {})).reduce((a, b) => ({ src: a.src + ' ' + b.src, count: a.count + b.count }), { src: '', count: 0 });
  return { src: `function f(x, xs) { ${r.src} }`, count: r.count };
});

