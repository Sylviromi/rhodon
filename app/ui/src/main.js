import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness';
import { EditorView, keymap, ViewPlugin, Decoration, drawSelection } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';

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
let openFolders = new Set(JSON.parse(localStorage.getItem('open') || '[]'));
let netState = { online: false, msg: 'starting' };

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
    const i = $('ask'); i.focus(); i.select();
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
async function showWelcome() {
  $('app').hidden = true; $('welcome').hidden = false;
  $('w-path').value = await inv('default_dir');
  $('tab-create').onclick = () => setMode(false);
  $('tab-join').onclick = () => setMode(true);
  $('w-browse').onclick = async () => { const d = await T.dialog.open({ directory: true }); if (d) $('w-path').value = d; };
  $('w-go').onclick = async () => {
    $('w-err').textContent = '';
    try {
      const path = $('w-path').value.trim();
      if (joinMode) await inv('join_vault', { path, invite: $('w-invite').value.trim() });
      else await inv('create_vault', { path, server: $('w-server').value.trim() || null, secret: $('w-secret').value || null });
      await showApp();
    } catch (e) { $('w-err').textContent = String(e); }
  };
}
function setMode(j) {
  joinMode = j;
  $('tab-create').classList.toggle('on', !j); $('tab-join').classList.toggle('on', j);
  $('form-create').hidden = j; $('form-join').hidden = !j;
  $('w-go').textContent = j ? 'Join vault' : 'Create vault';
}

// ---------- file tree ----------
const baseName = (p) => p.split('/').pop().replace(/\.md$/, '');

function buildTree() {
  const root = { dirs: {}, files: [] };
  for (const f of files) {
    const parts = f.path.split('/');
    let n = root;
    for (const d of parts.slice(0, -1)) n = (n.dirs[d] ||= { dirs: {}, files: [] });
    n.files.push(f);
  }
  return root;
}

function renderTree() {
  const el = $('tree'); el.innerHTML = '';
  const walk = (node, prefix, depth) => {
    for (const d of Object.keys(node.dirs).sort()) {
      const key = prefix + d + '/';
      const open = openFolders.has(key);
      const row = document.createElement('div');
      row.className = 'node folder'; row.style.paddingLeft = 6 + depth * 14 + 'px';
      row.innerHTML = `<span class="name">${open ? 'v' : '>'} ${esc(d)}</span>`;
      row.onclick = () => { open ? openFolders.delete(key) : openFolders.add(key); localStorage.setItem('open', JSON.stringify([...openFolders])); renderTree(); };
      el.appendChild(row);
      if (open) walk(node.dirs[d], key, depth + 1);
    }
    for (const f of node.files.sort((a, b) => a.path.localeCompare(b.path))) {
      const row = document.createElement('div');
      row.className = 'node' + (cur?.id === f.id ? ' sel' : ''); row.style.paddingLeft = 6 + depth * 14 + 'px';
      row.innerHTML = `<span class="name">${esc(baseName(f.path))}</span><span class="acts"><span data-a="ren" title="Rename / move">ren</span><span data-a="del" title="Delete">del</span></span>`;
      row.onclick = (e) => {
        const a = e.target.dataset?.a;
        if (a === 'ren') renameFile(f); else if (a === 'del') deleteFile(f); else openFile(f.id);
      };
      el.appendChild(row);
    }
  };
  walk(buildTree(), '', 0);
}

async function refreshFiles() {
  files = await inv('list_files');
  if (cur) {
    const f = files.find((x) => x.id === cur.id);
    if (!f) closeCurrent('This note was deleted.');
    else { cur.path = f.path; $('title').textContent = f.path; }
  }
  renderTree();
}

async function newFile(prefill = '') {
  const p = await askText('New note (path, e.g. projects/idea)', prefill);
  if (!p) return;
  try { const id = await inv('create_file', { path: p }); await refreshFiles(); openFile(id); } catch (e) { alert(e); }
}
async function renameFile(f) {
  const p = await askText('Rename / move', f.path);
  if (!p || p === f.path) return;
  try { await inv('rename_file', { id: f.id, path: p.endsWith('.md') ? p : p + '.md' }); await refreshFiles(); } catch (e) { alert(e); }
}
async function deleteFile(f) {
  if (!(await confirmBox(`Delete ${f.path}? This syncs to everyone.`))) return;
  await inv('delete_file', { id: f.id }); await refreshFiles();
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

const wikiRe = /\[\[([^\]\n]+)\]\]/g;
const wikiDeco = Decoration.mark({ class: 'cm-wikilink' });
const wikiPlugin = ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = this.build(v); }
  update(u) { if (u.docChanged || u.viewportChanged) this.decorations = this.build(u.view); }
  build(v) {
    const r = [];
    for (const { from, to } of v.visibleRanges) {
      const text = v.state.doc.sliceString(from, to);
      for (const m of text.matchAll(wikiRe)) r.push(wikiDeco.range(from + m.index, from + m.index + m[0].length));
    }
    return Decoration.set(r, true);
  }
}, { decorations: (p) => p.decorations });

async function followWikilink(name) {
  const key = name.split('|')[0].trim().toLowerCase();
  const f = files.find((x) => baseName(x.path).toLowerCase() === key || x.path.toLowerCase() === key + '.md');
  if (f) return openFile(f.id);
  const id = await inv('create_file', { path: name.split('|')[0].trim() });
  await refreshFiles(); openFile(id);
}

const wikiClick = EditorView.domEventHandlers({
  mousedown(e, view) {
    if (!(e.ctrlKey || e.metaKey)) return false;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos == null) return false;
    const line = view.state.doc.lineAt(pos);
    for (const m of line.text.matchAll(wikiRe)) {
      const s = line.from + m.index, en = s + m[0].length;
      if (pos >= s && pos <= en) { followWikilink(m[1]); return true; }
    }
    return false;
  },
});

function closeCurrent(msg) {
  if (!cur) return;
  cur.view?.destroy(); cur.awareness.destroy(); cur.ydoc.destroy(); cur = null;
  $('editor').innerHTML = msg ? `<p class="muted" style="padding:24px">${esc(msg)}</p>` : '';
  $('title').textContent = 'No note open'; $('peers').textContent = '';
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
        keymap.of([...yUndoManagerKeymap, ...defaultKeymap, indentWithTab]),
        drawSelection(), EditorView.lineWrapping, markdown(), syntaxHighlighting(hl), wikiPlugin, wikiClick,
        yCollab(ytext, awareness, { undoManager: undo }),
      ],
    }),
  });
  mine.view.focus();
  renderPeers();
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
$('new').onclick = () => newFile();
$('btn-invite').onclick = async () => {
  const code = await inv('invite');
  modal(`<h3>Invite</h3><p class="muted">Whoever has this can read and edit the whole vault. Send it over a private channel (it contains the encryption key).</p><div class="invite-box">${esc(code)}</div><div class="row" style="margin-top:12px;justify-content:flex-end"><button id="copy">Copy</button></div>`, () => {
    $('copy').onclick = () => { navigator.clipboard.writeText(code); $('copy').textContent = 'Copied'; };
  });
};
$('btn-settings').onclick = async () => {
  const info = await inv('app_state');
  modal(`<h3>Settings</h3>
    <label>Your name (shown on your cursor)<input id="s-name" value="${esc(me.name)}"></label>
    <label>Server <input id="s-server" value="${esc(info.vault?.server || '')}" placeholder="wss://notes.example.com"></label>
    <label>Server secret <input id="s-secret" type="password" placeholder="(unchanged)"></label>
    <p class="muted">Vault: ${esc(info.vault?.path || '')}<br>Id: ${esc(info.vault?.id || '')}<br>Server changes apply after restarting the app.</p>
    <div class="row" style="justify-content:flex-end"><button id="s-ok" class="primary">Save</button></div>`, (close) => {
    $('s-ok').onclick = async () => {
      me.name = $('s-name').value.trim() || me.name; localStorage.setItem('name', me.name);
      await inv('set_server', { server: $('s-server').value.trim() || null, secret: $('s-secret').value || null });
      close();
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
  $('vaultinfo').textContent = `${info.vault.path}  |  ${info.vault.server ? 'sync: ' + info.vault.server : 'local only (no server)'}`;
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
