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

const HEADERS = { start: '開始', end: '終了', stmt: '文', branch: '分岐', loop: 'ループ', jump: '移動', try: 'try', catch: 'catch', finally: 'finally', case: 'case', nested: '関数' };
const EDGE_RANK = { true: 0, false: 1, next: 2, fallthrough: 3, loop: 4, exception: 5 };

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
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
export function wireCurve(x1, y1, x2, y2) {
  if (![x1, y1, x2, y2].every(finite)) return { d: '', points: [] };
  const back = x2 < x1 + 20;
  const dx = back ? 70 + Math.abs(x1 - x2) / 6 : Math.max(40, (x2 - x1) / 2);
  const dy = back ? 90 + Math.abs(y2 - y1) / 2 : 0;
  const points = [[x1, y1], [x1 + dx, y1 + dy], [x2 - dx, y2 + dy], [x2, y2]].map(([x, y]) => [round(x), round(y)]);
  const [p0, p1, p2, p3] = points;
  return { d: `M ${p0[0]} ${p0[1]} C ${p1[0]} ${p1[1]}, ${p2[0]} ${p2[1]}, ${p3[0]} ${p3[1]}`, points };
}

export const wirePath = (x1, y1, x2, y2) => wireCurve(x1, y1, x2, y2).d;

function headerOf(node) {
  const label = str(node.label);
  if (node.kind === 'branch') return label.startsWith('switch') ? 'switch' : 'if';
  if (node.kind === 'loop' || node.kind === 'jump') {
    const word = label.match(/^[A-Za-z]+/);
    if (word) return word[0];
  }
  return HEADERS[node.kind] || '文';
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

// ノードの中身（座標は、ノードの左上を原点とする）を作る
function draft(node, groups) {
  const header = headerOf(node);
  const label = str(node.label);
  const hasBody = node.kind !== 'start' && node.kind !== 'end' && label !== '' && label !== header;
  const bodyLines = hasBody ? wrapText(label, BODY_WRAP, MAX_BODY_LINES) : [];
  const calls = (Array.isArray(node.calls) ? node.calls : []).filter((c) => c && typeof c === 'object');
  const nested = (Array.isArray(node.nested) ? node.nested : []).filter((c) => c && typeof c === 'object');
  const rows = [];
  for (const c of calls.slice(0, MAX_CALL_ROWS)) {
    rows.push({ type: 'call', text: str(c.text) });
    const args = Array.isArray(c.args) ? c.args.filter((a) => typeof a === 'string') : [];
    for (const a of args.slice(0, MAX_ARG_ROWS)) rows.push({ type: 'arg', text: a });
    const more = Math.max(0, (Number.isInteger(c.argsMore) ? c.argsMore : 0) + Math.max(0, args.length - MAX_ARG_ROWS));
    if (more > 0) rows.push({ type: 'more', text: `ほか ${more} 件の引数` });
  }
  const callsMore = Math.max(0, (Number.isInteger(node.callsMore) ? node.callsMore : 0) + Math.max(0, calls.length - MAX_CALL_ROWS));
  if (callsMore > 0) rows.push({ type: 'more', text: `ほか ${callsMore} 件の呼び出し` });
  for (const n of nested.slice(0, MAX_CALL_ROWS)) rows.push({ type: 'nested', text: str(n.label) });

  const pinRows = Math.max(1, groups.length);
  let w = header.length * CHAR_W * 1.1 + 2 * PAD + 24;
  for (const l of bodyLines) w = Math.max(w, l.length * CHAR_W + 2 * PAD);
  for (const r of rows) w = Math.max(w, r.text.length * CHAR_W + 2 * PAD + (r.type === 'arg' ? 14 : 24));
  for (const g of groups) w = Math.max(w, g.label.length * CHAR_W + 2 * PAD + 30);
  const width = Math.min(MAX_W, Math.max(MIN_W, Math.ceil(w)));

  let y = HEADER_H;
  const inPin = node.kind === 'start' ? null : { x: 0, y: y + ROW_H / 2 };
  const outPins = groups.map((g, i) => ({ key: g.key, kind: g.kind, label: g.label, x: width, y: y + ROW_H * (i + 0.5) }));
  y += pinRows * ROW_H;
  const body = bodyLines.map((text, i) => ({ text, x: PAD, y: y + 4 + LINE_H * (i + 0.8) }));
  if (bodyLines.length > 0) y += 8 + LINE_H * bodyLines.length;
  const placed = rows.map((r) => {
    const out = { ...r, x: r.type === 'arg' ? PAD + 6 : PAD, y: y + ROW_H * 0.5 };
    if (r.type === 'call') out.pin = { side: 'out', x: width, y: out.y };
    if (r.type === 'arg') out.pin = { side: 'in', x: 0, y: out.y };
    y += ROW_H;
    return out;
  });
  return { header, width, height: Math.ceil(y + 6), inPin, outPins, bodyLines: body, rows: placed };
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

  const drafts = new Map();
  for (const n of nodes) drafts.set(n.id, draft(n, outGroups(edges.filter((e) => e.from === n.id))));
  const items = nodes.map((n) => ({ id: n.id, width: drafts.get(n.id).width, height: drafts.get(n.id).height }));
  const links = edges.map((e) => ({ from: e.from, to: e.to }));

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

  const placed = new Map();
  for (const n of nodes) {
    const d = drafts.get(n.id);
    const { x, y } = pos.get(n.id);
    const at = (p) => ({ ...p, x: x + p.x, y: y + p.y });
    placed.set(n.id, {
      id: n.id,
      kind: str(n.kind),
      header: d.header,
      line: Number.isInteger(n.line) ? n.line : 1,
      endLine: Number.isInteger(n.endLine) ? n.endLine : (Number.isInteger(n.line) ? n.line : 1),
      unreachable: n.unreachable === true,
      x,
      y,
      width: d.width,
      height: d.height,
      inPin: d.inPin ? { id: `${n.id}:in`, ...at(d.inPin) } : null,
      outPins: d.outPins.map((p) => ({ id: `${n.id}:out:${p.key}`, ...at(p) })),
      bodyLines: d.bodyLines.map(at),
      rows: d.rows.map((r, i) => ({ ...at(r), id: `${n.id}:row:${i}`, ...(r.pin ? { pin: { id: `${n.id}:row:${i}:${r.pin.side}`, ...at(r.pin) } } : {}) })),
    });
  }

  const wires = [];
  edges.forEach((e, i) => {
    const from = placed.get(e.from);
    const to = placed.get(e.to);
    const key = `${str(e.kind) || 'next'}|${str(e.label)}`;
    const out = from.outPins.find((p) => p.id === `${from.id}:out:${key}`);
    if (!out || !to.inPin) return;
    const curve = wireCurve(out.x, out.y, to.inPin.x, to.inPin.y);
    wires.push({ id: `w${i}`, from: from.id, to: to.id, fromPin: out.id, toPin: to.inPin.id, kind: str(e.kind) || 'next', d: curve.d, points: curve.points });
  });

  const list = [...placed.values()];
  if (list.length === 0) return { ...empty, wires };
  const wirePoints = wires.flatMap((w) => w.points);
  const minX = Math.min(...list.map((n) => n.x), ...wirePoints.map((p) => p[0]));
  const minY = Math.min(...list.map((n) => n.y), ...wirePoints.map((p) => p[1]));
  const maxX = Math.max(...list.map((n) => n.x + n.width), ...wirePoints.map((p) => p[0]));
  const maxY = Math.max(...list.map((n) => n.y + n.height), ...wirePoints.map((p) => p[1]));
  return { nodes: list, wires, bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY }, warnings };
}
