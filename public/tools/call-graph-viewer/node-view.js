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
//   onEdit: 編集のとき、ノード上で値・演算子・削除を操作した（{ nodeId, type: 'literal' | 'operator' | 'remove', slotId?, kind?, value? }。書き換えは、呼び出し側が行う）
export function createNodeView(container, handlers = {}) {
  const { onSelect = () => {}, onEnter = () => {}, onBackground = () => {}, onPickVariable = () => {}, onPickOption = () => {}, onEdit = () => {} } = handlers;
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
  // 候補のメニュー（HTML）。items: [{ label, title?, current?, disabled?, onPick }]
  const openChoices = (headText, items, ev) => {
    menu.replaceChildren();
    const head = document.createElement('div');
    head.className = 'nv-menu-head';
    head.textContent = headText;
    menu.append(head);
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'nv-menu-item';
      if (it.current) b.classList.add('current');
      b.textContent = it.label;
      if (it.title) b.title = it.title;
      b.disabled = !!it.disabled;
      b.addEventListener('click', () => {
        closeMenu();
        it.onPick();
      });
      menu.append(b);
    }
    menu.hidden = false;
    const box = container.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(ev.clientX - box.left, box.width - 190))}px`;
    menu.style.top = `${Math.max(4, Math.min(ev.clientY - box.top + 8, box.height - 120))}px`;
  };
  const openMenu = (pin, ev) => {
    const nodeId = String(pin.id).split(':d:in:')[0];
    const slotId = String(pin.id).split(':d:in:')[1];
    const items = (pin.options || []).map((o) => {
      // 書き込み先は、const の変数に差し替えられない
      const readOnlyTarget = !!(pin.variable && pin.variable.write) && o.kind === 'const';
      const swappable = editing && pin.editable === true && !readOnlyTarget;
      return {
        label: `${o.name}${o.type ? `: ${o.type}` : ''}`,
        current: !!(pin.variable && o.binding === pin.variable.binding),
        title: editing
          ? (swappable ? (o.kind === 'field' ? 'このフィールドに差し替える' : 'この変数に差し替える') : readOnlyTarget ? 'const の変数には、代入できません' : 'この入力は、差し替えられません')
          : o.node ? (o.kind === 'field' ? 'この名前に代入するノードへ移動' : 'この変数を定義するノードへ移動') : (o.kind === 'field' ? 'この関数の中に、代入するノードがありません' : '定義するノードがありません'),
        disabled: editing ? !swappable : !o.node,
        onPick: () => {
          if (editing) onPickOption({ nodeId, slotId, option: o });
          else if (o.node) onPickVariable(o.node);
        },
      };
    });
    openChoices(editing ? '候補（選ぶと、ソースを書き換えます）' : '候補（選んでもソースは変わりません）', items, ev);
  };

  // ノード上のリテラルの編集。数値・文字列は、その場に入力欄を重ね、真偽値は、候補から選ぶ
  let editor = null;
  const closeEditor = () => {
    if (editor) editor.remove();
    editor = null;
  };
  const editLiteral = (nodeId, pin, anchor, ev) => {
    closeEditor();
    closeMenu();
    const lit = pin.literal;
    const slotId = String(pin.id).split(':d:in:')[1];
    const commit = (value) => onEdit({ nodeId, slotId, type: 'literal', kind: lit.kind, value });
    if (lit.kind === 'boolean') {
      openChoices('値', ['true', 'false'].map((v) => ({ label: v, current: v === lit.text, onPick: () => { if (v !== lit.text) commit(v); } })), ev);
      return;
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'nv-edit-input';
    input.value = lit.text;
    input.setAttribute('aria-label', lit.kind === 'string' ? '文字列の値' : '数値');
    const r = anchor.getBoundingClientRect();
    const box = container.getBoundingClientRect();
    input.style.left = `${r.left - box.left}px`;
    input.style.top = `${r.top - box.top}px`;
    input.style.width = `${Math.max(r.width, 90)}px`;
    input.style.height = `${Math.max(r.height, 22)}px`;
    let done = false;
    const finish = (apply) => {
      if (done) return;
      done = true;
      const v = input.value;
      if (editor === input) editor = null;
      input.remove();
      if (apply && v !== lit.text) commit(v);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      // 確定でフォーカスが移るので、キーの既定の動作（改行など）が、移った先に届かないようにする
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('pointerdown', (e) => e.stopPropagation());
    container.append(input);
    editor = input;
    input.focus();
    input.select();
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

  // const / let のトグル（編集モードのときだけ見える）。選んでいる側を強調する
  function drawKindToggle(g, n, r) {
    const dk = n.edit && n.edit.declKind;
    if (!dk) return;
    const toggle = el('g', { class: 'nv-kind', role: 'radiogroup', 'aria-label': `宣言の種類${dk.shared ? '（同じ宣言の変数すべて）' : ''}` });
    const W = 56;
    ['const', 'let'].forEach((kind, i) => {
      const on = dk.kind === kind;
      const blocked = kind === 'const' && !on && !dk.canConst;
      const seg = el('g', { class: `nv-kind-seg${on ? ' on' : ''}${blocked ? ' blocked' : ''}`, role: 'radio', 'aria-checked': String(on), 'aria-disabled': String(blocked), 'aria-label': kind });
      seg.append(el('title', {}, blocked ? dk.reason : on ? `今は ${kind}` : `${kind} に書き換えます${dk.shared ? '（同じ宣言の変数すべて）' : ''}`));
      seg.append(el('rect', { x: r.x + i * W, y: r.y - 9, width: W, height: 18, rx: 4 }));
      seg.append(el('text', { x: r.x + i * W + W / 2, y: r.y, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, kind));
      seg.addEventListener('click', (ev) => {
        if (!editing) return;
        ev.stopPropagation();
        if (!on) onEdit({ nodeId: n.id, type: 'declKind', value: kind });
      });
      toggle.append(seg);
    });
    g.append(toggle);
  }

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
    // 編集モードのとき、演算子をクリックして差し替え、×で文を削除する
    if (n.edit && n.edit.operator) {
      const hit = el('rect', { class: 'nv-op-hit', x: n.x + 6, y: n.y + 4, width: Math.min(n.width - 50, textWidth(n.header) + 10), height: HEADER_H - 8, rx: 4, role: 'button', 'aria-label': `演算子 ${n.edit.operator.text}（候補を開く）` });
      hit.addEventListener('click', (ev) => {
        if (!editing) return;
        ev.stopPropagation();
        select(n.id);
        onSelect(n.id);
        openChoices('演算子（選ぶと、ソースを書き換えます）', n.edit.operator.options.map((v) => ({ label: v, current: v === n.edit.operator.text, onPick: () => { if (v !== n.edit.operator.text) onEdit({ nodeId: n.id, type: 'operator', value: v }); } })), ev);
      });
      g.append(hit);
    }
    if (n.edit && n.edit.remove) {
      const del = el('g', { class: 'nv-del', role: 'button', 'aria-label': 'この文を削除' });
      del.append(el('circle', { cx: n.x + n.width - 40, cy: n.y + HEADER_H / 2, r: 8 }), el('text', { x: n.x + n.width - 40, y: n.y + HEADER_H / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central' }, '×'));
      del.addEventListener('click', (ev) => {
        if (!editing) return;
        ev.stopPropagation();
        onEdit({ nodeId: n.id, type: 'remove' });
      });
      g.append(del);
    }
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
      } else if (p.literal) {
        // 編集モードのとき、クリックで値を編集できる欄になる
        const field = el('g', { class: 'nv-lit', role: 'button', 'aria-label': `${p.label}（値を編集）` });
        const rect = el('rect', { class: 'nv-field nv-lit-field', x: p.x + 9, y: p.y - 9, width: Math.min(n.width - 18, textWidth(p.label) + 16), height: 18, rx: 4 });
        field.append(rect, el('text', { class: 'nv-pin-label in nv-lit-text', x: p.x + 14, y: p.y, 'dominant-baseline': 'central' }, p.label));
        field.addEventListener('click', (ev) => {
          if (!editing) return;
          ev.stopPropagation();
          select(n.id);
          onSelect(n.id);
          editLiteral(n.id, p, rect, ev);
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
      if (r.type === 'kind') {
        drawKindToggle(g, n, r);
        continue;
      }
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
    closeEditor();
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
    closeEditor();
    menu.remove();
    svg.remove();
  }

  return { render, select, fit, setReadsVisible, setEditing, destroy, svg, getSelected: () => selected };
}
