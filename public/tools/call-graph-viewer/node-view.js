// node-layout.js の結果を、ノードエディタ風の SVG として描く。パン・ズーム、選択、「中に入る」操作の通知を持つ。
// 色や線の太さは、ページの CSS（.nv-* のクラス）で決める
import { HEADER_H } from './node-layout.js';

const NS = 'http://www.w3.org/2000/svg';
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 3;
const MAX_FIT_ZOOM = 1.2;
const DOUBLE_CLICK_MS = 400;
const DRAG_THRESHOLD = 4;

// 全角の文字は、半角の約 1.7 倍の幅として、ラベルの欄の幅を見積もる
const textWidth = (t) => [...t].reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 11.5 : 6.6), 0);

function el(name, attrs = {}, text) {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (text !== undefined) e.textContent = text;
  return e;
}

// handlers: { onSelect(id), onEnter(id), onBackground(), onPickVariable(nodeId), onPickOption({ nodeId, slotId, option }) }
//   onPickVariable: 閲覧のとき、プルダウンの候補を選んだ（定義するノードへ移動する。ソースは書き換えない）
//   onPickOption: 編集のとき、プルダウンの候補を選んだ（その変数への差し替えを、呼び出し側が行う）
export function createNodeView(container, handlers = {}) {
  const { onSelect = () => {}, onEnter = () => {}, onBackground = () => {}, onPickVariable = () => {}, onPickOption = () => {} } = handlers;
  let editing = false;

  const svg = el('svg', { class: 'nv', role: 'group' });
  const pattern = el('pattern', { id: 'nv-grid', width: 24, height: 24, patternUnits: 'userSpaceOnUse' });
  pattern.append(el('path', { d: 'M 24 0 L 0 0 0 24', class: 'nv-grid-line', fill: 'none' }));
  svg.append(el('defs'), el('rect', { class: 'nv-bg', width: '100%', height: '100%', fill: 'url(#nv-grid)' }));
  svg.firstChild.append(pattern);
  const viewport = el('g', { class: 'nv-viewport' });
  const dataWiresG = el('g');
  const wiresG = el('g');
  const nodesG = el('g');
  viewport.append(dataWiresG, wiresG, nodesG);
  svg.append(viewport);
  container.replaceChildren(svg);

  // プルダウンの候補のメニュー（HTML）。選んでもソースは変わらず、その変数を定義するノードへ移動する
  const menu = document.createElement('div');
  menu.className = 'nv-menu';
  menu.hidden = true;
  container.append(menu);
  const closeMenu = () => {
    menu.hidden = true;
    menu.replaceChildren();
  };
  const openMenu = (pin, ev) => {
    menu.replaceChildren();
    const head = document.createElement('div');
    head.className = 'nv-menu-head';
    head.textContent = editing ? '候補（選ぶと、ソースを書き換えます）' : '候補（選んでもソースは変わりません）';
    menu.append(head);
    for (const o of pin.options || []) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nv-menu-item';
      if (pin.variable && o.binding === pin.variable.binding) b.classList.add('current');
      b.textContent = `${o.name}${o.type ? `: ${o.type}` : ''}`;
      const swappable = editing && o.kind !== 'field' && pin.editable === true;
      b.title = editing
        ? (swappable ? 'この変数に差し替える' : 'この入力は、差し替えられません')
        : o.node ? (o.kind === 'field' ? 'この名前に代入するノードへ移動' : 'この変数を定義するノードへ移動') : (o.kind === 'field' ? 'この関数の中に、代入するノードがありません' : '定義するノードがありません');
      b.disabled = editing ? !swappable : !o.node;
      b.addEventListener('click', () => {
        closeMenu();
        if (editing) onPickOption({ nodeId: String(pin.id).split(':d:in:')[0], slotId: String(pin.id).split(':d:in:')[1], option: o });
        else if (o.node) onPickVariable(o.node);
      });
      menu.append(b);
    }
    menu.hidden = false;
    const box = container.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(ev.clientX - box.left, box.width - 190))}px`;
    menu.style.top = `${Math.max(4, Math.min(ev.clientY - box.top + 8, box.height - 120))}px`;
  };
  const onDocPointerDown = (ev) => {
    if (!menu.hidden && !menu.contains(ev.target)) closeMenu();
  };
  const onDocKey = (ev) => {
    if (ev.key === 'Escape' && !menu.hidden) {
      closeMenu();
      ev.stopPropagation();
    }
  };
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onDocKey, true);

  let model = null;
  let selected = null;
  const nodeEls = new Map();
  let wireEls = [];

  // --- 表示位置（パン・ズーム）---
  let k = 1;
  let tx = 0;
  let ty = 0;
  const apply = () => {
    viewport.setAttribute('transform', `translate(${tx} ${ty}) scale(${k})`);
    pattern.setAttribute('patternTransform', `translate(${tx} ${ty}) scale(${k})`);
  };
  const local = (clientX, clientY) => {
    const r = svg.getBoundingClientRect();
    return { x: clientX - r.left, y: clientY - r.top };
  };
  const zoomAt = (x, y, factor) => {
    const nk = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k * factor));
    const f = nk / k;
    tx = x - (x - tx) * f;
    ty = y - (y - ty) * f;
    k = nk;
    apply();
  };

  function fit() {
    const b = model && model.bounds;
    if (!b || !(b.width > 0) || !(b.height > 0)) return;
    const r = svg.getBoundingClientRect();
    const w = r.width || 800;
    const h = r.height || 500;
    const margin = 24;
    k = Math.max(MIN_ZOOM, Math.min((w - 2 * margin) / b.width, (h - 2 * margin) / b.height, MAX_FIT_ZOOM));
    tx = (w - b.width * k) / 2 - b.x * k;
    ty = (h - b.height * k) / 2 - b.y * k;
    apply();
  }

  const pointers = new Map();
  let panned = false;
  let downAt = null;
  const onWheel = (ev) => {
    ev.preventDefault();
    const p = local(ev.clientX, ev.clientY);
    closeMenu();
    zoomAt(p.x, p.y, Math.exp(-ev.deltaY * 0.0015));
  };
  const onDown = (ev) => {
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.size === 1) {
      panned = false;
      downAt = { x: ev.clientX, y: ev.clientY };
    }
  };
  // ポインタをキャプチャすると、ノードの click が届かなくなるので、window で移動を受ける
  const onMove = (ev) => {
    const prev = pointers.get(ev.pointerId);
    if (!prev) return;
    const cur = { x: ev.clientX, y: ev.clientY };
    if (pointers.size === 1) {
      if (!panned && Math.hypot(cur.x - downAt.x, cur.y - downAt.y) > DRAG_THRESHOLD) panned = true;
      if (panned) {
        tx += cur.x - prev.x;
        ty += cur.y - prev.y;
        apply();
      }
    } else if (pointers.size === 2) {
      const other = [...pointers.entries()].find(([id]) => id !== ev.pointerId)[1];
      const before = Math.hypot(prev.x - other.x, prev.y - other.y);
      const after = Math.hypot(cur.x - other.x, cur.y - other.y);
      const c = local((cur.x + other.x) / 2, (cur.y + other.y) / 2);
      tx += (cur.x - prev.x) / 2;
      ty += (cur.y - prev.y) / 2;
      if (before > 0 && after > 0) zoomAt(c.x, c.y, after / before);
      panned = true;
    }
    pointers.set(ev.pointerId, cur);
  };
  const onUp = (ev) => pointers.delete(ev.pointerId);
  svg.addEventListener('wheel', onWheel, { passive: false });
  svg.addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);

  // --- 選択 ---
  function select(id) {
    selected = id;
    svg.classList.toggle('has-sel', id !== null);
    const near = new Set(id === null ? [] : [id]);
    for (const w of wireEls) {
      const hl = id !== null && (w.from === id || w.to === id);
      w.el.classList.toggle('hl', hl);
      if (hl) {
        near.add(w.from);
        near.add(w.to);
      }
    }
    for (const [nid, g] of nodeEls) {
      g.classList.toggle('selected', nid === id);
      g.classList.toggle('near', near.has(nid));
    }
  }

  let lastClick = { id: null, at: 0 };
  const clickNode = (id) => {
    if (panned) return;
    const now = performance.now();
    if (lastClick.id === id && now - lastClick.at < DOUBLE_CLICK_MS) {
      lastClick = { id: null, at: 0 };
      onEnter(id);
      return;
    }
    lastClick = { id, at: now };
    select(id);
    onSelect(id);
  };
  svg.addEventListener('click', (ev) => {
    if (panned || ev.target.closest('.nv-node')) return;
    select(null);
    onBackground();
  });

  // --- 描画 ---
  const arrow = (p, cls) => el('polygon', { class: `nv-pin exec ${cls || ''}`, points: `${p.x - 6},${p.y - 6} ${p.x + 5},${p.y} ${p.x - 6},${p.y + 6}` });
  const dot = (p, side) => el('circle', { class: `nv-pin data ${side || ''}`, cx: p.x, cy: p.y, r: 4 });

  function drawNode(n) {
    const g = el('g', {
      class: `nv-node kind-${n.kind}${n.unreachable ? ' unreach' : ''}`,
      tabindex: 0,
      role: 'button',
      'aria-label': `${n.header} ${n.bodyLines.map((l) => l.text).join(' ')}（${n.line}行目）`,
    });
    g.append(el('rect', { class: 'nv-card', x: n.x, y: n.y, width: n.width, height: n.height, rx: 7 }));
    g.append(el('rect', { class: 'nv-head', x: n.x, y: n.y, width: n.width, height: HEADER_H, rx: 7 }));
    g.append(el('rect', { class: 'nv-head', x: n.x, y: n.y + HEADER_H - 7, width: n.width, height: 7 }));
    g.append(el('text', { class: 'nv-head-text', x: n.x + 10, y: n.y + HEADER_H / 2, 'dominant-baseline': 'central' }, n.header));
    g.append(el('text', { class: 'nv-line', x: n.x + n.width - 10, y: n.y + HEADER_H / 2, 'text-anchor': 'end', 'dominant-baseline': 'central' }, `L${n.line}`));
    if (n.inPin) g.append(arrow(n.inPin));
    for (const p of n.outPins) {
      g.append(arrow(p));
      if (p.label) g.append(el('text', { class: 'nv-pin-label', x: p.x - 12, y: p.y, 'text-anchor': 'end', 'dominant-baseline': 'central' }, p.label));
    }
    // データの入力（左）と出力（右）。出力は、定義する変数
    for (const p of n.dataIn) {
      g.append(dot(p, 'in'));
      if (p.dropdown) {
        const field = el('g', { class: 'nv-dropdown', role: 'button', 'aria-label': `${p.label}（候補を開く）` });
        field.append(el('rect', { class: 'nv-field', x: p.x + 9, y: p.y - 9, width: Math.min(n.width - 18, textWidth(p.label) + 16), height: 18, rx: 4 }));
        field.append(el('text', { class: 'nv-pin-label in nv-field-text', x: p.x + 14, y: p.y, 'dominant-baseline': 'central' }, p.label));
        field.addEventListener('click', (ev) => {
          ev.stopPropagation();
          select(n.id);
          onSelect(n.id);
          openMenu(p, ev);
        });
        g.append(field);
      } else {
        g.append(el('text', { class: 'nv-pin-label in', x: p.x + 12, y: p.y, 'dominant-baseline': 'central' }, p.label));
      }
    }
    for (const p of n.dataOut) {
      g.append(dot(p, 'out'));
      g.append(el('text', { class: 'nv-pin-label out', x: p.x - 12, y: p.y, 'text-anchor': 'end', 'dominant-baseline': 'central' }, p.label));
    }
    for (const l of n.bodyLines) g.append(el('text', { class: 'nv-code', x: l.x, y: l.y }, l.text));
    for (const r of n.rows) {
      g.append(el('text', { class: `nv-row nv-${r.type}`, x: r.x, y: r.y, 'dominant-baseline': 'central' }, r.text));
      if (r.pin) g.append(dot(r.pin, r.pin.side));
    }
    g.addEventListener('click', () => clickNode(n.id));
    g.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      ev.preventDefault();
      if (ev.shiftKey) {
        onEnter(n.id);
        return;
      }
      select(n.id);
      onSelect(n.id);
    });
    return g;
  }

  function render(next) {
    model = next;
    dataWiresG.replaceChildren();
    wiresG.replaceChildren();
    nodesG.replaceChildren();
    nodeEls.clear();
    wireEls = [];
    for (const w of next.wires) {
      const isData = w.kind === 'value' || w.kind === 'read';
      const path = el('path', { class: `nv-wire wire-${w.kind}`, d: w.d });
      if (isData && w.name) path.append(el('title', {}, w.name));
      (isData ? dataWiresG : wiresG).append(path);
      wireEls.push({ el: path, from: w.from, to: w.to });
    }
    for (const n of next.nodes) {
      const g = drawNode(n);
      nodesG.append(g);
      nodeEls.set(n.id, g);
    }
    selected = null;
    closeMenu();
    svg.classList.remove('has-sel');
    fit();
  }

  // 変数の定義元の配線（kind: read）を、常に表示するか。表示しないときも、選んだノードの配線は表示する
  // 編集のとき、プルダウンは、移動ではなく差し替えになる
  function setEditing(on) {
    editing = !!on;
    svg.classList.toggle('nv-editing', editing);
    closeMenu();
  }

  function setReadsVisible(visible) {
    svg.classList.toggle('nv-show-reads', !!visible);
  }

  function destroy() {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onDocKey, true);
    menu.remove();
    svg.remove();
  }

  return { render, select, fit, setReadsVisible, setEditing, destroy, svg, getSelected: () => selected };
}
