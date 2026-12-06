// 制御フロー（flow.js の結果）を、ノードエディタ風の図にするための、ノードの大きさ・ピン・配線の座標を求める。
// DOM にも配置ライブラリにも依存しない（配置は、外から渡す layoutFn に任せる）

export const CHAR_W = 7.2;
export const LINE_H = 16;
export const HEADER_H = 26;
export const ROW_H = 20;
export const PAD = 10;
export const MIN_W = 150;
export const MAX_W = 380;
export const BODY_WRAP = 34;
export const MAX_BODY_LINES = 3;
export const MAX_CALL_ROWS = 4;
export const MAX_ARG_ROWS = 4;

const HEADERS = {
  start: '開始', end: '終了', new: '生成', method: 'メソッド', func: '関数', binop: '演算', unop: '単項演算', array: '配列', object: 'オブジェクト', prop: 'フィールド', closure: '関数値', declare: '変数宣言', assign: '代入', update: '更新', setprop: 'プロパティ代入',
  expr: '式', class: 'クラス', import: 'import', nested: '関数宣言', branch: '分岐', loop: 'ループ', jump: '移動', try: 'try', catch: 'catch', finally: 'finally', case: 'case',
};
const EDGE_RANK = { true: 0, false: 1, next: 2, fallthrough: 3, loop: 4, exception: 5 };

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const isObj = (v) => v !== null && typeof v === 'object';
const arr = (v) => (Array.isArray(v) ? v : []);
const clipLabel = (t, n) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
const slotLabel = (s) => clipLabel(`${str(s.role)}${str(s.text) ? ': ' + str(s.text) : ''}`, 28);
const outLabel = (o) => clipLabel(`${str(o.name)}${str(o.type) ? ': ' + str(o.type) : ''}`, 24);
const str = (v) => (typeof v === 'string' ? v : '');

// 長いコードの行を、幅で折り返す。行数を超える分は、最後の行を「…」で終える
export function wrapText(text, width, maxLines) {
  const t = str(text);
  const w = Number.isInteger(width) && width > 1 ? width : BODY_WRAP;
  const max = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : MAX_BODY_LINES;
  if (t === '') return [];
  const lines = [];
  for (let i = 0; i < t.length; i += w) lines.push(t.slice(i, i + w));
  if (lines.length <= max) return lines;
  const kept = lines.slice(0, max);
  kept[max - 1] = kept[max - 1].slice(0, Math.max(0, w - 1)) + '…';
  return kept;
}

const round = (n) => Math.round(n * 10) / 10;

// 出口のピンから入口のピンへの、滑らかな曲線（3 次ベジェ）。後ろ向きの配線は、ノードの下へ回り込む
// d は SVG のパス、points は制御点（曲線は、制御点の凸包の中に収まる）
export function wireCurve(x1, y1, x2, y2, compact = false) {
  if (![x1, y1, x2, y2].every(finite)) return { d: '', points: [] };
  const back = x2 < x1 + 20;
  const dx = back ? 70 + Math.abs(x1 - x2) / 6 : Math.max(40, (x2 - x1) / 2);
  const dy = back ? (compact ? 36 + Math.abs(y2 - y1) / 3 : 90 + Math.abs(y2 - y1) / 2) : 0;
  const points = [[x1, y1], [x1 + dx, y1 + dy], [x2 - dx, y2 + dy], [x2, y2]].map(([x, y]) => [round(x), round(y)]);
  const [p0, p1, p2, p3] = points;
  return { d: `M ${p0[0]} ${p0[1]} C ${p1[0]} ${p1[1]}, ${p2[0]} ${p2[1]}, ${p3[0]} ${p3[1]}`, points };
}

export const wirePath = (x1, y1, x2, y2) => wireCurve(x1, y1, x2, y2).d;

// ヘッダの文言：種類（と、名前・演算子）。コードの文面は、ノードの入出力のピンが表す
function headerOf(node) {
  const title = clipLabel(str(node.title), 24);
  const op = str(node.op);
  switch (node.kind) {
    case 'new':
    case 'method':
    case 'func':
      return `${HEADERS[node.kind]}: ${title}${node.awaited ? ' await' : ''}`;
    case 'binop':
    case 'unop':
      return `${HEADERS[node.kind]}: ${title}`;
    case 'array':
    case 'object':
      return HEADERS[node.kind];
    case 'prop':
    case 'closure':
      return `${HEADERS[node.kind]}: ${title}`;
    case 'declare':
      return `変数宣言${op ? ' ' + op : ''}`;
    case 'assign':
      return `代入${op && op !== '=' ? ' ' + op : ''}`;
    case 'update':
      return `更新${op ? ' ' + op : ''}`;
    case 'setprop':
      return `プロパティ代入: ${title}${op && op !== '=' ? ' ' + op : ''}`;
    case 'class':
    case 'nested':
      return title ? `${HEADERS[node.kind]}: ${title}` : HEADERS[node.kind];
    case 'branch':
    case 'loop':
    case 'jump':
    case 'case':
      return title || HEADERS[node.kind];
    default:
      return HEADERS[node.kind] || '式';
  }
}

// 出ていく矢印を、種類とラベルでまとめて、出口のピンの並びにする。出口が 1 つだけなら、ラベルは付けない
function outGroups(edges) {
  const groups = [];
  for (const e of edges) {
    const key = `${str(e.kind) || 'next'}|${str(e.label)}`;
    if (!groups.some((g) => g.key === key)) groups.push({ key, kind: str(e.kind) || 'next', label: str(e.label) });
  }
  groups.sort((a, b) => (EDGE_RANK[a.kind] ?? 9) - (EDGE_RANK[b.kind] ?? 9));
  return groups.length === 1 ? [{ ...groups[0], label: '' }] : groups;
}

// 「準備」のノード（pure）を飛ばして、実行の辺をつなぎ直す。元の辺は、変数の流れの解析のために、flow に残る
export function visibleEdges(nodes, edges) {
  const pure = new Set(nodes.filter((n) => n.pure === true).map((n) => n.id));
  const out = new Map();
  for (const e of edges) {
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e);
  }
  // 準備のノードだけをたどって、最初に着く、準備でないノードの一覧
  const resolve = (id, seen) => {
    if (!pure.has(id)) return [id];
    if (seen.has(id)) return [];
    seen.add(id);
    return (out.get(id) || []).flatMap((e) => resolve(e.to, seen));
  };
  const result = [];
  const keys = new Set();
  for (const e of edges) {
    if (pure.has(e.from)) continue;
    for (const to of resolve(e.to, new Set())) {
      const key = `${e.from}|${to}|${str(e.kind)}|${str(e.label)}`;
      if (keys.has(key)) continue;
      keys.add(key);
      result.push({ ...e, to });
    }
  }
  return result;
}

// ノードの中身（座標は、ノードの左上を原点とする）を作る。
// ピンの行：左は、実行の入口と、データの入力（条件・反復対象など）。右は、実行の出口と、データの出力（定義する変数）
function draft(node, groups) {
  const header = headerOf(node);
  const inputs = arr(node.inputs).filter((i) => isObj(i) && typeof i.id === 'string' && i.id !== '');
  const outputs = arr(node.outputs).filter((o) => isObj(o) && typeof o.id === 'string' && o.id !== '');
  const nested = arr(node.nested).filter(isObj);

  // 入れ子の関数（コールバックなど）の行
  const rows = [];
  for (const n of nested.slice(0, MAX_CALL_ROWS)) rows.push({ type: 'nested', text: str(n.label) });
  const nestedMore = Math.max(0, (Number.isInteger(node.nestedMore) ? node.nestedMore : 0) + Math.max(0, nested.length - MAX_CALL_ROWS));
  if (nestedMore > 0) rows.push({ type: 'more', text: `ほか ${nestedMore} 件の関数` });
  // const / let の切替の行。編集モードのときだけ描くが、高さは、常に確保する
  const dk = isObj(node.edit) && isObj(node.edit.declKind) && (node.edit.declKind.kind === 'const' || node.edit.declKind.kind === 'let');
  if (dk) rows.push({ type: 'kind', text: '' });

  // ピンの行。左：実行の入口と、データの入力（プルダウンは、識別子そのものの入力）。右：実行の出口と、データの出力（呼び出しの戻り値・定義する変数）
  const left = [];
  if (node.kind !== 'start' && node.pure !== true) left.push({ type: 'exec' });
  for (const i of inputs) {
    const variable = isObj(i.variable) && typeof i.variable.binding === 'string' ? { name: str(i.variable.name), binding: i.variable.binding, write: i.variable.write === true } : null;
    const editable = !!variable && isObj(i.variable) && Array.isArray(i.variable.range);
    const literal = !variable && isObj(i.literal) && ['number', 'string', 'boolean'].includes(i.literal.kind) ? { kind: i.literal.kind, text: str(i.literal.text) } : null;
    // フィールドのプルダウンは、候補をスロットが持つ（変数のように、スコープから求めない）
    const fieldOptions = variable && Array.isArray(i.options)
      ? i.options.filter(isObj).map((o) => ({ binding: `field:${str(o.name)}`, name: str(o.name), type: '', kind: 'field', node: typeof o.node === 'string' ? o.node : null }))
      : null;
    left.push({ type: 'data', slotId: i.id, label: variable ? clipLabel(`${str(i.role)} ▾ ${variable.name}`, 28) : slotLabel(i), variable, fieldOptions, editable, literal });
  }
  const right = groups.map((g) => ({ type: 'exec', key: g.key, kind: g.kind, label: g.label }));
  for (const o of outputs) right.push({ type: 'data', outId: o.id, label: outLabel(o), binding: typeof o.binding === 'string' ? o.binding : null, special: str(o.special) });
  const pinRows = Math.max(1, left.length, right.length);

  let w = header.length * CHAR_W * 1.1 + 2 * PAD + 24;
  for (const r of rows) w = Math.max(w, r.type === 'kind' ? 2 * PAD + 130 : r.text.length * CHAR_W + 2 * PAD + 24);
  for (let i = 0; i < pinRows; i++) {
    const ll = left[i] && left[i].label ? left[i].label.length : 0;
    const rl = right[i] && right[i].label ? right[i].label.length : 0;
    w = Math.max(w, (ll + rl) * CHAR_W + 2 * PAD + 40);
  }
  const width = Math.min(MAX_W, Math.max(MIN_W, Math.ceil(w)));

  let y = HEADER_H;
  const pinY = (i) => y + ROW_H * (i + 0.5);
  left.forEach((p, i) => { p.x = 0; p.y = pinY(i); });
  right.forEach((p, i) => { p.x = width; p.y = pinY(i); });
  y += pinRows * ROW_H;
  const placed = rows.map((r) => {
    const out = { ...r, x: PAD, y: y + ROW_H * 0.5 };
    y += ROW_H;
    return out;
  });
  return { header, width, height: Math.ceil(y + 6), left, right, bodyLines: [], rows: placed };
}

// 配置の関数を外から渡せないとき・失敗したときの、単純な並べ方（左から右へ、列ごとに折り返す）
export function gridLayout(items) {
  const out = new Map();
  let x = 0;
  let y = 0;
  let rowH = 0;
  items.forEach((it, i) => {
    if (i > 0 && i % 8 === 0) {
      x = 0;
      y += rowH + 40;
      rowH = 0;
    }
    out.set(it.id, { x, y });
    x += it.width + 60;
    rowH = Math.max(rowH, it.height);
  });
  return out;
}

// dagre（0.8.x）で、左から右へ流れる配置を求める layoutFn を作る
export function makeDagreLayout(dagre, { nodeSep = 24, rankSep = 70 } = {}) {
  return (items, links) => {
    const g = new dagre.graphlib.Graph();
    g.setGraph({ rankdir: 'LR', nodesep: nodeSep, ranksep: rankSep, marginx: 0, marginy: 0 });
    g.setDefaultEdgeLabel(() => ({}));
    for (const it of items) g.setNode(it.id, { width: it.width, height: it.height });
    for (const l of links) g.setEdge(l.from, l.to);
    dagre.layout(g);
    return new Map(items.map((it) => {
      const n = g.node(it.id);
      return [it.id, { x: n.x - it.width / 2, y: n.y - it.height / 2 }];
    }));
  };
}

const validPositions = (pos, items) => pos instanceof Map && items.every((it) => {
  const p = pos.get(it.id);
  return p && finite(p.x) && finite(p.y);
});

// flow: buildFlow の結果。layoutFn: (items: {id, width, height}[], links: {from, to}[]) => Map<id, {x, y}>（左上の座標）
export function layoutNodes(flow, layoutFn) {
  const warnings = [];
  const empty = { nodes: [], wires: [], bounds: { x: 0, y: 0, width: 0, height: 0 }, warnings };
  if (!flow || typeof flow !== 'object' || !Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) return empty;

  const nodes = [];
  const seen = new Set();
  for (const n of flow.nodes) {
    if (n && typeof n === 'object' && typeof n.id === 'string' && n.id !== '' && !seen.has(n.id)) {
      seen.add(n.id);
      nodes.push(n);
    }
  }
  const edges = flow.edges.filter((e) => e && typeof e === 'object' && seen.has(e.from) && seen.has(e.to));
  if (edges.length < flow.edges.length) warnings.push({ type: 'layout-edges', message: `存在しないノードへの矢印 ${flow.edges.length - edges.length} 本は、表示しません` });

  const flowEdges = visibleEdges(nodes, edges);
  const drafts = new Map();
  for (const n of nodes) drafts.set(n.id, draft(n, n.pure === true ? [] : outGroups(flowEdges.filter((e) => e.from === n.id))));
  const pureSet = new Set(nodes.filter((n) => n.pure === true).map((n) => n.id));
  const size = (n) => ({ id: n.id, width: drafts.get(n.id).width, height: drafts.get(n.id).height });
  // 配置の対象は、実行線のノード。準備のノードは、配置のあとに、使う側の近くへ置く
  const items = nodes.filter((n) => !pureSet.has(n.id)).map(size);
  const links = flowEdges.map((e) => ({ from: e.from, to: e.to }));

  let pos = null;
  if (typeof layoutFn === 'function') {
    let threw = false;
    try {
      pos = layoutFn(items, links);
    } catch (e) {
      threw = true;
      pos = null;
      warnings.push({ type: 'layout-error', message: `配置に失敗したため、単純な並べ方にします: ${String((e && e.message) || e)}` });
    }
    if (!threw && !validPositions(pos, items)) {
      warnings.push({ type: 'layout-error', message: '配置の結果が不正だったため、単純な並べ方にします' });
      pos = null;
    }
  }
  if (!pos) pos = gridLayout(items);
  pos = new Map(pos);

  // 準備のノードを、使う側（値の線の行き先。無ければ、直前の実行線のノード）の左下に置く。ほかのノードと重ならないよう、下へずらす
  if (pureSet.size) {
    const consumerOf = new Map();
    for (const w of arr(flow.dataWires)) {
      if (!isObj(w) || !isObj(w.from) || !isObj(w.to) || w.kind === 'read') continue;
      if (pureSet.has(w.from.node) && seen.has(w.to.node) && w.to.node !== w.from.node && !consumerOf.has(w.from.node)) consumerOf.set(w.from.node, w.to.node);
    }
    const prevOf = new Map();
    for (const e of edges) if (!prevOf.has(e.to)) prevOf.set(e.to, e.from);
    const dims = new Map(nodes.map((n) => [n.id, size(n)]));
    const rects = [...pos.entries()].map(([id, p]) => ({ x: p.x, y: p.y, w: dims.get(id).width, h: dims.get(id).height }));
    const GAP = 16;
    const hit = (r, x, y, w, h) => r.x < x + w + GAP && x < r.x + r.w + GAP && r.y < y + h + GAP && y < r.y + r.h + GAP;
    const anchorOf = (id) => {
      let a = consumerOf.get(id);
      if (!a) {
        a = prevOf.get(id);
        const guard = new Set();
        while (a && pureSet.has(a) && !guard.has(a)) {
          guard.add(a);
          a = prevOf.get(a);
        }
      }
      return a && pos.has(a) ? a : items.length ? items[0].id : null;
    };
    // 使う側が先に置かれるよう、後ろのノードから
    for (const n of [...nodes].reverse()) {
      if (!pureSet.has(n.id)) continue;
      const a = anchorOf(n.id);
      const { width: w, height: h } = dims.get(n.id);
      const ap = a ? pos.get(a) : { x: 0, y: 0 };
      const ad = a ? dims.get(a) : { width: 0, height: 0 };
      // 使う側がなければ、直前のノードの結果を受けるものとして、その右下に置く
      const x = consumerOf.has(n.id) ? ap.x - w - 50 : ap.x + ad.width + 40;
      let y = ap.y + ad.height + GAP;
      for (let guard = 0; guard < 500; guard++) {
        const r = rects.find((q) => hit(q, x, y, w, h));
        if (!r) break;
        y = r.y + r.h + GAP;
      }
      pos.set(n.id, { x, y });
      rects.push({ x, y, w, h });
    }
  }

  // プルダウンの候補：そのノードの位置でスコープに入っている変数と、その変数を定義するノード
  const bindings = isObj(flow.bindings) ? flow.bindings : {};
  const scopes = isObj(flow.scopes) ? flow.scopes : {};
  const defNode = new Map();
  for (const n of nodes) for (const o of arr(n.outputs)) if (isObj(o) && typeof o.binding === 'string' && !defNode.has(o.binding)) defNode.set(o.binding, n.id);
  const optionsOf = (n) => arr(scopes[n.scope]).filter((id) => typeof id === 'string' && isObj(bindings[id])).map((id) => ({
    binding: id,
    name: str(bindings[id].name),
    type: str(bindings[id].type),
    kind: str(bindings[id].kind),
    node: defNode.get(id) || null,
  }));

  const placed = new Map();
  for (const n of nodes) {
    const d = drafts.get(n.id);
    const { x, y } = pos.get(n.id);
    const at = (p) => ({ ...p, x: x + p.x, y: y + p.y });
    const leftExec = d.left.find((p) => p.type === 'exec');
    placed.set(n.id, {
      id: n.id,
      kind: str(n.kind),
      pure: n.pure === true,
      header: d.header,
      label: str(n.label),
      line: Number.isInteger(n.line) ? n.line : 1,
      endLine: Number.isInteger(n.endLine) ? n.endLine : (Number.isInteger(n.line) ? n.line : 1),
      unreachable: n.unreachable === true,
      // 編集できる演算子と、文の削除（範囲は、図の外で、制御フローのノードから引く）
      edit: {
        operator: isObj(n.edit) && isObj(n.edit.operator) && Array.isArray(n.edit.operator.options) ? { text: str(n.edit.operator.text), options: n.edit.operator.options.map(str) } : null,
        remove: isObj(n.edit) && isObj(n.edit.remove),
        declKind: isObj(n.edit) && isObj(n.edit.declKind) && (n.edit.declKind.kind === 'const' || n.edit.declKind.kind === 'let')
          ? { kind: n.edit.declKind.kind, canConst: n.edit.declKind.canConst === true, reason: str(n.edit.declKind.reason), shared: n.edit.declKind.shared === true }
          : null,
      },
      x,
      y,
      width: d.width,
      height: d.height,
      inPin: leftExec ? { id: `${n.id}:in`, ...at(leftExec) } : null,
      outPins: d.right.filter((p) => p.type === 'exec').map((p) => ({ id: `${n.id}:out:${p.key}`, ...at(p) })),
      dataIn: (() => {
        const options = d.left.some((p) => p.type === 'data' && p.variable && !p.fieldOptions) ? optionsOf(n) : [];
        return d.left.filter((p) => p.type === 'data').map((p) => ({ id: `${n.id}:d:in:${p.slotId}`, ...at(p), dropdown: !!p.variable, editable: p.editable === true, ...(p.literal ? { literal: p.literal } : {}), ...(p.variable ? { variable: p.variable, options: p.fieldOptions || options } : {}) }));
      })(),
      dataOut: d.right.filter((p) => p.type === 'data').map((p) => ({ id: `${n.id}:d:out:${p.outId}`, ...at(p) })),
      bodyLines: d.bodyLines.map(at),
      rows: d.rows.map((r, i) => {
        const id = `${n.id}:row:${i}`;
        const pinId = r.slotId ? `${n.id}:d:in:${r.slotId}` : `${id}:${r.pin ? r.pin.side : ''}`;
        return { ...at(r), id, ...(r.pin ? { pin: { id: pinId, ...at(r.pin) } } : {}) };
      }),
    });
  }

  const wires = [];
  flowEdges.forEach((e, i) => {
    const from = placed.get(e.from);
    const to = placed.get(e.to);
    const key = `${str(e.kind) || 'next'}|${str(e.label)}`;
    const out = from.outPins.find((p) => p.id === `${from.id}:out:${key}`);
    if (!out || !to.inPin) return;
    const curve = wireCurve(out.x, out.y, to.inPin.x, to.inPin.y);
    wires.push({ id: `w${i}`, from: from.id, to: to.id, fromPin: out.id, toPin: to.inPin.id, kind: str(e.kind) || 'next', d: curve.d, points: curve.points });
  });

  // 変数の値の流れ（flow.dataWires）。ピンが表示されていない配線は、読み飛ばす
  const pins = new Map();
  for (const n of placed.values()) {
    for (const p of [...n.dataIn, ...n.dataOut]) pins.set(p.id, p);
    for (const r of n.rows) if (r.pin) pins.set(r.pin.id, r.pin);
  }
  let skipped = 0;
  arr(flow.dataWires).forEach((w, i) => {
    if (!isObj(w) || !isObj(w.from) || !isObj(w.to)) {
      skipped++;
      return;
    }
    const fromPin = `${str(w.from.node)}:d:out:${str(w.from.pin)}`;
    const toPin = `${str(w.to.node)}:d:in:${str(w.to.pin)}`;
    const out = pins.get(fromPin);
    const to = pins.get(toPin);
    if (!out || !to) {
      skipped++;
      return;
    }
    const curve = wireCurve(out.x, out.y, to.x, to.y, true);
    wires.push({ id: `dw${i}`, from: w.from.node, to: w.to.node, fromPin, toPin, kind: w.kind === 'read' ? 'read' : 'value', name: str(w.name), d: curve.d, points: curve.points });
  });
  if (skipped > 0) warnings.push({ type: 'layout-data', message: `表示できないピンへの変数の配線 ${skipped} 本は、表示しません` });

  const list = [...placed.values()];
  if (list.length === 0) return { ...empty, wires };
  const wirePoints = wires.flatMap((w) => w.points);
  const minX = Math.min(...list.map((n) => n.x), ...wirePoints.map((p) => p[0]));
  const minY = Math.min(...list.map((n) => n.y), ...wirePoints.map((p) => p[1]));
  const maxX = Math.max(...list.map((n) => n.x + n.width), ...wirePoints.map((p) => p[0]));
  const maxY = Math.max(...list.map((n) => n.y + n.height), ...wirePoints.map((p) => p[1]));
  return { nodes: list, wires, bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY }, warnings };
}
