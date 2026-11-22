import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness';
import { EditorView, keymap, drawSelection } from '@codemirror/view';
import { EditorState, Compartment } from '@codemirror/state';
import { markdownSupport } from './markdown-support.js';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { taskPlugin, taskKeymap } from './tasks.js';
import { wikiLinkExtensions, parseWikiLink } from './wikilinks.js';
import { headingPosition } from './headings.js';
import { tagExtensions } from './tags.js';
import { externalLinkExtensions } from './external-links.js';
import { emojiPlugin } from './emoji.js';
import { marked } from 'marked';
import { ICON, flatten, connectors } from './tree.js';
import { editingKeymap } from './editing.js';
import { tableField, tableKeymap } from './tables.js';
import { markdownBrackets, markdownPairing } from './pairing.js';
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { wikiCompletion } from './completions.js';
import { SCALES, loadSettings, saveSettings, countWords, spellcheckAttrs } from './settings.js';

const T = window.__TAURI__;
const inv = (cmd, args) => T.core.invoke(cmd, args);
const $ = (id) => document.getElementById(id);
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const me = {
  name: localStorage.getItem('name') || 'user-' + Math.random().toString(36).slice(2, 6),
  color: '#' + [0, 1, 2].map(() => (90 + Math.floor(Math.random() * 130)).toString(16)).join(''),
};
localStorage.setItem('name', me.name);

let files = [];
let cur = null;
let noteIndex = [];
let noteIndexAt = 0;

async function refreshIndex(force = false) {
  if (!force && Date.now() - noteIndexAt < 1000) return noteIndex;
  try { noteIndex = await inv('note_index'); noteIndexAt = Date.now(); } catch {}
  return noteIndex;
}
let openFolders = new Set(JSON.parse(localStorage.getItem('open') || '[]'));
let netState = { online: false, msg: 'starting' };
const settings = loadSettings();
const side = document.querySelector('aside');
const setSide = (w) => { side.style.width = Math.min(600, Math.max(180, w)) + 'px'; };
setSide(+localStorage.getItem('sidebar') || 270);
$('resizer').onpointerdown = (e) => {
  e.preventDefault();
  const r = $('resizer'), w0 = side.offsetWidth, k = side.getBoundingClientRect().width / w0 || 1, x0 = e.clientX;
  r.setPointerCapture(e.pointerId); r.classList.add('drag'); document.body.style.userSelect = 'none';
  r.onpointermove = (m) => setSide(w0 + (m.clientX - x0) / k);
  r.onpointerup = () => {
    r.onpointermove = r.onpointerup = null; r.classList.remove('drag'); document.body.style.userSelect = '';
    localStorage.setItem('sidebar', side.offsetWidth);
  };
};
$('resizer').ondblclick = () => { setSide(270); localStorage.setItem('sidebar', 270); };

const LABELS = { small: 'Small', normal: 'Normal', large: 'Large', huge: 'Extra large' };
const applyScale = () => { document.documentElement.style.zoom = SCALES[settings.scale] ?? 1; };
applyScale();
const spellCompartment = new Compartment();

// ---------- modal helpers ----------
function modal(html, onMount) {
  $('modal-card').innerHTML = html;
  $('modal').hidden = false;
  const close = () => { $('modal').hidden = true; $('modal-card').innerHTML = ''; };
  $('modal').onmousedown = (e) => { if (e.target === $('modal')) close(); };
  onMount?.(close);
  return close;
}
const askText = (title, value = '') => new Promise((res) => {
  modal(`<h3>${esc(title)}</h3><input id="ask" value="${esc(value)}"><div class="row" style="margin-top:12px;justify-content:flex-end"><button id="ask-no">Cancel</button><button id="ask-ok" class="primary">OK</button></div>`, (close) => {
    const i = $('ask'); i.focus(); i.setSelectionRange(i.value.length, i.value.length);
    const done = (v) => { close(); res(v); };
    $('ask-ok').onclick = () => done(i.value.trim() || null);
    $('ask-no').onclick = () => done(null);
    i.onkeydown = (e) => { if (e.key === 'Enter') done(i.value.trim() || null); if (e.key === 'Escape') done(null); };
    $('modal').onmousedown = (e) => { if (e.target === $('modal')) done(null); };
  });
});
const confirmBox = (msg) => new Promise((res) => {
  modal(`<p>${esc(msg)}</p><div class="row" style="justify-content:flex-end"><button id="c-no">Cancel</button><button id="c-ok" class="primary">Delete</button></div>`, (close) => {
    $('c-ok').onclick = () => { close(); res(true); };
    $('c-no').onclick = () => { close(); res(false); };
  });
});

// ---------- welcome ----------
let joinMode = false;
async function showWelcome(canGoBack = false) {
  $('app').hidden = true; $('welcome').hidden = false;
  $('w-back').hidden = !canGoBack;
  $('w-back').onclick = () => location.reload();
  $('w-path').value = await inv('default_dir');
  $('tab-create').onclick = () => setMode(false);
  $('tab-join').onclick = () => setMode(true);
  $('w-invite').oninput = async () => { const n = await inv('invite_name', { invite: $('w-invite').value.trim() }); if (n) $('w-name').value = n; };
  $('w-browse').onclick = async () => { const d = await T.dialog.open({ directory: true }); if (d) $('w-path').value = d; };
  $('w-go').onclick = async () => {
    $('w-err').textContent = '';
    try {
      const main = $('w-path').value.trim(), name = $('w-name').value.trim();
      if (joinMode) await inv('join_vault', { main, name, invite: $('w-invite').value.trim() });
      else await inv('create_vault', { main, name });
      location.reload();
    } catch (e) { $('w-err').textContent = String(e); }
  };
}
function setMode(j) {
  joinMode = j;
  $('tab-create').classList.toggle('on', !j); $('tab-join').classList.toggle('on', j);
  $('form-join').hidden = !j;
  $('w-go').textContent = j ? 'Join vault' : 'Create vault';
}

// ---------- file tree ----------
const baseName = (p) => p.split('/').pop().replace(/\.md$/, '');
let dirs = [];
let drag = null;

function buildTree() {
  const root = { dirs: {}, files: [] };
  const node = (parts) => parts.reduce((n, d) => (n.dirs[d] ||= { dirs: {}, files: [] }), root);
  for (const d of dirs) node(d.split('/'));
  for (const f of files) node(f.path.split('/').slice(0, -1)).files.push(f);
  return root;
}

const saveOpen = () => localStorage.setItem('open', JSON.stringify([...openFolders]));
const joinPath = (dir, name) => (dir ? dir + '/' : '') + name;
const call = async (cmd, args) => { try { await inv(cmd, args); await refreshFiles(); return true; } catch (e) { alert(e); return false; } };

function dragGhost(e, row) {
  const g = row.cloneNode(true);
  g.querySelector('.indent')?.remove();
  g.classList.remove('sel');
  g.style.cssText = 'position:fixed;top:-100px;left:0;width:200px;background:var(--panel)';
  document.body.appendChild(g);
  e.dataTransfer.setDragImage(g, 10, 14);
  setTimeout(() => g.remove());
}

function renderTree() {
  const el = $('tree'); el.innerHTML = '';
  for (const r of flatten(buildTree(), openFolders)) {
    const row = document.createElement('div');
    row.draggable = true;
    if (r.kind === 'dir') {
      row.className = 'node folder' + (r.open ? ' open' : ''); row.style.setProperty('--h', r.hue);
      row.innerHTML = `${connectors(r)}${ICON.chev}${r.open ? ICON.folderOpen : ICON.folder}<span class="name">${esc(r.name)}</span>`;
      row.onclick = () => { r.open ? openFolders.delete(r.key) : openFolders.add(r.key); saveOpen(); renderTree(); };
      row.oncontextmenu = (e) => ctxMenu(e, { dir: r.path });
      row.ondragstart = (e) => { drag = { dir: r.path }; e.dataTransfer.effectAllowed = 'move'; dragGhost(e, row); e.dataTransfer.setData('text/plain', r.path); };
      dropTarget(row, r.path);
    } else {
      const f = r.file;
      row.className = 'node file' + (cur?.id === f.id ? ' sel' : '');
      row.innerHTML = `${connectors(r)}${ICON.note}<span class="name">${esc(baseName(f.path))}</span>`;
      row.onclick = () => openFile(f.id);
      row.oncontextmenu = (e) => ctxMenu(e, { file: f });
      row.ondragstart = (e) => { drag = { file: f }; e.dataTransfer.effectAllowed = 'move'; dragGhost(e, row); e.dataTransfer.setData('text/plain', f.path); };
      dropTarget(row, r.dir);
    }
    el.appendChild(row);
  }
}

function dropTarget(el, destDir) {
  el.ondragover = (e) => { if (!drag) return; e.preventDefault(); e.stopPropagation(); document.querySelectorAll('.drop').forEach((x) => x.classList.remove('drop')); el.classList.add(el.classList.contains('folder') ? 'drop' : 'dropin'); };
  el.ondragleave = () => el.classList.remove('drop', 'dropin');
  el.ondrop = (e) => { e.preventDefault(); e.stopPropagation(); clearDrop(); moveInto(destDir); };
}
const clearDrop = () => document.querySelectorAll('.drop, .dropin').forEach((x) => x.classList.remove('drop', 'dropin'));
$('tree').ondragover = (e) => { if (drag) e.preventDefault(); };
$('tree').ondrop = (e) => { e.preventDefault(); clearDrop(); moveInto(''); };
document.addEventListener('dragend', () => { drag = null; clearDrop(); });

async function moveInto(destDir) {
  const d = drag; drag = null;
  if (!d) return;
  if (destDir) { openFolders.add(destDir + '/'); saveOpen(); }
  if (d.file) {
    const np = joinPath(destDir, d.file.path.split('/').pop());
    if (np !== d.file.path) await call('rename_file', { id: d.file.id, path: np });
  } else {
    const np = joinPath(destDir, d.dir.split('/').pop());
    if (np === d.dir || destDir === d.dir || destDir.startsWith(d.dir + '/')) return;
    await call('rename_dir', { from: d.dir, to: np });
  }
  renderTree();
}

function ctxMenu(e, target) {
  e.preventDefault(); e.stopPropagation();
  const dir = target.dir ?? '';
  const items = [];
  if (target.dir !== undefined || !target.file) items.push(['New note here', () => newFile(dir ? dir + '/' : '')], ['New folder here', () => newFolder(dir)]);
  if (target.dir !== undefined) items.push(['Rename / move', () => renameDir(dir)], ['Delete folder', () => deleteDir(dir)]);
  if (target.file) items.push(['Rename / move', () => renameFile(target.file)], ['Delete', () => deleteFile(target.file)]);
  const m = $('ctx'); m.innerHTML = '';
  for (const [label, fn] of items) {
    const it = document.createElement('div'); it.className = 'ctx-item'; it.textContent = label;
    it.onclick = () => { closeCtx(); fn(); };
    m.appendChild(it);
  }
  m.hidden = false;
  m.style.left = Math.min(e.clientX, innerWidth - 190) + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - items.length * 28 - 10) + 'px';
}
const closeCtx = () => { $('ctx').hidden = true; };
document.addEventListener('mousedown', (e) => { if (!$('ctx').contains(e.target)) closeCtx(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtx(); });
$('tree').oncontextmenu = (e) => ctxMenu(e, {});

async function refreshFiles() {
  [files, dirs] = await Promise.all([inv('list_files'), inv('list_dirs')]);
  if (cur) {
    const f = files.find((x) => x.id === cur.id);
    if (!f) closeCurrent('This note was deleted.');
    else { cur.path = f.path; $('title').textContent = f.path; }
  }
  renderTree();
  refreshIndex(true);
}

async function newFile(prefill = '') {
  const p = await askText('New note (path, e.g. projects/idea)', prefill);
  if (!p) return;
  const dir = p.split('/').slice(0, -1).join('/');
  if (dir) { openFolders.add(dir + '/'); saveOpen(); }
  try { const id = await inv('create_file', { path: p }); await refreshFiles(); openFile(id); } catch (e) { alert(e); }
}
async function newFolder(parent) {
  const n = await askText(parent ? `New folder in ${parent}` : 'New folder', '');
  if (!n) return;
  if (parent) { openFolders.add(parent + '/'); saveOpen(); }
  await call('create_dir', { path: joinPath(parent, n.replace(/^\/+|\/+$/g, '')) });
}
async function renameFile(f) {
  const p = await askText('Rename / move', f.path);
  if (!p || p === f.path) return;
  await call('rename_file', { id: f.id, path: p.endsWith('.md') ? p : p + '.md' });
}
async function renameDir(d) {
  const p = await askText('Rename / move folder', d);
  if (!p || p === d) return;
  await call('rename_dir', { from: d, to: p.replace(/\/+$/, '') });
}
async function deleteFile(f) {
  if (!(await confirmBox(`Delete ${f.path}? This syncs to everyone.`))) return;
  await call('delete_file', { id: f.id });
}
async function deleteDir(d) {
  if (!(await confirmBox(`Delete folder ${d} and everything in it? This syncs to everyone.`))) return;
  await call('delete_dir', { path: d });
}

// ---------- editor ----------
const hl = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.5em', fontWeight: 'bold', color: '#e6e8ee' },
  { tag: t.heading2, fontSize: '1.3em', fontWeight: 'bold', color: '#e6e8ee' },
  { tag: t.heading3, fontSize: '1.15em', fontWeight: 'bold', color: '#e6e8ee' },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: 'bold' },
  { tag: t.strong, fontWeight: 'bold' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: '#7c9cff' },
  { tag: t.monospace, color: '#e0a96d' },
  { tag: [t.processingInstruction, t.meta, t.quote], color: '#8b909a' },
]);

async function followWikilink(name) {
  const { note, section } = parseWikiLink(name);
  if (note) {
    const key = note.toLowerCase();
    const f = files.find((x) => baseName(x.path).toLowerCase() === key || x.path.toLowerCase() === key + '.md');
    if (f) await openFile(f.id);
    else {
      const id = await inv('create_file', { path: note });
      await refreshFiles();
      await openFile(id);
    }
  }
  const view = cur?.view;
  if (section && view) {
    const pos = headingPosition(view.state, section);
    if (pos != null) {
      view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
      view.focus();
    }
  }
}

const wikiComplete = wikiCompletion({ getIndex: () => refreshIndex(), getPath: () => cur?.path });
const [wikiPlugin, wikiClick] = wikiLinkExtensions(followWikilink);
const [extLinkPlugin, extLinkClick] = externalLinkExtensions((url) => inv('open_url', { url }));
const [tagPlugin, tagClick] = tagExtensions((name) => {
  $('q').value = '#' + name;
  $('q').oninput();
  $('q').focus();
});

marked.use({ renderer: { html: ({ text }) => esc(text) } });
let previewOn = false;
function renderPreview(doc) {
  if (!previewOn) return;
  const text = doc ? doc.toString() : cur?.view?.state.doc.toString() ?? '';
  const withWiki = text.replace(/\[\[([^\]|#]+)(?:[^\]]*?)(?:\|([^\]]+))?\]\]/g, (_, n, a) => `<a data-wiki="${esc(n.trim())}">${esc((a || n).trim())}</a>`);
  $('preview').innerHTML = '<div class="md">' + marked.parse(withWiki) + '</div>';
}
$('preview').onclick = (e) => {
  const a = e.target.closest('a'); if (!a) return;
  e.preventDefault();
  if (a.dataset.wiki) { setPreview(false); followWikilink(a.dataset.wiki); }
  else if (/^(https?:|mailto:)/.test(a.getAttribute('href') || '')) inv('open_url', { url: a.getAttribute('href') });
};
function setPreview(on) {
  previewOn = on;
  $('preview').hidden = !on; $('editor').hidden = on;
  $('btn-preview').classList.toggle('on', on);
  if (on) renderPreview(); else cur?.view?.focus();
}
$('btn-preview').onclick = () => setPreview(!previewOn);

function renderCount(doc) {
  const text = doc ? doc.toString() : cur?.view ? cur.view.state.doc.toString() : '';
  if (!settings.words || !text.trim()) { $('count').textContent = ''; return; }
  const { words } = countWords(text);
  $('count').textContent = words.toLocaleString() + (words === 1 ? ' word' : ' words');
}

function closeCurrent(msg) {
  if (!cur) return;
  cur.view?.destroy(); cur.awareness.destroy(); cur.ydoc.destroy(); cur = null;
  $('editor').innerHTML = msg ? `<p class="muted" style="padding:24px">${esc(msg)}</p>` : '';
  $('title').textContent = 'No note open'; $('peers').textContent = '';
  renderCount();
  renderTree();
}

async function openFile(id) {
  const f = files.find((x) => x.id === id); if (!f) return;
  if (cur?.id === id) return;
  closeCurrent();
  const ydoc = new Y.Doc();
  const awareness = new Awareness(ydoc);
  awareness.setLocalStateField('user', { name: me.name, color: me.color, colorLight: me.color + '44' });
  const mine = { id, path: f.path, ydoc, awareness, view: null };
  cur = mine;
  $('title').textContent = f.path; renderTree();
  ydoc.on('update', (u, origin) => { if (origin !== 'remote') inv('doc_update', { id, update: toB64(u) }); });
  awareness.on('update', ({ added, updated, removed }, origin) => {
    if (origin === 'remote') { if (added.length) awareness.setLocalState(awareness.getLocalState()); return; }
    inv('aware_update', { doc: id, update: toB64(encodeAwarenessUpdate(awareness, added.concat(updated, removed))) });
  });
  awareness.on('change', renderPeers);
  const state = await inv('open_doc', { id });
  if (cur !== mine) return;
  Y.applyUpdate(ydoc, fromB64(state), 'remote');
  const ytext = ydoc.getText('t');
  const undo = new Y.UndoManager(ytext);
  mine.view = new EditorView({
    parent: $('editor'),
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        keymap.of([...closeBracketsKeymap, ...yUndoManagerKeymap, ...defaultKeymap, indentWithTab]),
        drawSelection(), EditorView.lineWrapping, markdownSupport, syntaxHighlighting(hl),
        closeBrackets(), markdownBrackets, markdownPairing, autocompletion({ override: [wikiComplete] }),
        wikiPlugin, wikiClick, tagPlugin, tagClick, extLinkPlugin, extLinkClick, emojiPlugin, taskPlugin, taskKeymap, editingKeymap, tableField, tableKeymap,
        spellCompartment.of(EditorView.contentAttributes.of(spellcheckAttrs(settings.spellcheck))),
        EditorView.updateListener.of((u) => { if (u.docChanged) { renderCount(u.state.doc); renderPreview(u.state.doc); } }),
        yCollab(ytext, awareness, { undoManager: undo }),
      ],
    }),
  });
  renderPreview();
  if (!previewOn) mine.view.focus();
  renderPeers();
  renderCount(mine.view.state.doc);
}

function renderPeers() {
  if (!cur) return;
  const others = [...cur.awareness.getStates().entries()].filter(([c, s]) => c !== cur.ydoc.clientID && s.user).map(([, s]) => s.user.name);
  $('peers').textContent = others.length ? 'also here: ' + others.join(', ') : '';
}

// ---------- search / switcher ----------
let sTimer;
$('q').oninput = () => {
  clearTimeout(sTimer);
  const q = $('q').value.trim();
  if (!q) { $('results').hidden = true; $('tree').hidden = false; return; }
  sTimer = setTimeout(async () => {
    const hits = await inv('search', { q });
    $('tree').hidden = true; $('results').hidden = false;
    $('results').innerHTML = hits.map((h) => `<div class="hit" data-id="${h.id}"><div>${esc(h.path)}</div><div class="snip">${esc(h.snippet)}</div></div>`).join('') || '<p class="muted" style="padding:8px">No matches</p>';
    $('results').querySelectorAll('.hit').forEach((e) => (e.onclick = () => openFile(e.dataset.id)));
  }, 150);
};

function switcher() {
  modal(`<input id="sw" placeholder="Open note..."><div id="sw-list" style="margin-top:8px;max-height:50vh;overflow:auto"></div>`, (close) => {
    let sel = 0, list = [];
    const draw = () => {
      const q = $('sw').value.toLowerCase();
      list = files.filter((f) => f.path.toLowerCase().includes(q)).sort((a, b) => a.path.length - b.path.length).slice(0, 50);
      sel = Math.min(sel, Math.max(0, list.length - 1));
      $('sw-list').innerHTML = list.map((f, i) => `<div class="sw-item${i === sel ? ' sel' : ''}" data-i="${i}">${esc(f.path)}</div>`).join('') || '<div class="muted">No match. Enter creates it.</div>';
      $('sw-list').querySelectorAll('.sw-item').forEach((e) => (e.onclick = () => { close(); openFile(list[e.dataset.i].id); }));
    };
    $('sw').focus(); draw();
    $('sw').oninput = () => { sel = 0; draw(); };
    $('sw').onkeydown = (e) => {
      if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, list.length - 1); draw(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); draw(); e.preventDefault(); }
      else if (e.key === 'Escape') close();
      else if (e.key === 'Enter') { const q = $('sw').value.trim(); close(); if (list[sel]) openFile(list[sel].id); else if (q) inv('create_file', { path: q }).then((id) => refreshFiles().then(() => openFile(id))); }
    };
  });
}

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || $('app').hidden) return;
  if (e.key === 'p') { e.preventDefault(); switcher(); }
  else if (e.key === 'n') { e.preventDefault(); newFile(); }
  else if (e.key === 'F' || (e.shiftKey && e.key === 'f')) { e.preventDefault(); $('q').focus(); }
});

// ---------- invite / settings ----------
$('btn-vaults').onclick = async () => {
  const vs = await inv('list_vaults');
  modal(`<h3>Vaults</h3>${vs.map((v, i) => `<button class="vault-row${v.active ? ' primary' : ''}" data-i="${i}" title="${esc(v.path)}">${esc(v.name || v.path)}</button>`).join('')}<div class="row" style="margin-top:12px;justify-content:flex-end"><button id="v-new">New or join vault…</button></div>`, (close) => {
    document.querySelectorAll('.vault-row').forEach((b) => b.onclick = async () => {
      const v = vs[b.dataset.i];
      if (!v.active) await inv('switch_vault', { path: v.path });
      location.reload();
    });
    $('v-new').onclick = () => { close(); showWelcome(true); };
  });
};
$('btn-invite').onclick = async () => {
  const code = await inv('invite');
  modal(`<h3>Invite</h3><p class="muted">Whoever has this can read and edit the whole vault. Send it over a private channel (it contains the encryption key).</p><div class="invite-box">${esc(code)}</div><div class="row" style="margin-top:12px;justify-content:flex-end"><button id="copy">Copy</button></div>`, () => {
    $('copy').onclick = () => { navigator.clipboard.writeText(code); $('copy').textContent = 'Copied'; };
  });
};
$('btn-settings').onclick = async () => {
  const info = await inv('app_state');
  const toggle = (id, title, desc, on) => `<label class="set-row"><span><b>${title}</b><small>${desc}</small></span><input type="checkbox" class="switch" id="${id}" ${on ? 'checked' : ''}></label>`;
  modal(`<div class="set-head"><h3>Settings</h3><button id="s-x" class="icon" title="Close" aria-label="Close"><svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg></button></div>
    <div class="set-sec">Profile</div>
    <div class="set-group"><label class="set-row"><span><b>Name</b><small>Shown on your cursor to collaborators</small></span><input id="s-name" value="${esc(me.name)}"></label></div>
    <div class="set-sec">Appearance</div>
    <div class="set-group"><div class="set-row"><span><b>Interface size</b><small>Scales the whole app</small></span><div class="seg" id="s-scale">${Object.keys(SCALES).map((k) => `<button data-k="${k}" class="${k === settings.scale ? 'on' : ''}">${LABELS[k]}</button>`).join('')}</div></div></div>
    <div class="set-sec">Editor</div>
    <div class="set-group">${toggle('s-words', 'Word count', 'Show the number of words in the status bar', settings.words)}${toggle('s-spell', 'Spell check', 'Underline misspelled words while typing', settings.spellcheck)}</div>
    <div class="set-sec">Vault</div>
    <div class="set-group"><div class="set-row"><span><b>Location</b><small class="mono">${esc(info.vault?.path || '')}</small></span></div><div class="set-row"><span><b>Id</b><small class="mono">${esc(info.vault?.id || '')}</small></span></div></div>`, (close) => {
    $('s-x').onclick = close;
    document.querySelectorAll('#s-scale button').forEach((b) => b.onclick = () => {
      settings.scale = b.dataset.k; saveSettings(settings); applyScale();
      document.querySelectorAll('#s-scale button').forEach((x) => x.classList.toggle('on', x === b));
    });
    $('s-name').onchange = () => { me.name = $('s-name').value.trim() || me.name; $('s-name').value = me.name; localStorage.setItem('name', me.name); };
    $('s-words').onchange = () => { settings.words = $('s-words').checked; saveSettings(settings); renderCount(); };
    $('s-spell').onchange = () => {
      settings.spellcheck = $('s-spell').checked; saveSettings(settings);
      cur?.view?.dispatch({ effects: spellCompartment.reconfigure(EditorView.contentAttributes.of(spellcheckAttrs(settings.spellcheck))) });
    };
  });
};

// ---------- status + events ----------
function renderNet() {
  const n = $('net'); n.className = netState.online ? 'on' : 'off';
  n.textContent = netState.online ? 'online, synced' : 'offline' + (netState.msg ? ': ' + netState.msg : '');
}

let listening = false;
async function listen() {
  if (listening) return; listening = true;
  await T.event.listen('doc-update', (e) => {
    const { id, update } = e.payload;
    if (id === 'manifest') refreshFiles();
    else if (cur && cur.id === id) Y.applyUpdate(cur.ydoc, fromB64(update), 'remote');
  });
  await T.event.listen('aware', (e) => {
    if (cur && cur.id === e.payload.doc) applyAwarenessUpdate(cur.awareness, fromB64(e.payload.update), 'remote');
  });
  await T.event.listen('net', (e) => {
    netState = { online: e.payload.state === 'online', msg: e.payload.msg || '' };
    renderNet();
    if (netState.online && cur) cur.awareness.setLocalState(cur.awareness.getLocalState());
  });
}

async function showApp() {
  $('welcome').hidden = true; $('app').hidden = false;
  const info = await inv('app_state');
  $('vaultinfo').textContent = info.vault.path;
  if (!info.vault.server) { netState = { online: false, msg: 'local only' }; renderNet(); }
  await listen();
  await refreshFiles();
  const net = await inv('net_state');
  if (net) { netState = { online: net.state === 'online', msg: net.msg || '' }; renderNet(); }
}

(async () => {
  const st = await inv('app_state');
  if (st.vault) showApp(); else showWelcome();
})();

window.__rhodon = { openFile, inv, get cur() { return cur; }, get files() { return files; } };
