// 制御フローの上で、値の流れを求める。
// - 値の受け渡し（kind: 'value'）：取り出した呼び出し・生成の結果 → それを受け取る入力
// - 変数の定義元（kind: 'read'）：「この読み出しに届く値は、どの宣言・代入か」（到達定義）を、定義のピン → 読むピンの配線にする
// - 戻り値（kind: 'return'）：return の値 → 終了ノード
// DOM にもパーサにも依存しない

export const MAX_DATA_WIRES = 3000;
export const MAX_DATAFLOW_PASSES = 200;

const sameOut = (a, b) => {
  if (!a || a.size !== b.size) return false;
  for (const [k, set] of b) {
    const prev = a.get(k);
    if (!prev || prev.size !== set.size) return false;
    for (const d of set) if (!prev.has(d)) return false;
  }
  return true;
};

// nodes: flow のノード（inputs / outputs / dataPreds を持つ）。edges: 制御フローの矢印
export function buildDataflow(nodes, edges) {
  const warnings = [];
  const ids = new Set(nodes.map((n) => n.id));
  const preds = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) if (ids.has(e.from) && ids.has(e.to)) preds.get(e.to).push(e.from);
  // 例外の途中経路など、表示はしない、データの流れだけの経路
  for (const n of nodes) for (const p of n.dataPreds || []) if (ids.has(p)) preds.get(n.id).push(p);

  const gen = new Map();
  const defInfo = new Map();
  for (const n of nodes) {
    const m = new Map();
    for (const o of n.outputs || []) {
      if (!o.binding) continue;
      const defId = `${n.id}|${o.id}`;
      m.set(o.binding, defId);
      defInfo.set(defId, { node: n.id, pin: o.id });
    }
    gen.set(n.id, m);
  }

  // 到達定義：OUT[n] = gen[n] ∪ (IN[n] − 同じ変数への他の定義)、IN[n] = 先行するノードの OUT の和
  const OUT = new Map();
  const IN = new Map();
  let changed = true;
  let passes = 0;
  while (changed && passes < MAX_DATAFLOW_PASSES) {
    changed = false;
    passes++;
    for (const n of nodes) {
      const inn = new Map();
      for (const p of preds.get(n.id)) {
        const out = OUT.get(p);
        if (!out) continue;
        for (const [b, set] of out) {
          let acc = inn.get(b);
          if (!acc) inn.set(b, (acc = new Set()));
          for (const d of set) acc.add(d);
        }
      }
      IN.set(n.id, inn);
      const out = new Map(inn);
      for (const [b, defId] of gen.get(n.id)) out.set(b, new Set([defId]));
      if (!sameOut(OUT.get(n.id), out)) {
        OUT.set(n.id, out);
        changed = true;
      }
    }
  }
  if (changed) warnings.push({ type: 'dataflow-limit', message: '変数の流れの計算が収まらなかったため、途中までの結果を表示します' });

  const wires = [];
  const seen = new Set();
  let truncated = false;
  const add = (from, to, name, kind) => {
    const key = `${from.node}|${from.pin}>${to.node}|${to.pin}`;
    if (seen.has(key)) return;
    if (wires.length >= MAX_DATA_WIRES) {
      truncated = true;
      return;
    }
    seen.add(key);
    wires.push({ id: `d${wires.length}`, from, to, name, kind });
  };
  // 取り出した操作（呼び出し・生成）の結果を、受け取る入力へ渡す配線
  for (const n of nodes) {
    for (const slot of n.inputs || []) {
      for (const v of slot.values || []) if (ids.has(v)) add({ node: v, pin: 'r' }, { node: n.id, pin: slot.id }, '', 'value');
    }
  }
  // 変数の定義元（到達定義）から、読む入力への配線
  for (const n of nodes) {
    for (const slot of n.inputs || []) {
      for (const r of slot.reads || []) {
        const set = IN.get(n.id) && IN.get(n.id).get(r.binding);
        if (!set) continue;
        for (const d of set) add(defInfo.get(d), { node: n.id, pin: slot.id }, r.name, 'read');
      }
    }
  }
  // return の戻り値を、終了ノードの戻り値のピンに集める
  const end = nodes.find((n) => n.kind === 'end');
  if (end && (end.inputs || []).some((i) => i.id === 'ret')) {
    for (const n of nodes) {
      if ((n.outputs || []).some((o) => o.special === 'return')) add({ node: n.id, pin: 'ret' }, { node: end.id, pin: 'ret' }, '戻り値', 'return');
    }
  }
  if (truncated) warnings.push({ type: 'dataflow-limit', message: `変数の配線が多いため、先頭の ${MAX_DATA_WIRES} 本だけ表示します` });
  return { wires, warnings };
}
