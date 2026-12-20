// A whiteboard (.canvas file): an endless board of note cards, text blocks, images and freehand
// strokes, with arrows between them. One Yjs doc per board: "nodes" and "edges", each a map of
// id -> Y.Map, so two devices moving different things merge like two people typing in a note.
// The Rust side mirrors the board to disk in Obsidian's .canvas JSON shape (see vault.rs content()).
import * as Y from 'yjs';

export const COLORS = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#0090ff', '#8e4ec6'];
const GRID = 20;
const newId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const snap = (v) => Math.round(v / GRID) * GRID;

// Arrows join the middle of a side of each box, like Obsidian's fromSide/toSide.
const SIDES = { top: [0.5, 0, 0, -1], right: [1, 0.5, 1, 0], bottom: [0.5, 1, 0, 1], left: [0, 0.5, -1, 0] };

/** The middle of one side of a box, with the direction pointing out of it. */
export function sidePoint(n, side) {
  const [fx, fy, dx, dy] = SIDES[side];
  return { x: n.x + n.width * fx, y: n.y + n.height * fy, dx, dy };
}

/** The side of box `a` that faces box `b`; for arrows saved without sides. */
export function sideToward(a, b) {
  const dx = b.x + b.width / 2 - (a.x + a.width / 2), dy = b.y + b.height / 2 - (a.y + a.height / 2);
  return Math.abs(dx) * a.height >= Math.abs(dy) * a.width ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'bottom' : 'top');
}

/** The side of box `n` nearest to a point. */
export const nearestSide = (n, x, y) => Object.keys(SIDES).map((s) => [s, sidePoint(n, s)]).sort(([, a], [, b]) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0][0];

/** A curved arrow from p to q: a cubic curve that leaves and enters straight out of each side. */
export function curve(p, q) {
  const k = Math.max(40, Math.hypot(q.x - p.x, q.y - p.y) / 2.5);
  const c1 = { x: p.x + p.dx * k, y: p.y + p.dy * k }, c2 = { x: q.x + q.dx * k, y: q.y + q.dy * k };
  const mid = { x: (p.x + 3 * c1.x + 3 * c2.x + q.x) / 8, y: (p.y + 3 * c1.y + 3 * c2.y + q.y) / 8 };
  return { d: `M${p.x} ${p.y}C${c1.x} ${c1.y} ${c2.x} ${c2.y} ${q.x} ${q.y}`, mid };
}

/** A drawn line kept relative to its own box, so moving it only changes x and y. */
export function strokeNode(points, color, size) {
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { type: 'stroke', x, y, width: Math.max(1, Math.max(...xs) - x), height: Math.max(1, Math.max(...ys) - y), points: points.map(([px, py]) => [px - x, py - y]), color, size };
}
const pathOf = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');

const TOOLS = [
  ['select', 'Select and move (V)', 'M7 2l12 11.2-5.8.5 3.3 7.3-2.2 1-3.2-7.4L7 19z'],
  ['text', 'Text block (T)', 'M5 4v3h5.5v12h3V7H19V4z'],
  ['draw', 'Draw (D)', 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z'],
  ['arrow', 'Arrow between two items (A)', 'M16.01 11H4v2h12.01v3L20 12l-3.99-4z'],
];
const ICO = (d) => `<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="${d}"/></svg>`;
const NOTE = 'M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z';
const IMAGE = 'M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z';
const FIT = 'M3 5v4h2V5h4V3H5c-1.1 0-2 .9-2 2zm2 10H3v4c0 1.1.9 2 2 2h4v-2H5v-4zm14 4h-4v2h4c1.1 0 2-.9 2-2v-4h-2v4zm0-16h-4v2h4v4h2V5c0-1.1-.9-2-2-2z';
const BIN = 'M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z';

/**
 * Draw the board into `el`. `ui` brings what lives in main.js: files() (id, path), openNote(id),
 * noteText(id) -> Promise<string>, markdown(text) -> safe HTML, loadImage(path) -> Promise<url>, pickNote() -> Promise<id>,
 * pickImage() -> Promise<path>, and `key` for remembering where the view was.
 */
export function mountBoard(el, ydoc, ui) {
  const nodes = ydoc.getMap('nodes'), edges = ydoc.getMap('edges');
  const undo = new Y.UndoManager([nodes, edges], { captureTimeout: 0 });
  let view = { x: 40, y: 40, z: 1, ...JSON.parse(localStorage.getItem(ui.key) || '{}') };
  let tool = 'select', color = '', editing = null, frame;
  const sel = new Set();
  const snippets = new Map();
  el.innerHTML = `<div class="bd"><div class="bd-bar">
      <div class="seg bd-tools">${TOOLS.map(([k, t, d]) => `<button data-tool="${k}" title="${t}" aria-label="${t}">${ICO(d)}</button>`).join('')}</div>
      <button class="icon" data-add="note" title="Add a note card" aria-label="Add a note card">${ICO(NOTE)}</button>
      <button class="icon" data-add="image" title="Add an image" aria-label="Add an image">${ICO(IMAGE)}</button>
      <div class="bd-colors">${['', ...COLORS].map((c) => `<button class="cal-sw" data-c="${c}" title="${c || 'No color'}" aria-label="${c || 'No color'}" style="${c ? `background:${c}` : ''}"></button>`).join('')}</div>
      <button class="icon bd-del" title="Delete selected (Del)" aria-label="Delete selected">${ICO(BIN)}</button>
      <span class="bd-gap"></span>
      <button class="icon" data-fit title="Show everything" aria-label="Show everything">${ICO(FIT)}</button>
      <span class="muted bd-zoom"></span>
    </div><div class="bd-view"><div class="bd-world"><svg class="bd-ink" width="1" height="1"><g class="bd-strokes"></g><g class="bd-edges"></g><path class="bd-rubber" hidden/></svg><div class="bd-nodes"></div></div><div class="bd-marquee" hidden></div></div></div>`;
  const q = (s) => el.querySelector(s);
  const pane = q('.bd-view'), world = q('.bd-world');

  // ---------- drawing ----------
  const applyView = () => {
    world.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.z})`;
    pane.style.backgroundSize = `${GRID * view.z}px ${GRID * view.z}px`;
    pane.style.backgroundPosition = `${view.x}px ${view.y}px`;
    q('.bd-zoom').textContent = `${Math.round(view.z * 100)}%`;
    localStorage.setItem(ui.key, JSON.stringify(view));
  };
  const all = () => [...nodes.entries()].map(([id, m]) => ({ id, ...m.toJSON() }));
  function nodeHtml(n) {
    const style = `left:${n.x}px;top:${n.y}px;width:${n.width}px;height:${n.height}px${n.color ? `;--bd:${esc(n.color)}` : ''}`;
    const cls = `bd-node bd-${n.type}${sel.has(n.id) ? ' sel' : ''}${n.color ? ' colored' : ''}`;
    let body = '';
    if (n.type === 'text') body = `<div class="bd-text bd-md">${ui.markdown(n.text || '')}</div>`;
    else if (n.type === 'note') {
      const f = ui.files().find((x) => x.id === n.noteId);
      body = f ? `<div class="bd-card-head">${ICO(NOTE)}<b>${esc(f.path.split('/').pop().replace(/\.md$/, ''))}</b></div><div class="bd-card-body bd-md" data-note="${esc(n.noteId)}">${ui.markdown(snippets.get(n.noteId) ?? '')}</div>` : '<div class="bd-card-head muted">This note was deleted</div>';
    } else if (n.type === 'file') body = `<img data-path="${esc(n.file)}" alt="${esc(n.file)}" draggable="false">`;
    const ports = Object.keys(SIDES).map((side) => `<i class="bd-port" data-side="${side}"></i>`).join('');
    return `<div class="${cls}" data-id="${esc(n.id)}" style="${style}"><div class="bd-body">${body}</div>${ports}${sel.has(n.id) && sel.size === 1 ? '<i class="bd-resize"></i>' : ''}</div>`;
  }
  function draw() {
    // a redraw would replace the text box being typed in; its blur redraws
    if (editing) return;
    const list = all(), byId = new Map(list.map((n) => [n.id, n]));
    q('.bd-nodes').innerHTML = list.filter((n) => n.type !== 'stroke').map(nodeHtml).join('');
    q('.bd-strokes').innerHTML = list.filter((n) => n.type === 'stroke').map((n) =>
      `<path class="bd-stroke${sel.has(n.id) ? ' sel' : ''}" data-id="${esc(n.id)}" transform="translate(${n.x} ${n.y})" d="${pathOf(n.points || [])}" style="stroke:${esc(n.color || 'var(--fg)')};stroke-width:${n.size || 3}"/>`).join('');
    q('.bd-edges').innerHTML = [...edges.entries()].map(([id, m]) => {
      const e = m.toJSON(), a = byId.get(e.from), b = byId.get(e.to);
      if (!a || !b) return '';
      const p = sidePoint(a, e.fromSide || sideToward(a, b)), t = sidePoint(b, e.toSide || sideToward(b, a)), c = esc(e.color || 'var(--muted)');
      // the curve stops at the base of the head, which is drawn here rather than as an SVG marker WebKit cannot colour
      const q = { ...t, x: t.x + t.dx * 11, y: t.y + t.dy * 11 }, { d, mid } = curve(p, q);
      const head = `${t.x},${t.y} ${q.x - t.dy * 6},${q.y + t.dx * 6} ${q.x + t.dy * 6},${q.y - t.dx * 6}`;
      return `<g class="bd-edge${sel.has(id) ? ' sel' : ''}" data-edge="${esc(id)}"><path class="bd-hit" d="${d}"/><path class="bd-line" d="${d}" style="stroke:${c}"/><polygon points="${head}" style="fill:${c}"/>${e.label ? `<text x="${mid.x}" y="${mid.y - 6}">${esc(e.label)}</text>` : ''}</g>`;
    }).join('');
    for (const img of el.querySelectorAll('img[data-path]')) ui.loadImage(img.dataset.path).then((u) => { if (u) img.src = u; });
    // a card shows the start of its note, read once per board
    for (const b of el.querySelectorAll('[data-note]')) {
      const id = b.dataset.note;
      if (!snippets.has(id)) { snippets.set(id, ''); ui.noteText(id).then((t) => { snippets.set(id, t.slice(0, 3000)); schedule(); }).catch(() => {}); }
    }
    q('.bd-del').disabled = !sel.size;
  }
  const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(draw); };

  // ---------- editing the doc ----------
  const add = (fields) => { const id = newId(); nodes.set(id, new Y.Map(Object.entries(fields))); return id; };
  const center = () => { const r = pane.getBoundingClientRect(); return toWorld(r.left + r.width / 2, r.top + r.height / 2); };
  const toWorld = (cx, cy) => { const r = pane.getBoundingClientRect(); return { x: (cx - r.left - view.x) / view.z, y: (cy - r.top - view.y) / view.z }; };
  const remove = () => {
    if (!sel.size) return;
    ydoc.transact(() => {
      for (const id of sel) { nodes.delete(id); edges.delete(id); }
      for (const [id, e] of [...edges.entries()]) if (!nodes.has(e.get('from')) || !nodes.has(e.get('to'))) edges.delete(id);
    });
    sel.clear(); schedule();
  };
  const select = (ids, keep = false) => { if (!keep) sel.clear(); for (const i of ids) sel.add(i); schedule(); };
  function editText(id) {
    const m = nodes.get(id), box = el.querySelector(`.bd-node[data-id="${CSS.escape(id)}"]`);
    if (!m || !box) return;
    editing = id;
    const ta = Object.assign(document.createElement('textarea'), { className: 'bd-edit', value: m.get('text') || '' });
    box.replaceChildren(ta);
    ta.focus();
    ta.onpointerdown = (e) => e.stopPropagation();
    ta.onkeydown = (e) => { if (e.key === 'Escape') ta.blur(); e.stopPropagation(); };
    ta.onblur = () => {
      editing = null;
      // the block grows to fit what was typed
      if (!ta.value.trim()) nodes.delete(id);
      else ydoc.transact(() => { if (ta.value !== m.get('text')) m.set('text', ta.value); const h = Math.ceil((ta.scrollHeight + 4) / GRID) * GRID; if (h > m.get('height')) m.set('height', h); });
      schedule();
    };
  }

  // ---------- pointers ----------
  const pointers = new Map();
  let gesture = null;
  pane.addEventListener('pointerdown', (e) => {
    if (editing || e.button > 0) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { pane.setPointerCapture(e.pointerId); } catch {}
    if (pointers.size === 2) { gesture = { kind: 'pinch', ...pinchState() }; return; }
    const p = toWorld(e.clientX, e.clientY);
    const nodeEl = e.target.closest('.bd-node, .bd-stroke'), id = nodeEl?.dataset.id, edgeId = e.target.closest('[data-edge]')?.dataset.edge;
    // a dot on a box's side: drag from it to another box to join them
    const port = e.target.closest('.bd-port');
    if (port && id) { gesture = { kind: 'link', from: id, side: port.dataset.side }; pane.classList.add('linking'); return; }
    if (tool === 'draw' && !id) { gesture = { kind: 'draw', points: [[p.x, p.y]] }; return; }
    if (tool === 'arrow') { if (id) gesture = { kind: 'arrow', from: id, p }; return; }
    if (tool === 'text' && !id) {
      const nid = add({ type: 'text', text: '', x: snap(p.x), y: snap(p.y), width: 240, height: 80, ...(color && { color }) });
      setTool('select'); select([nid]); draw(); editText(nid); return;
    }
    if (edgeId) { select([edgeId], e.shiftKey); return; }
    if (id) {
      if (e.shiftKey) { sel.has(id) ? sel.delete(id) : sel.add(id); schedule(); return; }
      if (!sel.has(id)) select([id]);
      const resize = e.target.classList.contains('bd-resize');
      const start = new Map([...sel].filter((i) => nodes.has(i)).map((i) => [i, { x: nodes.get(i).get('x'), y: nodes.get(i).get('y'), w: nodes.get(i).get('width'), h: nodes.get(i).get('height') }]));
      gesture = { kind: resize ? 'resize' : 'move', id, start, from: p, moved: false };
      return;
    }
    gesture = e.shiftKey ? { kind: 'marquee', from: p } : { kind: 'pan', x: e.clientX, y: e.clientY, view: { ...view } };
    if (!e.shiftKey && sel.size) { sel.clear(); schedule(); }
  });
  const pinchState = () => {
    const [a, b] = [...pointers.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, view: { ...view } };
  };
  const zoomAt = (cx, cy, z, base = view) => {
    const r = pane.getBoundingClientRect(), nz = Math.min(4, Math.max(0.15, z));
    const wx = (cx - r.left - base.x) / base.z, wy = (cy - r.top - base.y) / base.z;
    view = { x: cx - r.left - wx * nz, y: cy - r.top - wy * nz, z: nz };
    applyView();
  };
  pane.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture;
    if (!g) return;
    const p = toWorld(e.clientX, e.clientY);
    if (g.kind === 'pinch' && pointers.size === 2) {
      // two fingers: follow their midpoint and zoom by how far apart they moved
      const now = pinchState();
      view = { ...g.view, x: g.view.x + now.mx - g.mx, y: g.view.y + now.my - g.my };
      zoomAt(now.mx, now.my, g.view.z * (now.d / g.d), view);
    } else if (g.kind === 'pan') {
      view = { ...g.view, x: g.view.x + e.clientX - g.x, y: g.view.y + e.clientY - g.y };
      applyView();
    } else if (g.kind === 'draw') {
      const last = g.points[g.points.length - 1];
      if (Math.hypot(p.x - last[0], p.y - last[1]) * view.z < 2) return;
      g.points.push([p.x, p.y]);
      q('.bd-rubber').hidden = true;
      let live = q('.bd-live');
      if (!live) { live = document.createElementNS('http://www.w3.org/2000/svg', 'path'); live.classList.add('bd-stroke', 'bd-live'); q('.bd-strokes').append(live); }
      live.setAttribute('d', pathOf(g.points)); live.style.stroke = color || 'var(--fg)'; live.style.strokeWidth = 3;
    } else if (g.kind === 'arrow' || g.kind === 'link') {
      const l = q('.bd-rubber'), n = nodes.get(g.from)?.toJSON();
      l.hidden = false;
      l.setAttribute('d', g.kind === 'link' && n ? curve(sidePoint(n, g.side), { ...p, dx: 0, dy: 0 }).d : `M${g.p.x} ${g.p.y}L${p.x} ${p.y}`);
    } else if (g.kind === 'move' || g.kind === 'resize') {
      const dx = p.x - g.from.x, dy = p.y - g.from.y;
      if (!g.moved && Math.hypot(dx, dy) * view.z < 3) return;
      g.moved = true;
      for (const [id, s] of g.start) {
        const box = el.querySelector(`[data-id="${CSS.escape(id)}"]`);
        if (!box) continue;
        if (g.kind === 'resize') { g.size = { width: Math.max(80, snap(s.w + dx)), height: Math.max(40, snap(s.h + dy)) }; box.style.width = g.size.width + 'px'; box.style.height = g.size.height + 'px'; }
        else if (box.tagName === 'path') box.setAttribute('transform', `translate(${s.x + dx} ${s.y + dy})`);
        else { box.style.left = snap(s.x + dx) + 'px'; box.style.top = snap(s.y + dy) + 'px'; }
      }
      g.dx = dx; g.dy = dy;
    } else if (g.kind === 'marquee') {
      const m = q('.bd-marquee'), r = pane.getBoundingClientRect();
      const a = { x: g.from.x * view.z + view.x, y: g.from.y * view.z + view.y }, b = { x: e.clientX - r.left, y: e.clientY - r.top };
      Object.assign(m.style, { left: Math.min(a.x, b.x) + 'px', top: Math.min(a.y, b.y) + 'px', width: Math.abs(a.x - b.x) + 'px', height: Math.abs(a.y - b.y) + 'px' });
      m.hidden = false; g.to = p;
    }
  });
  const end = (e) => {
    pointers.delete(e.pointerId);
    const g = gesture;
    if (pointers.size) { if (g?.kind === 'pinch') gesture = null; return; }
    gesture = null;
    if (!g) return;
    if (g.kind === 'draw') {
      q('.bd-live')?.remove();
      if (g.points.length > 1) add(strokeNode(g.points, color, 3));
    } else if (g.kind === 'arrow' || g.kind === 'link') {
      q('.bd-rubber').hidden = true; pane.classList.remove('linking');
      const under = document.elementsFromPoint(e.clientX, e.clientY);
      const to = under.map((x) => x.closest?.('.bd-node, .bd-stroke')).find(Boolean)?.dataset.id, target = to && nodes.get(to)?.toJSON();
      if (target && to !== g.from) {
        // the dot it was dropped on, else the side nearest to where it was let go
        const p = toWorld(e.clientX, e.clientY), sides = g.kind === 'link' ? { fromSide: g.side, toSide: under.find((x) => x.classList?.contains('bd-port'))?.dataset.side || nearestSide(target, p.x, p.y) } : {};
        edges.set(newId(), new Y.Map(Object.entries({ from: g.from, to, ...sides, ...(color && { color }) })));
      }
    } else if (g.kind === 'move' && g.moved) {
      ydoc.transact(() => { for (const [id, s] of g.start) { const m = nodes.get(id); if (!m) continue; const stroke = m.get('type') === 'stroke'; m.set('x', stroke ? s.x + g.dx : snap(s.x + g.dx)); m.set('y', stroke ? s.y + g.dy : snap(s.y + g.dy)); } });
    } else if (g.kind === 'resize' && g.size) {
      const m = nodes.get(g.id);
      if (m) ydoc.transact(() => { m.set('width', g.size.width); m.set('height', g.size.height); });
    } else if (g.kind === 'marquee' && g.to) {
      q('.bd-marquee').hidden = true;
      const [x0, x1] = [g.from.x, g.to.x].sort((a, b) => a - b), [y0, y1] = [g.from.y, g.to.y].sort((a, b) => a - b);
      select(all().filter((n) => n.x >= x0 && n.y >= y0 && n.x + n.width <= x1 && n.y + n.height <= y1).map((n) => n.id), e.shiftKey);
    }
    schedule();
  };
  pane.addEventListener('pointerup', end);
  pane.addEventListener('pointercancel', end);
  pane.addEventListener('dblclick', (e) => {
    const id = e.target.closest('.bd-node')?.dataset.id, n = id && nodes.get(id);
    const edgeId = e.target.closest('[data-edge]')?.dataset.edge;
    if (edgeId) { const m = edges.get(edgeId); const label = prompt('Arrow label', m?.get('label') || ''); if (m && label !== null) label.trim() ? m.set('label', label.trim()) : m.delete('label'); return; }
    if (!n) { const p = toWorld(e.clientX, e.clientY); const nid = add({ type: 'text', text: '', x: snap(p.x), y: snap(p.y), width: 240, height: 80 }); select([nid]); draw(); editText(nid); return; }
    if (n.get('type') === 'text') editText(id);
    else if (n.get('type') === 'note') ui.openNote(n.get('noteId'));
  });
  // a wheel pans, ctrl+wheel (and a touchpad pinch) zooms at the pointer
  pane.addEventListener('wheel', (e) => {
    if (editing) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, view.z * Math.exp(-e.deltaY * 0.01));
    else { view = { ...view, x: view.x - e.deltaX, y: view.y - e.deltaY }; applyView(); }
  }, { passive: false });

  // ---------- toolbar and keys ----------
  const setTool = (t) => { tool = t; el.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t)); pane.dataset.tool = t; };
  el.querySelectorAll('[data-tool]').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
  el.querySelectorAll('.bd-colors button').forEach((b) => (b.onclick = () => {
    color = b.dataset.c;
    el.querySelectorAll('.bd-colors button').forEach((x) => x.classList.toggle('on', x === b));
    if (sel.size) ydoc.transact(() => { for (const id of sel) { const m = nodes.get(id) || edges.get(id); if (m) color ? m.set('color', color) : m.delete('color'); } });
  }));
  q('.bd-del').onclick = remove;
  q('[data-add="note"]').onclick = async () => {
    const noteId = await ui.pickNote();
    if (!noteId) return;
    const c = center();
    select([add({ type: 'note', noteId, x: snap(c.x - 150), y: snap(c.y - 100), width: 300, height: 200 })]);
  };
  q('[data-add="image"]').onclick = async () => {
    const path = await ui.pickImage();
    if (!path) return;
    const url = await ui.loadImage(path), img = new Image();
    await new Promise((r) => { img.onload = img.onerror = r; img.src = url || ''; });
    const w = 320, h = img.naturalWidth ? Math.round((w * img.naturalHeight) / img.naturalWidth) : 240, c = center();
    select([add({ type: 'file', file: path, x: snap(c.x - w / 2), y: snap(c.y - h / 2), width: w, height: h })]);
  };
  q('[data-fit]').onclick = () => {
    const list = all();
    if (!list.length) { view = { x: 40, y: 40, z: 1 }; applyView(); return; }
    const x0 = Math.min(...list.map((n) => n.x)), y0 = Math.min(...list.map((n) => n.y));
    const x1 = Math.max(...list.map((n) => n.x + n.width)), y1 = Math.max(...list.map((n) => n.y + n.height));
    const r = pane.getBoundingClientRect(), z = Math.min(2, Math.max(0.15, Math.min((r.width - 80) / (x1 - x0 || 1), (r.height - 80) / (y1 - y0 || 1))));
    view = { z, x: (r.width - (x1 - x0) * z) / 2 - x0 * z, y: (r.height - (y1 - y0) * z) / 2 - y0 * z };
    applyView();
  };
  const onKey = (k) => {
    if (editing || ['INPUT', 'TEXTAREA', 'SELECT'].includes(k.target.tagName) || !document.getElementById('modal').hidden) return;
    const mod = k.ctrlKey || k.metaKey;
    if (mod && k.key === 'z' && !k.shiftKey) { k.preventDefault(); undo.undo(); }
    else if (mod && (k.key === 'y' || (k.key.toLowerCase() === 'z' && k.shiftKey))) { k.preventDefault(); undo.redo(); }
    else if (mod && k.key === 'a') { k.preventDefault(); select([...nodes.keys()]); }
    else if (k.key === 'Delete' || k.key === 'Backspace') { k.preventDefault(); remove(); }
    else if (!mod && { v: 1, t: 1, d: 1, a: 1 }[k.key]) setTool({ v: 'select', t: 'text', d: 'draw', a: 'arrow' }[k.key]);
    else if (k.key === 'Escape') { sel.clear(); setTool('select'); schedule(); }
  };
  document.addEventListener('keydown', onKey);
  ydoc.on('update', schedule);
  setTool('select'); applyView(); draw();
  return {
    destroy() { cancelAnimationFrame(frame); ydoc.off('update', schedule); document.removeEventListener('keydown', onKey); undo.destroy(); el.innerHTML = ''; },
  };
}
