import * as Y from 'yjs';
import { encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness';
import { EditorView, keymap, drawSelection } from '@codemirror/view';
import { EditorState, Compartment } from '@codemirror/state';
import { markdownSupport } from './markdown-support.js';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { defaultKeymap, indentWithTab, indentMore, indentLess, history, historyKeymap, undo, redo } from '@codemirror/commands';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { taskPlugin, taskKeymap, taskInfo, toggleTaskLine } from './tasks.js';
import { wrap as wrapWith, cycleHeading, toggleBullet, toggleQuote, toggleNumbered } from './format.js';
import { inCodeAt } from './markdown-syntax.js';
import { wikiLinkExtensions, parseWikiLink } from './wikilinks.js';
import { headingPosition } from './headings.js';
import { tagExtensions } from './tags.js';
import { externalLinkExtensions } from './external-links.js';
import { emojiPlugin } from './emoji.js';
import themes from './themes.json';
import { themeVars, mix, orderBySimilarity, tierOf } from './theme.js';
import { marked } from 'marked';
import { get as getEmoji, has as hasEmoji } from 'node-emoji';
import { ICON, AVATARS, flatten, connectors, toneStyle, setTheme } from './tree.js';
import { editingKeymap } from './editing.js';
import { tableField, tableKeymap } from './tables.js';
import { markdownBrackets, markdownPairing } from './pairing.js';
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { wikiCompletion } from './completions.js';
import { SCALES, loadSettings, saveSettings, countWords, spellcheckAttrs } from './settings.js';
import { createInvoker, createReporter } from './ipc.js';
import { copyEphemeral } from './clipboard.js';
import { SafeAwareness, stalePresence } from './presence.js';
import { sanitizePreviewHtml, vaultPath } from './preview-html.js';
import { livePreview } from './live-preview.js';
import { hostBridge } from './host.js';
import { mountCalendar, mountMiniCalendar, reminders, CALENDAR_ID } from './calendar.js';
import { mountBoard } from './canvas.js';

// embedded: the phone app's editor WebView, where Kotlin draws everything around the note
const embedded = !!window.RhodonHost;
const T = embedded ? hostBridge(window.RhodonHost) : window.__TAURI__;
const $ = (id) => document.getElementById(id);
const mobile = /Android/i.test(navigator.userAgent);
document.body.classList.toggle('mobile', mobile);
document.body.classList.toggle('embedded', embedded);
if (mobile) $('q').placeholder = 'Search notes';
const drawer = (open) => document.body.classList.toggle('drawer', open);
$('btn-menu').onclick = () => drawer(!document.body.classList.contains('drawer'));
// taps on the dimmed area beside the drawer land on #layout itself
$('layout').addEventListener('click', (e) => { if (e.target === $('layout')) drawer(false); });

// Every IPC failure is logged and shown once per command; repeats are counted.
// Callers still get the rejection so they can keep their local fallbacks.
let toastTimer;
// a short message at the bottom; `action` is an optional [label, fn] button such as Undo
function toast(message, { error = false, action } = {}) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('info', !error);
  if (action) {
    const b = Object.assign(document.createElement('button'), { textContent: action[0] });
    b.onclick = (e) => { e.stopPropagation(); el.hidden = true; action[1](); };
    el.append(' ', b);
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 8000);
}
function showIpcError({ cmd, error, message, suppressed }) {
  console.error('[ipc]', cmd, error);
  toast(suppressed ? `${message} (+${suppressed} more)` : message, { error: true });
}
const reporter = createReporter(showIpcError);
// the desktop window handles these itself; every vault command goes through `call` (rhodon-session)
const PLATFORM = new Set(['app_state', 'system_colors', 'open_url', 'read_loose', 'write_loose', 'update_check', 'update_now', 'update_restart', 'debug_log', 'notify', 'notify_schedule', 'clipboard_text']);
const backend = (cmd, args) => (PLATFORM.has(cmd) ? T.core.invoke(cmd, args) : T.core.invoke('call', { cmd, args: args ?? {} }));
const inv = createInvoker(backend, reporter);
// Fire-and-forget calls: the failure is already reported, don't leak a rejection.
// The promises are tracked so a vault switch can wait for in-flight edits.
const pendingWrites = new Set();
const fire = (cmd, args) => {
  const p = inv(cmd, args);
  pendingWrites.add(p);
  p.catch(() => {}).finally(() => pendingWrites.delete(p));
};
const drainWrites = async () => { while (pendingWrites.size) await Promise.allSettled([...pendingWrites]); };
// Optional reads (preview images) are expected to miss; don't report or toast them.
const quietInv = (cmd, args) => Promise.resolve().then(() => backend(cmd, args));
// Async UI handlers: failures are reported by inv, so only swallow the rejection.
const guard = (fn) => (...a) => Promise.resolve().then(() => fn(...a)).catch(() => {});
$('toast').onclick = () => { clearTimeout(toastTimer); $('toast').hidden = true; };
const appWindow = (() => { try { return T.window?.getCurrentWindow?.() ?? null; } catch { return null; } })();
const winCall = (name) => (...args) => {
  try {
    const result = appWindow?.[name]?.(...args);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {}
};
$('win-min').onclick = winCall('minimize');
$('win-max').onclick = winCall('toggleMaximize');
$('win-close').onclick = async () => {
  try { await cur?.save?.(); } catch (e) { $('title').textContent = 'Not saved: ' + e; return; }
  winCall('close')();
};
// Tauri already toggles on a double-click right on a drag region; doing it again here undid it
$('titlebar').ondblclick = (e) => { if (!e.target.closest('button') && !e.target.hasAttribute('data-tauri-drag-region')) winCall('toggleMaximize')(); };
for (const el of document.querySelectorAll('.rz')) {
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    try {
      const result = appWindow?.startResizeDragging?.(el.dataset.dir);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {}
  });
}
const toB64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const fromB64 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const me = {
  name: localStorage.getItem('name') || 'user-' + Math.random().toString(36).slice(2, 6),
  color: localStorage.getItem('color') || '#' + [0, 1, 2].map(() => (90 + Math.floor(Math.random() * 130)).toString(16)).join(''),
};
localStorage.setItem('name', me.name);
localStorage.setItem('color', me.color);

let files = [];
let cur = null;
let lastKey = 'last';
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
const dark = matchMedia('(prefers-color-scheme: dark)');
const THEME_NAMES = ['dark', 'mid', 'light'].flatMap((k) => orderBySimilarity(Object.keys(themes).filter((n) => tierOf(themes[n][0]) === k), themes));
// the phone app can hand in the system's own colours (Material You) as a theme entry
let systemColors = null;
const applyTheme = (name, auto = settings.theme === 'system' || !themes[settings.theme]) => {
  name ||= settings.theme;
  const { vars, dark: isDark, onDark } = themeVars(auto ? systemColors || themes[dark.matches ? 'Catppuccin Mocha' : 'Catppuccin Latte'] : themes[name]);
  const st = document.documentElement.style;
  for (const [k, v] of Object.entries(vars)) st.setProperty(k, v);
  document.documentElement.dataset.on = onDark ? 'dark' : 'light';
  setTheme(isDark ? 'dark' : 'light');
};
dark.onchange = () => { applyTheme(); renderTree(); };
// desktop: "System" follows the desktop's own colours (GTK 4 stylesheet), checked again whenever the window comes back
const loadSystemColors = () => quietInv('system_colors').then((c) => {
  if (JSON.stringify(c ?? null) === JSON.stringify(systemColors)) return;
  systemColors = c ?? null; applyTheme(); renderTree();
}).catch(() => {});
if (!embedded) { loadSystemColors(); window.addEventListener('focus', loadSystemColors); }
applyTheme();
// phones follow Android's own font and display size instead
const applyScale = () => { const z = mobile ? 1 : SCALES[settings.scale] ?? 1; T?.webview?.getCurrentWebview().setZoom(z).catch(() => { document.documentElement.style.zoom = z === 1 ? '' : z; }); };
applyScale();
const spellCompartment = new Compartment();
const liveCompartment = new Compartment();

// ---------- modal helpers ----------
let closeModal = () => {};
function modal(html, onMount) {
  drawer(false);
  $('modal-card').innerHTML = html;
  $('modal').classList.remove('closing');
  $('modal').hidden = false;
  const close = () => {
    const m = $('modal'); m.classList.add('closing');
    setTimeout(() => { if (m.classList.contains('closing')) { m.hidden = true; m.classList.remove('closing'); $('modal-card').innerHTML = ''; } }, 140);
  };
  $('modal').onmousedown = (e) => { if (e.button === 0 && e.target === $('modal')) close(); };
  $('modal').oncontextmenu = (e) => e.preventDefault();
  closeModal = close;
  onMount?.(close);
  return close;
}
const askText = (title, value = '', sel = [value.length, value.length], attrs = '') => new Promise((res) => {
  modal(`<h3>${esc(title)}</h3><input id="ask" value="${esc(value)}" ${attrs}><div class="row" style="margin-top:12px;justify-content:flex-end"><button id="ask-no">Cancel</button><button id="ask-ok" class="primary">OK</button></div>`, (close) => {
    const i = $('ask'); i.focus(); i.setSelectionRange(...sel);
    const done = (v) => { close(); res(v); };
    // OK with an empty box gives '', Cancel gives null
    $('ask-ok').onclick = () => done(i.value.trim());
    $('ask-no').onclick = () => done(null);
    i.onkeydown = (e) => { if (e.key === 'Enter') done(i.value.trim()); if (e.key === 'Escape') done(null); };
    $('modal').onmousedown = (e) => { if (e.button === 0 && e.target === $('modal')) done(null); };
  });
});
const confirmBox = (msg) => new Promise((res) => {
  modal(`<p>${esc(msg)}</p><div class="row" style="justify-content:flex-end"><button id="c-no">Cancel</button><button id="c-ok" class="primary">Delete</button></div>`, (close) => {
    $('c-ok').onclick = () => { close(); res(true); };
    $('c-no').onclick = () => { close(); res(false); };
  });
});

// ---------- welcome ----------
const vaultForm = () => `<div class="seg w-tabs"><button id="tab-create" class="on">New vault</button><button id="tab-join">Join with invite</button></div>
    <div class="set-group">
      <div class="set-row col"><span><b>Main folder</b><small>Where the notes are stored on this device</small></span><div class="row"><input id="w-path" placeholder="/home/you/Rhodon"><button id="w-browse">Browse</button></div></div>
      <div class="set-row col"><span><b>Vault name</b></span><input id="w-name" value="Vault"></div>
      <div class="set-row col" id="form-join" hidden><span><b>Invite</b><small>Paste the code you were sent</small></span><textarea id="w-invite" rows="4" placeholder="rhodon1:..."></textarea></div>
    </div>
    <div id="w-err" class="err"></div>
    <div class="row w-actions"><button id="w-go" class="primary">Create vault</button></div>`;
async function wireVaultForm() {
  let joinMode = false;
  const setMode = (j) => {
    joinMode = j;
    $('tab-create').classList.toggle('on', !j); $('tab-join').classList.toggle('on', j);
    $('form-join').hidden = !j;
    $('w-go').textContent = j ? 'Join vault' : 'Create vault';
  };
  $('tab-create').onclick = () => setMode(false);
  $('tab-join').onclick = () => setMode(true);
  $('w-invite').oninput = guard(async () => { const n = await inv('invite_name', { invite: $('w-invite').value.trim() }); if (n) $('w-name').value = n; });
  $('w-browse').onclick = guard(async () => { const d = await T.dialog.open({ directory: true }); if (d) $('w-path').value = d; });
  $('w-go').onclick = async () => {
    $('w-err').textContent = '';
    try {
      const main = $('w-path').value.trim(), name = $('w-name').value.trim();
      await drainWrites();
      if (joinMode) await inv('join_vault', { main, name, invite: $('w-invite').value.trim() });
      else await inv('create_vault', { main, name });
      location.reload();
    } catch (e) { $('w-err').textContent = String(e); }
  };
  try { $('w-path').value = await inv('default_dir'); } catch { $('w-path').value = ''; }
}
async function showWelcome(error) {
  document.body.classList.add('welcome');
  $('app').hidden = true; $('welcome').hidden = false;
  const notice = error ? `<p class="err" style="margin:0 2px 12px">Could not open ${esc(error.path || 'the last vault')}: ${esc(error.message || 'unknown error')}</p>` : '';
  $('welcome').firstElementChild.innerHTML = `<div class="set-head"><h3>Rhodon</h3></div><p class="muted w-sub">End-to-end encrypted notes. The server only ever sees ciphertext.</p>${notice}${vaultForm()}`;
  await wireVaultForm();
}
function showFatal(error) {
  console.error('[boot]', error);
  document.body.classList.add('welcome');
  $('app').hidden = true; $('welcome').hidden = false;
  $('welcome').firstElementChild.innerHTML = `<div class="set-head"><h3>Rhodon</h3></div><p class="err">Could not reach the app backend. Quit and reopen Rhodon.</p><p class="muted">${esc(String(error))}</p>`;
}

// ---------- file tree ----------
const baseName = (p) => p.split('/').pop().replace(/\.(md|canvas)$/, '');
const isBoard = (p) => p.endsWith('.canvas');
let dirs = [];
let drag = null;
const unread = new Set();
const presence = new Map();
const presenceSeen = new Map();
const peersOf = (id) => { const a = cur?.id === id ? cur.awareness : presence.get(id); return a ? [...a.getStates()].filter(([c, st]) => st.user && c !== a.clientID).map(([, st]) => st.user) : []; };
const peerDots = (id) => peersOf(id).map((u) => svg((AVATARS[u.icon] || AVATARS.raccoon).svg, `color:${esc(u.color)}`, esc(u.name), '', '0 0 32 32')).join('');
const svg = (inner, style, tip, cls = '', vb = '0 0 24 24') => `<span class="mark ${cls}" style="${style}" data-tip="${tip}"><svg viewBox="${vb}" fill="currentColor">${inner}</svg></span>`;
const tip = Object.assign(document.createElement('div'), { id: 'tip', hidden: true });
document.body.append(tip);
$('tree').addEventListener('mouseover', (e) => {
  const m = e.target.closest('.mark');
  tip.hidden = !m;
  if (!m) return;
  tip.textContent = m.dataset.tip;
  tip.style.background = getComputedStyle(m).color;
  tip.style.color = m.classList.contains('edit') ? 'var(--on-accent)' : '#fff';
  const r = m.getBoundingClientRect();
  tip.style.left = r.left + r.width / 2 - 10 + 'px'; tip.style.top = r.top - tip.offsetHeight - 6 + 'px';
});
$('tree').addEventListener('mouseleave', () => { tip.hidden = true; });
const dot = svg('<path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 0 0 0-1.41l-2.34-2.34a.996.996 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/>', 'color:var(--accent)', 'New edits', 'edit');

function buildTree() {
  const root = { dirs: {}, files: [] };
  const node = (parts) => parts.reduce((n, d) => (n.dirs[d] ||= { dirs: {}, files: [] }), root);
  for (const d of dirs) node(d.split('/'));
  for (const f of files) node(f.path.split('/').slice(0, -1)).files.push(f);
  return root;
}

const saveOpen = () => localStorage.setItem('open', JSON.stringify([...openFolders]));
const joinPath = (dir, name) => (dir ? dir + '/' : '') + name;
const call = async (cmd, args) => { try { await inv(cmd, args); await refreshFiles(); return true; } catch { return false; } };

function dragGhost(e, row) {
  const g = row.cloneNode(true);
  g.querySelector('.indent')?.remove();
  g.classList.remove('sel');
  // WebKitGTK snapshots the element in device pixels but GTK lays the drag icon
  // out in CSS pixels, so on a HiDPI screen the ghost shows up devicePixelRatio
  // times too large. Pre-shrink it and the hotspot to keep the icon row-sized.
  const k = 1 / (window.devicePixelRatio || 1);
  g.style.cssText = `position:fixed;top:-100px;left:0;width:max-content;max-width:200px;background:var(--panel);border:1px solid var(--line);box-shadow:0 4px 14px var(--shadow);transform:scale(${k});transform-origin:top left`;
  document.body.appendChild(g);
  e.dataTransfer.setDragImage(g, 10 * k, 14 * k);
  setTimeout(() => g.remove());
}

const wrap = (m) => (m ? `<span class="marks">${m}</span>` : '');

function renderTree() {
  const el = $('tree'); const rows = [];
  const marks = new Map(), dirMarks = new Map();
  for (const f of files) {
    const m = peerDots(f.id) + (unread.has(f.id) ? dot : '');
    marks.set(f.id, m);
    if (m) f.path.split('/').slice(0, -1).reduce((p, d) => (dirMarks.set(p += d, (dirMarks.get(p) || '') + m), p + '/'), '');
  }
  for (const r of flatten(buildTree(), openFolders)) {
    const row = document.createElement('div');
    row.draggable = true;
    if (r.kind === 'dir') {
      row.className = 'node folder' + (r.open ? ' open' : ''); row.style.cssText = toneStyle(r.hue);
      row.innerHTML = `${connectors(r)}${ICON.chev}${r.open ? ICON.folderOpen : ICON.folder}<span class="name">${esc(r.name)}</span>${wrap(r.open ? '' : dirMarks.get(r.path))}`;
      row.onclick = () => { r.open ? openFolders.delete(r.key) : openFolders.add(r.key); saveOpen(); renderTree(); };
      row.oncontextmenu = (e) => ctxMenu(e, { dir: r.path });
      row.ondragstart = (e) => { drag = { dir: r.path }; e.dataTransfer.effectAllowed = 'move'; dragGhost(e, row); e.dataTransfer.setData('text/plain', r.path); };
      dropTarget(row, r.path);
    } else {
      const f = r.file;
      row.className = 'node file' + (cur?.id === f.id ? ' sel' : '');
      if (r.depth) row.style.cssText = toneStyle(r.hues[r.depth - 1]);
      row.innerHTML = `${connectors(r)}${isBoard(f.path) ? ICON.board : ICON.note}<span class="name">${esc(baseName(f.path))}</span>${wrap(marks.get(f.id))}`;
      row.onclick = () => openFile(f.id);
      row.oncontextmenu = (e) => ctxMenu(e, { file: f });
      row.ondragstart = (e) => { drag = { file: f }; e.dataTransfer.effectAllowed = 'move'; dragGhost(e, row); e.dataTransfer.setData('text/plain', f.path); };
      dropTarget(row, r.dir);
    }
    rows.push(row);
  }
  const sig = rows.map((x) => x.className + x.style.cssText + x.innerHTML).join('\n');
  if (el._sig === sig) return;
  el._sig = sig; el.replaceChildren(...rows);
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
  if (target.dir !== undefined || !(target.file || target.items)) items.push(['New note here', () => newFile(dir)], ['New whiteboard here', () => newFile(dir, '.canvas')], ['New folder here', () => newFolder(dir)]);
  if (target.dir !== undefined) items.push(['Rename', () => renameDir(dir)], ['Delete folder', () => deleteDir(dir)]);
  if (target.file) items.push(['Rename', () => renameFile(target.file)], ['Version history', () => showHistory(target.file)], ['Delete', () => deleteFile(target.file)]);
  if (target.items) items.push(...target.items);
  const m = $('ctx'); m.innerHTML = '';
  for (const [label, fn] of items) {
    const it = document.createElement('div'); it.className = 'ctx-item'; it.textContent = label;
    it.onclick = () => { closeCtx(); fn(); };
    m.appendChild(it);
  }
  m.hidden = false;
  const k = side.getBoundingClientRect().width / side.offsetWidth || 1;
  m.style.left = Math.min(e.clientX, innerWidth - 190 * k) / k + 'px';
  m.style.top = Math.min(e.clientY, innerHeight - (items.length * 28 + 10) * k) / k + 'px';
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
  refreshBacklinks();
}

// a new note lands next to the open one, named Untitled until renamed from the title bar
const uniquePath = (dir, name, ext = '.md') => {
  const taken = new Set(files.map((f) => f.path));
  let p;
  for (let n = 1; taken.has(p = joinPath(dir, n === 1 ? `${name}${ext}` : `${name} ${n}${ext}`)); n++);
  return p;
};
async function newFile(dir = cur?.path.includes('/') ? cur.path.slice(0, cur.path.lastIndexOf('/')) : '', ext = '.md') {
  // the name comes first; left empty it is Untitled, and a name that is taken gets a number
  const name = await askText(ext === '.canvas' ? 'New whiteboard' : 'New note', '', undefined, 'placeholder="Untitled"');
  if (name === null) return;
  const p = uniquePath(dir, name.replace(/\.(md|canvas)$/, '').replace(/^\/+|\/+$/g, '') || 'Untitled', ext);
  if (dir) { openFolders.add(dir + '/'); saveOpen(); }
  try {
    const id = await inv('create_file', { path: p });
    await refreshFiles();
    await openFile(id);
  } catch {}
}
$('btn-new').onclick = () => newFile();
const renameCurrent = () => { const f = cur && files.find((x) => x.id === cur.id); if (f) renameFile(f); };
$('title').onclick = renameCurrent;
async function newFolder(parent) {
  const n = await askText(parent ? `New folder in ${parent}` : 'New folder', '');
  if (!n) return;
  if (parent) { openFolders.add(parent + '/'); saveOpen(); }
  await call('create_dir', { path: joinPath(parent, n.replace(/^\/+|\/+$/g, '')) });
}
// renaming keeps the item in its folder; the box holds just the name (no .md or .canvas)
const dirOf = (p) => p.slice(0, p.lastIndexOf('/') + 1);
async function askName(title, path) {
  const old = path.slice(dirOf(path).length);
  const name = await askText(title, old, [0, old.length]);
  if (!name?.trim() || !name.includes('/')) return name?.trim() && dirOf(path) + name.trim();
  toast('A name cannot contain "/"', { error: true });
}
async function renameFile(f) {
  const ext = isBoard(f.path) ? '.canvas' : '.md';
  const shown = f.path.slice(0, -ext.length);
  const p = await askName('Rename', shown);
  if (!p || p === shown) return;
  await call('rename_file', { id: f.id, path: p.endsWith(ext) ? p : p + ext });
}
async function renameDir(d) {
  const p = await askName('Rename folder', d);
  if (!p || p === d) return;
  await call('rename_dir', { from: d, to: p });
}
// deleted notes go to the local trash; the toast offers to restore exactly the ones this delete trashed
async function deleteWithUndo(cmd, args, label) {
  const before = new Set((await inv('list_trash')).map((t) => t.key));
  const wasOpen = cur?.id;
  if (!(await call(cmd, args))) return;
  const keys = (await inv('list_trash')).map((t) => t.key).filter((k) => !before.has(k));
  if (!keys.length) return;
  toast(`Deleted ${label}`, { action: ['Undo', guard(async () => {
    const ids = [];
    for (const key of keys) ids.push(await inv('restore_trash', { key }));
    await refreshFiles();
    if (wasOpen && !cur && ids.length === 1) openFile(ids[0]);
  })] });
}
const deleteFile = (f) => deleteWithUndo('delete_file', { id: f.id }, baseName(f.path));
async function deleteDir(d) {
  if (!(await confirmBox(`Delete folder ${d} and everything in it? This syncs to everyone.`))) return;
  await deleteWithUndo('delete_dir', { path: d }, d);
}

// ---------- editor ----------
const hl = HighlightStyle.define([
  { tag: t.heading1, fontSize: '1.5em', fontWeight: 'bold', color: 'var(--head)' },
  { tag: t.heading2, fontSize: '1.3em', fontWeight: 'bold', color: 'var(--head)' },
  { tag: t.heading3, fontSize: '1.15em', fontWeight: 'bold', color: 'var(--head)' },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: 'bold' },
  { tag: t.strong, fontWeight: 'bold' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--accent)' },
  { tag: t.monospace, color: 'var(--code-fg)', fontFamily: 'ui-monospace, "JetBrains Mono", monospace' },
  { tag: [t.processingInstruction, t.meta, t.quote], color: 'var(--muted)' },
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
      if (editorShown()) view.focus();
    }
  }
}

const wikiComplete = wikiCompletion({ getIndex: () => refreshIndex(), getPath: () => cur?.path });
const followNote = (name) => { followWikilink(name).catch(() => {}); };
const [wikiPlugin, wikiClick] = wikiLinkExtensions(followNote);
const [extLinkPlugin, extLinkClick] = externalLinkExtensions((url) => fire('open_url', { url }));
const searchTag = (name) => {
  $('q').value = '#' + name;
  $('q').oninput();
  $('q').focus();
};
const [tagPlugin, tagClick] = tagExtensions(searchTag);

marked.use({
  // a newline in the editor is a line break in the preview, as in Obsidian
  breaks: true,
  // blank source lines become blank lines in the preview, so blocks sit where they do in the editor;
  // a gap holds the newlines between two blocks, less the one that ends the first block's last line
  // the editor takes "- []" as an open task too; markdown needs "- [ ]"
  hooks: { preprocess: (md) => md.replace(/^((?:[ \t]*>[ \t]?)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[\](?=[ \t]|$)/gm, '$1[ ]'), processAllTokens: (tokens) => { tokens.forEach((t, i) => { if (t.type === 'space') t.blank = (t.raw.match(/\n/g) || []).length - (i && !tokens[i - 1].raw.endsWith('\n') ? 1 : 0); }); return tokens; } },
  renderer: { space: ({ blank }) => '<div class="blank"></div>'.repeat(Math.max(0, blank || 0)), html: ({ text }) => esc(text), checkbox: ({ checked }) => `<input type="checkbox" class="cm-task-box"${checked ? ' checked' : ''}>` },
  extensions: [
    {
      name: 'wikilink', level: 'inline',
      start: (src) => src.indexOf('[['),
      tokenizer(src) { const m = /^\[\[([^\]\n]+)\]\]/.exec(src); return m && { type: 'wikilink', raw: m[0], link: m[1] }; },
      renderer({ link }) {
        const { note, section, alias } = parseWikiLink(link);
        const label = alias || [note, section].filter(Boolean).join(' > ');
        return `<a class="wikilink" data-wiki="${esc(link)}">${esc(label)}</a>`;
      },
    },
    {
      name: 'tag', level: 'inline',
      start: (src) => src.search(/(?<=^|[\s([{"'])#[\p{L}\p{N}_/-]+/u),
      tokenizer(src) { const m = /^#([\p{L}\p{N}_/-]+)/u.exec(src); return m && /[\p{L}_/-]/u.test(m[1]) ? { type: 'tag', raw: m[0], name: m[1] } : undefined; },
      renderer: ({ name }) => `<a class="cm-tag" data-tag="${esc(name)}">#${esc(name)}</a>`,
    },
    {
      name: 'emoji', level: 'inline',
      start: (src) => src.search(/:[a-z0-9_+-]+:/i),
      tokenizer(src) { const m = /^:([a-z0-9_+-]+):/i.exec(src); const c = m && hasEmoji(m[1].toLowerCase()) && getEmoji(m[1].toLowerCase()); return c ? { type: 'emoji', raw: m[0], char: c } : undefined; },
      renderer: ({ char }) => char,
    },
  ],
});
let previewOn = false;
let split = false;
// the editor is visible on its own or beside the preview
const editorShown = () => !previewOn || split;
const emptyPane = (msg) => msg ? `<div class="md"><p class="muted" style="padding:24px">${esc(msg)}</p></div>` : '';
const SHORTCUTS = [['Ctrl+P', 'Open a note'], ['Ctrl+N', 'New note'], ['Ctrl+Shift+F', 'Search all notes']];
const emptyState = (msg) => mobile ? `<div class="empty"><p>${esc(msg || 'Open the menu to pick a note')}</p></div>` : `<div class="empty">${msg ? `<p>${esc(msg)}</p>` : ''}<dl>${SHORTCUTS.map(([k, d]) => `<dt><kbd>${k}</kbd></dt><dd>${d}</dd>`).join('')}</dl></div>`;
const imageCache = new Map();
let imgTimer;
async function loadPreviewImage(img) {
  const path = img.dataset.localSrc;
  try {
    const src = await liveImage(path);
    if (!src) throw new Error('unreadable');
    if (img.isConnected) img.src = src;
  } catch {
    if (!img.isConnected) return;
    const span = document.createElement('span');
    span.className = 'img-blocked';
    span.textContent = img.alt || path;
    img.replaceWith(span);
  }
}
function hydratePreviewImages() {
  for (const img of $('preview').querySelectorAll('img[data-local-src]')) loadPreviewImage(img);
}
function renderPreview(doc) {
  if (!previewOn) return;
  if (!cur?.view) { $('preview').innerHTML = emptyPane('No note open'); return; }
  const text = doc ? doc.toString() : cur.view.state.doc.toString();
  $('preview').innerHTML = '<div class="md">' + sanitizePreviewHtml(marked.parse(text)) + '</div>';
  hydratePreviewImages();
}
$('preview').onclick = (e) => {
  if (e.target.classList.contains('cm-task-box')) {
    e.preventDefault();
    if (!cur?.view) return;
    const n = [...$('preview').querySelectorAll('.cm-task-box')].indexOf(e.target);
    const { state } = cur.view;
    for (let i = 1, k = 0; i <= state.doc.lines; i++) {
      const line = state.doc.line(i), t = taskInfo(line);
      if (!t || inCodeAt(state, line.from) || k++ !== n) continue;
      cur.view.dispatch({ changes: { from: t.flagFrom, to: t.flagTo, insert: t.checked ? ' ' : 'x' } });
      break;
    }
    return;
  }
  const a = e.target.closest('a'); if (!a) return;
  e.preventDefault();
  if (a.dataset.tag) { searchTag(a.dataset.tag); }
  else if (a.dataset.wiki) { followNote(a.dataset.wiki); }
  else if (/^(https?:|mailto:)/.test(a.getAttribute('href') || '')) fire('open_url', { url: a.getAttribute('href') });
};
function setPreview(on, sideBySide = false) {
  if (cal || cur?.board) return;
  previewOn = on; split = on && sideBySide;
  $('preview').hidden = !on; $('editor').hidden = !editorShown();
  document.querySelector('main').classList.toggle('split', split);
  $('btn-preview').classList.toggle('on', on && !split);
  $('btn-split').classList.toggle('on', split);
  if (on) renderPreview();
  // on a phone, focusing would pop up the keyboard
  if (editorShown() && !embedded) cur?.view?.focus();
}
$('btn-preview').onclick = () => setPreview(!previewOn || split);
$('btn-split').onclick = () => setPreview(!split, !split);

function renderCount(doc) {
  const text = doc ? doc.toString() : cur?.view ? cur.view.state.doc.toString() : '';
  if (!settings.words || !text.trim()) { $('count').textContent = ''; return; }
  const { words } = countWords(text);
  $('count').textContent = words.toLocaleString() + (words === 1 ? ' word' : ' words');
}

function closeCurrent(msg) {
  if (!cur) return;
  cur.view?.destroy(); cur.board?.destroy(); cur.awareness.destroy(); cur.ydoc.destroy(); cur = null;
  // Both panes are cleared so a closed note can never leave its preview behind.
  // The notice goes into the pane the reader is actually looking at.
  $('editor').innerHTML = editorShown() ? emptyState(msg) : '';
  $('preview').innerHTML = previewOn && !split ? emptyPane(msg || 'No note open') : '';
  $('title').textContent = 'No note open';
  $('btn-links').hidden = true;
  renderCount();
  renderTree();
}

// vault images for the preview and the editor's live preview, read once
// as blob: URLs, so every redraw reuses WebKit's decoded image instead of parsing megabytes of data: URL again
const blobUrl = (data) => URL.createObjectURL(new Blob([fromB64(data.slice(data.indexOf(',') + 1))], { type: data.slice(5, data.indexOf(';')) }));
const liveImage = (src) => {
  const path = vaultPath(src);
  if (!path) return Promise.resolve(null);
  if (!imageCache.has(path)) imageCache.set(path, quietInv('read_image', { path }).then(blobUrl).catch(() => { imageCache.delete(path); return null; }));
  return Promise.resolve(imageCache.get(path));
};
// live preview also takes the rendered view's font, so editing and reading look alike
const liveExt = (on) => on !== false ? [livePreview(liveImage), EditorView.editorAttributes.of({ class: 'cm-live' })] : [];

const editorExtensions = (undoKeys, vaultExts, onChange) => [
  keymap.of([...closeBracketsKeymap, ...undoKeys, ...defaultKeymap, indentWithTab]),
  drawSelection(), EditorView.lineWrapping, markdownSupport, syntaxHighlighting(hl),
  closeBrackets(), markdownBrackets, markdownPairing,
  ...vaultExts, extLinkPlugin, extLinkClick, emojiPlugin, taskPlugin, taskKeymap, editingKeymap, tableField, tableKeymap,
  spellCompartment.of(EditorView.contentAttributes.of(spellcheckAttrs(settings.spellcheck))),
  liveCompartment.of(liveExt(settings.live)),
  EditorView.updateListener.of((u) => { if (u.docChanged) { renderCount(u.state.doc); renderPreview(u.state.doc); onChange?.(); } }),
];

// images pasted, dropped or picked become synced vault attachments, linked at the cursor
async function insertImages(view, files) {
  for (const f of files) {
    if (f.size > 8 * 1024 * 1024) { toast(`${f.name || 'Image'} is larger than 8 MB`, { error: true }); continue; }
    const path = await inv('save_attachment', { name: f.name || 'image', data: toB64(new Uint8Array(await f.arrayBuffer())) }).catch(() => null);
    if (!path || !view.dom.isConnected) continue;
    // the image gets a paragraph of its own after the cursor's line, never splitting it, with blank lines
    // around it so markdown does not fold it into the text; the cursor goes below so it shows as a picture
    const doc = view.state.doc, line = doc.lineAt(view.state.selection.main.head);
    const blank = !line.text.trim();
    const before = blank ? (line.number > 1 && doc.line(line.number - 1).text.trim() ? '\n' : '') : '\n\n';
    const next = line.number < doc.lines ? doc.line(line.number + 1).text : null;
    // the cursor lands on the blank line below: a new one, or the one already there
    const reuse = next !== null && !next.trim();
    const at = blank ? line.from : line.to, insert = `${before}![](${path})${reuse ? '' : '\n'}`;
    view.dispatch({ changes: { from: at, to: blank ? line.to : at, insert }, selection: { anchor: at + insert.length + (reuse ? 1 : 0) }, scrollIntoView: true, userEvent: 'input' });
  }
}
const imagesOf = (list) => [...(list || [])].filter((f) => f.type.startsWith('image/'));
const imageDrop = EditorView.domEventHandlers({
  paste(e, view) { const f = imagesOf(e.clipboardData?.files); if (!f.length) return false; e.preventDefault(); insertImages(view, f); return true; },
  drop(e, view) {
    const f = imagesOf(e.dataTransfer?.files); if (!f.length) return false;
    e.preventDefault();
    const at = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (at != null) view.dispatch({ selection: { anchor: at } });
    insertImages(view, f); return true;
  },
});
function pickImage(view) {
  const input = document.createElement('input');
  input.type = 'file'; input.accept = 'image/*';
  input.onchange = () => insertImages(view, imagesOf(input.files));
  input.click();
}

// formatting commands for the phone app's bar above the keyboard (Kotlin calls embed.format)
const yRun = (key) => yUndoManagerKeymap.find((k) => k.key === key).run;
const FORMAT = {
  task: toggleTaskLine, heading: cycleHeading, bold: wrapWith('**'), italic: wrapWith('_'), bullet: toggleBullet, link: wrapWith('[[', ']]'), image: pickImage,
  numbered: toggleNumbered, quote: toggleQuote, strike: wrapWith('~~'), code: wrapWith('`'), tag: wrapWith('#', ''), indent: indentMore, outdent: indentLess,
  // vault notes undo through Yjs, loose files through CodeMirror's history
  undo: (v) => (cur?.id ? yRun('Mod-z') : undo)(v), redo: (v) => (cur?.id ? yRun('Mod-y') : redo)(v),
};

// The app's own right-click menu everywhere on the desktop, never the browser's: the editor gets
// clipboard and formatting, text fields the clipboard, other selected text Copy. The phone keeps its own.
const pasteText = () => backend('clipboard_text').then((t) => t ?? '');
function editorMenu(v) {
  const { from, to, empty } = v.state.selection.main;
  const run = (cmd) => () => { v.focus(); FORMAT[cmd](v); };
  return [
    ...(empty ? [] : [['Cut', () => navigator.clipboard.writeText(v.state.sliceDoc(from, to)).then(() => v.dispatch(v.state.replaceSelection('')))], ['Copy', () => navigator.clipboard.writeText(v.state.sliceDoc(from, to))]]),
    ['Paste', () => pasteText().then((t) => { v.focus(); if (t) v.dispatch(v.state.replaceSelection(t)); })],
    ['Bold', run('bold')], ['Italic', run('italic')], ['Strikethrough', run('strike')], ['Code', run('code')], ['Link to note', run('link')],
    ['Heading', run('heading')], ['Bullet list', run('bullet')], ['Numbered list', run('numbered')], ['Task (Ctrl+Enter)', run('task')], ['Quote', run('quote')],
  ];
}
function fieldMenu(f) {
  const { selectionStart: s, selectionEnd: en } = f, picked = f.value.slice(s, en);
  const put = (t) => { f.focus(); f.setRangeText(t, s, en, 'end'); f.dispatchEvent(new Event('input', { bubbles: true })); };
  return [
    ...(picked && !f.readOnly ? [['Cut', () => navigator.clipboard.writeText(picked).then(() => put(''))]] : []),
    ...(picked ? [['Copy', () => navigator.clipboard.writeText(picked)]] : []),
    ...(f.readOnly || f.disabled ? [] : [['Paste', () => pasteText().then(put)]]),
  ];
}
document.addEventListener('contextmenu', (e) => {
  if (mobile) return;
  e.preventDefault();
  const field = e.target.closest('input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea');
  const picked = String(window.getSelection() || '');
  const items = cur?.view && e.target.closest('.cm-content') ? editorMenu(cur.view)
    : field && field.selectionStart !== null ? fieldMenu(field)
    : picked ? [['Copy', () => navigator.clipboard.writeText(picked)]] : [];
  if (items.length) ctxMenu(e, { items });
});

// a .md file outside any vault, opened from the file manager: plain local file, no sync
async function showLoose(path) {
  document.body.classList.add('loose');
  $('welcome').hidden = true; $('app').hidden = false;
  const shown = path;
  $('title').textContent = shown;
  let text;
  try { text = await inv('read_loose'); } catch (e) { $('editor').innerHTML = `<p class="muted" style="padding:24px">${esc(String(e))}</p>`; return; }
  let timer, saved = text;
  const save = async () => {
    clearTimeout(timer);
    const t = cur.view.state.doc.toString();
    if (t === saved) return;
    await inv('write_loose', { text: t });
    saved = t; $('title').textContent = shown;
  };
  const autosave = () => { clearTimeout(timer); timer = setTimeout(() => save().catch((e) => { $('title').textContent = 'Not saved: ' + e; }), 500); };
  cur = { id: null, path, save };
  cur.view = new EditorView({ parent: $('editor'), state: EditorState.create({ doc: text, extensions: [history(), ...editorExtensions(historyKeymap, [tagPlugin], autosave)] }) });
  // another program may have changed the file while we were in the background
  window.addEventListener('focus', guard(async () => {
    const disk = await inv('read_loose');
    if (disk === saved) return;
    const load = () => { saved = disk; cur.view.dispatch({ changes: { from: 0, to: cur.view.state.doc.length, insert: disk } }); clearTimeout(timer); };
    if (cur.view.state.doc.toString() === saved) load();
    else toast('This file changed on disk', { action: ['Load it', load] });
  }));
  // launch arguments are used once, so a reload opens the vault
  $('btn-to-vaults').onclick = guard(async () => { await save(); location.reload(); });
  renderCount(cur.view.state.doc);
  cur.view.focus();
}

async function openFile(id) {
  const f = files.find((x) => x.id === id); if (!f) return;
  drawer(false);
  if (cur?.id === id) return;
  unread.delete(id);
  closeCurrent();
  closeCalendar();
  const ydoc = new Y.Doc();
  const awareness = new SafeAwareness(ydoc);
  // This note now has a live awareness; drop the background copy if any.
  presence.get(id)?.destroy(); presence.delete(id); presenceSeen.delete(id);
  awareness.setLocalStateField('user', { name: me.name, color: me.color, icon: settings.avatar, colorLight: me.color + '44' });
  const mine = { id, path: f.path, ydoc, awareness, view: null };
  cur = mine;
  localStorage.setItem(lastKey, id);
  $('title').textContent = f.path; renderTree();
  ydoc.on('update', (u, origin) => { if (origin !== 'remote') fire('doc_update', { id, update: toB64(u) }); });
  awareness.on('update', ({ added, updated, removed }, origin) => {
    if (origin === 'remote') { if (added.length) awareness.setLocalState(awareness.getLocalState()); return; }
    fire('aware_update', { doc: id, update: toB64(encodeAwarenessUpdate(awareness, added.concat(updated, removed))) });
  });
  awareness.on('change', renderTree);
  awareness.setLocalState(awareness.getLocalState());
  let state;
  try { state = await inv('open_doc', { id }); }
  catch {
    if (cur === mine) closeCurrent('This note could not be opened.');
    return;
  }
  if (cur !== mine) return;
  Y.applyUpdate(ydoc, fromB64(state), 'remote');
  if (isBoard(f.path)) {
    setPreview(false);
    $('editor').replaceChildren();
    mine.board = mountBoard($('editor'), ydoc, boardUi(id));
    renderTree(); renderCount();
    return;
  }
  const ytext = ydoc.getText('t');
  const undo = new Y.UndoManager(ytext);
  $('editor').replaceChildren();
  mine.view = new EditorView({
    parent: $('editor'),
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        ...editorExtensions(yUndoManagerKeymap, [autocompletion({ override: [wikiComplete] }), wikiPlugin, wikiClick, tagPlugin, tagClick, imageDrop]),
        yCollab(ytext, awareness, { undoManager: undo }),
      ],
    }),
  });
  renderPreview();
  if (editorShown()) mine.view.focus();
  renderTree();
  renderCount(mine.view.state.doc);
  refreshBacklinks();
}

// ---------- calendar ----------
// the vault's one calendar doc: loaded once, small in the sidebar, in full in place of a note
const calDoc = new Y.Doc();
calDoc.on('update', (u, origin) => { if (origin !== 'remote') fire('doc_update', { id: CALENDAR_ID, update: toB64(u) }); });
let calLoad = null;
const loadCalendar = () => calLoad ??= inv('open_doc', { id: CALENDAR_ID }).then((state) => {
  Y.applyUpdate(calDoc, fromB64(state), 'remote');
  if (!embedded) mountMiniCalendar($('mini-cal'), calDoc, openCalendar);
  checkReminders(); scheduleReminders();
  calDoc.on('update', () => { checkReminders(); scheduleReminders(); });
  setInterval(checkReminders, 30000);
}).catch((e) => { calLoad = null; throw e; });

// A due reminder shows in the app (a toast that opens its day) and as a desktop notification.
// The phone gets the next two weeks instead, so Android can notify while Rhodon is closed.
function checkReminders() {
  const now = Date.now(), seen = new Set(JSON.parse(localStorage.getItem('reminded') || '[]'));
  // shortcut: reminders missed by over 15 minutes (app closed) only show in the calendar's bell, not as a toast
  const due = reminders(calDoc.getMap('events'), now - 15 * 60000, now).filter((x) => !seen.has(x.key));
  for (const x of due) {
    seen.add(x.key);
    toast(`${x.title}, ${x.body}`, { action: ['Open', () => openCalendar(x.date)] });
    if (!embedded) quietInv('notify', { title: x.title, body: x.body }).catch(() => {});
  }
  if (due.length) localStorage.setItem('reminded', JSON.stringify([...seen].slice(-300)));
}
let scheduleTimer;
const scheduleReminders = () => {
  if (!embedded) return;
  clearTimeout(scheduleTimer);
  scheduleTimer = setTimeout(() => { const now = Date.now(); quietInv('notify_schedule', { items: reminders(calDoc.getMap('events'), now, now + 14 * 864e5).slice(0, 100) }).catch(() => {}); }, 2000);
};
let cal = null;
async function openCalendar(date) {
  drawer(false);
  if (cal) { cal.view?.show(date || cal.date); return; }
  const from = cur?.id;
  closeCurrent(); setPreview(false);
  const mine = cal = { view: null, date, from };
  localStorage.setItem(lastKey, CALENDAR_ID);
  $('title').textContent = 'Calendar'; document.body.classList.add('cal-open');
  try { await loadCalendar(); } catch { if (cal === mine) closeCalendar('The calendar could not be opened.'); return; }
  if (cal !== mine) return;
  $('editor').replaceChildren();
  mine.view = mountCalendar($('editor'), calDoc, { dialog: dlg, toast, files: () => files, openNote: openFile, date });
}
function closeCalendar(msg) {
  if (!cal) return;
  // an event being edited belongs to the calendar (on the phone the drawer opens over it)
  if (!$('modal').hidden) closeModal();
  cal.view?.destroy(); cal = null;
  $('editor').innerHTML = emptyState(msg);
  $('title').textContent = 'No note open'; document.body.classList.remove('cal-open');
}

// ---------- whiteboards ----------
async function saveBoardImage(f) {
  if (f.size > 8 * 1024 * 1024) { toast(`${f.name || 'Image'} is larger than 8 MB`, { error: true }); return null; }
  return inv('save_attachment', { name: f.name || 'image', data: toB64(new Uint8Array(await f.arrayBuffer())) }).catch(() => null);
}
// what a board needs from the app: notes to link, images to show and upload
const boardUi = (id) => ({
  key: 'board:' + id,
  files: () => files,
  openNote: (nid) => openFile(nid),
  markdown: (text) => sanitizePreviewHtml(marked.parse(text)),
  noteText: async (nid) => { const d = new Y.Doc(); Y.applyUpdate(d, fromB64(await quietInv('open_doc', { id: nid }))); const t = d.getText('t').toString(); d.destroy(); return t; },
  loadImage: liveImage,
  saveImage: saveBoardImage,
  pickImage: () => new Promise((res) => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
    input.onchange = () => { const f = imagesOf(input.files)[0]; res(f ? saveBoardImage(f) : null); };
    input.click();
  }),
  ask: (title, value) => askText(title, value),
  pickNote: () => new Promise((res) => {
    modal(`<input id="pn" placeholder="Note for the card..."><div id="pn-list" style="margin-top:8px;max-height:50vh;overflow:auto"></div>`, (close) => {
      const notes = files.filter((f) => !isBoard(f.path));
      const done = (nid) => { res(nid); close(); };
      const draw = () => {
        const q = $('pn').value.toLowerCase();
        const list = notes.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 50);
        $('pn-list').innerHTML = list.map((f) => `<div class="sw-item" data-id="${esc(f.id)}">${esc(f.path)}</div>`).join('') || '<div class="muted">No match</div>';
        $('pn-list').querySelectorAll('.sw-item').forEach((x) => (x.onclick = () => done(x.dataset.id)));
      };
      $('pn').oninput = draw;
      $('pn').onkeydown = (e) => { if (e.key === 'Escape') done(null); if (e.key === 'Enter') $('pn-list').querySelector('.sw-item')?.click(); };
      $('modal').onmousedown = (e) => { if (e.button === 0 && e.target === $('modal')) done(null); };
      $('pn').focus(); draw();
    });
  }),
});

// ---------- backlinks ----------
// a title-bar pill counts the notes that link to the open one; it lists them with the linking lines
let linksTimer;
async function refreshBacklinks() {
  const path = cur?.id && cur.path;
  const items = path ? await quietInv('backlinks', { path }).catch(() => []) : [];
  if ((cur?.id && cur.path) !== path) return;
  $('btn-links').hidden = !items.length;
  $('btn-links').lastElementChild.textContent = items.length;
  $('btn-links').onclick = () => dlg('Linked from', `<div class="set-group">${items.map((h) => `<div class="set-row pick" data-id="${esc(h.id)}">${ICON.note}<span><b>${esc(baseName(h.path))}</b>${h.lines.map((l) => `<small>${esc(l.t)}</small>`).join('')}</span></div>`).join('')}</div>`, (close) => {
    document.querySelectorAll('#modal [data-id]').forEach((el) => { el.onclick = () => { close(); openFile(el.dataset.id); }; });
  });
}

// ---------- search / switcher ----------
let sTimer, hitSel = -1, searchSeq = 0;
const hlTerms = (text, terms) => {
  if (!terms.length) return esc(text);
  const re = new RegExp('(' + terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi');
  return text.split(re).map((p, i) => (i % 2 ? `<mark>${esc(p)}</mark>` : esc(p))).join('');
};
const selectHit = (i) => {
  const els = [...$('results').querySelectorAll('.res')];
  if (!els.length) return;
  hitSel = Math.max(0, Math.min(i, els.length - 1));
  els.forEach((e, j) => e.classList.toggle('active', j === hitSel));
  els[hitSel].scrollIntoView({ block: 'nearest' });
};
const clearSearch = () => { searchSeq++; $('q').value = ''; $('results').hidden = true; $('tree').hidden = false; hitSel = -1; };
$('q').oninput = () => {
  clearTimeout(sTimer);
  const q = $('q').value.trim();
  if (!q) { clearSearch(); return; }
  const seq = ++searchSeq;
  sTimer = setTimeout(async () => {
    let hits;
    try { hits = await inv('search', { q }); }
    catch { if (seq === searchSeq) { $('tree').hidden = true; $('results').hidden = false; $('results').innerHTML = '<p class="err" style="padding:8px">Search failed. See the error above.</p>'; } return; }
    if (seq !== searchSeq) return; // a newer query owns the panel now
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    $('tree').hidden = true; $('results').hidden = false;
    $('results').innerHTML = hits.length
      ? `<div class="res-head">${hits.length} ${hits.length === 1 ? 'note' : 'notes'}</div>` + hits.map((h) => {
        const dir = h.path.includes('/') ? h.path.slice(0, h.path.lastIndexOf('/')) : '';
        const more = h.count > h.lines.length ? `<div class="res-more">+${h.count - h.lines.length} more</div>` : '';
        return `<div class="res${cur?.id === h.id ? ' sel' : ''}" data-id="${h.id}"><div class="res-title">${ICON.note}<span class="res-name">${hlTerms(baseName(h.path), terms)}</span>${dir ? `<span class="res-dir">${esc(dir)}</span>` : ''}</div>${h.lines.map((l) => `<div class="res-line"><span class="res-n">${l.n}</span><span class="res-t">${hlTerms(l.t, terms)}</span></div>`).join('')}${more}</div>`;
      }).join('')
      : '<p class="muted" style="padding:8px">No matches</p>';
    $('results').querySelectorAll('.res').forEach((e) => (e.onclick = () => openFile(e.dataset.id)));
    hitSel = -1; selectHit(0);
  }, 150);
};
$('q').onkeydown = (e) => {
  if ($('results').hidden) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); selectHit(hitSel + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); selectHit(hitSel - 1); }
  else if (e.key === 'Enter') { const el = $('results').querySelectorAll('.res')[hitSel]; if (el) openFile(el.dataset.id); }
  else if (e.key === 'Escape') clearSearch();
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
      else if (e.key === 'Enter') { const q = $('sw').value.trim(); close(); if (list[sel]) openFile(list[sel].id); else if (q) inv('create_file', { path: q }).then((id) => refreshFiles().then(() => openFile(id))).catch(() => {}); }
    };
  });
}

document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || $('app').hidden || document.body.classList.contains('loose')) return;
  if (e.key === 'p') { e.preventDefault(); switcher(); }
  else if (e.key === 'n') { e.preventDefault(); newFile(); }
  else if (e.key === 'F' || (e.shiftKey && e.key === 'f')) { e.preventDefault(); $('q').focus(); }
});

// ---------- invite / settings ----------
const XICON = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
const dlg = (title, body, onMount, side) => modal(`${side ? '<div class="set-split fit no-themes"><div class="set-left">' : ''}<div class="set-head"><h3>${title}</h3><span class="muted esc-hint" style="font-size:12px;margin-left:auto;margin-right:10px">Esc to close</span><button id="d-x" class="icon" title="Close" aria-label="Close">${XICON}</button></div>${body}${side ? `</div><div class="set-right set-form">${side}</div></div>` : ''}`, (close) => {
  const end = () => { document.removeEventListener('keydown', onKey, true); close(); };
  function onKey(e) {
    if ($('modal').hidden || $('modal').classList.contains('closing')) document.removeEventListener('keydown', onKey, true);
    else if (e.key === 'Escape') { e.preventDefault(); end(); }
  }
  document.addEventListener('keydown', onKey, true);
  $('d-x').onclick = end;
  onMount(end);
});
async function showTrash() {
  const items = await inv('list_trash');
  const body = items.length
    ? `<div class="set-group">${items.map((t, i) => `<div class="set-row"><span><b>${esc(t.path)}</b><small>${esc(new Date(t.deleted_at * 1000).toLocaleString())}</small></span><button data-restore="${i}">Restore</button><button data-purge="${i}">Delete</button></div>`).join('')}</div><div class="row" style="justify-content:flex-end;margin-top:12px"><button id="trash-empty">Empty trash</button></div>`
    : '<p class="muted">Trash is empty. Deleted notes are kept here on this device.</p>';
  dlg('Trash', body, (close) => {
    document.querySelectorAll('[data-restore]').forEach((b) => (b.onclick = guard(async () => {
      await inv('restore_trash', { key: items[b.dataset.restore].key });
      await refreshFiles();
      close();
      showTrash();
    })));
    document.querySelectorAll('[data-purge]').forEach((b) => (b.onclick = guard(async () => {
      await inv('purge_trash', { key: items[b.dataset.purge].key });
      close();
      showTrash();
    })));
    if ($('trash-empty')) $('trash-empty').onclick = guard(async () => {
      await inv('empty_trash');
      close();
      showTrash();
    });
  });
}

// earlier versions of a note, kept on this device; restoring one syncs like an edit
async function showHistory(f) {
  const versions = await inv('history', { id: f.id });
  const when = (ts) => new Date(ts * 1000).toLocaleString();
  const body = versions.length
    ? `<div class="set-group">${versions.map((v, i) => `<div class="set-row pick" data-v="${i}"><span><b>${esc(when(v.ts))}</b><small>${v.size.toLocaleString()} bytes${i === 0 ? ', current' : ''}</small></span>${i ? `<button data-restore="${i}">Restore</button>` : ''}</div>`).join('')}</div><pre id="h-text" class="history-text" hidden></pre>`
    : '<p class="muted">No versions yet. A version is kept at most every ten minutes while the note changes.</p>';
  dlg(`History of ${esc(baseName(f.path))}`, body, (close) => {
    document.querySelectorAll('[data-v]').forEach((r) => (r.onclick = guard(async (e) => {
      if (e.target.closest('button')) return;
      document.querySelectorAll('[data-v]').forEach((x) => x.classList.toggle('active', x === r));
      $('h-text').textContent = await inv('version_text', { id: f.id, ts: versions[r.dataset.v].ts });
      $('h-text').hidden = false;
    })));
    document.querySelectorAll('[data-restore]').forEach((b) => (b.onclick = guard(async () => {
      await inv('restore_version', { id: f.id, ts: versions[b.dataset.restore].ts });
      close();
      toast(`Restored the version from ${when(versions[b.dataset.restore].ts)}`);
    })));
  });
}

$('btn-vaults').onclick = guard(async () => {
  const vs = await inv('list_vaults');
  const backup = await inv('backup_state').catch(() => ({}));
  const DB = '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M2 20h20v-4H2v4zm2-3h2v2H4v-2zM2 4v4h20V4H2zm4 3H4V5h2v2zm-4 7h20v-4H2v4zm2-3h2v2H4v-2z"/></svg>';
  const CHECK = '<svg class="vcheck" viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';
  const PLUS = '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z"/></svg>';
  const BIN = '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>';
  const INTO = '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M19 15v4H5v-4H3v6h18v-6zM11 4v8.17L7.41 8.59 6 10l6 6 6-6-1.41-1.41L13 12.17V4z"/></svg>';
  const OUT = '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M19 15v4H5v-4H3v6h18v-6zM12 4l-6 6 1.41 1.41L11 7.83V16h2V7.83l3.59 3.58L18 10z"/></svg>';
  dlg('Vaults', `<div class="set-group">${vs.map((v, i) => `<div class="set-row pick${v.active ? ' active' : ''}${v.missing ? ' missing' : ''}" data-i="${i}" title="${esc(v.path)}">${DB}<span><b>${esc(v.name || v.path)}</b><small class="mono">${esc(v.path)}</small></span>${v.active ? CHECK : ''}</div>`).join('')}<div class="set-row pick" id="v-new">${PLUS}<span><b>New or join vault</b><small>Create an empty vault or join one with an invite</small></span></div></div>
    <div class="set-sec">Notes</div>
    <div class="set-group"><div class="set-row pick desktop-only" id="v-import">${INTO}<span><b>Import notes from folder</b><small>Add every .md file under a folder</small></span></div><div class="set-row pick desktop-only" id="v-export">${OUT}<span><b>Export notes to folder</b><small>Write the vault as plain markdown files</small></span></div><div class="set-row pick" id="v-trash">${BIN}<span><b>Trash</b><small>Deleted notes kept on this device</small></span></div></div>
    <div class="set-sec desktop-only">Backups</div>
    <div class="set-group desktop-only"><div class="set-row" id="v-backup"><span><b>Daily copy</b><small id="v-backup-dir">${backup.dir ? `${esc(backup.dir)}${backup.last ? `, last ${esc(backup.last)}` : ''}` : 'Off. Once a day, write every note and the calendar into a dated folder.'}</small></span>${backup.dir ? '<button id="v-backup-off">Turn off</button>' : ''}<button id="v-backup-pick">${backup.dir ? 'Change' : 'Choose folder'}</button></div></div>`, (close) => {
    document.querySelectorAll('.set-row.pick[data-i]').forEach((b) => b.onclick = async () => {
      const v = vs[b.dataset.i];
      if (v.missing) { toast('This vault folder is missing. Move it back, or open another vault.', { error: true }); return; }
      if (!v.active) { await drainWrites(); await inv('switch_vault', { path: v.path }); }
      location.reload();
    });
    $('v-new').onclick = () => { document.querySelector('.set-split').classList.remove('no-themes'); $('w-name').focus(); };
    $('v-import').onclick = guard(async () => {
      const d = await T.dialog.open({ directory: true });
      if (!d) return;
      const r = await inv('import_folder', { path: d });
      await refreshFiles();
      // the import may have merged a calendar.json into the calendar doc
      Y.applyUpdate(calDoc, fromB64(await inv('open_doc', { id: CALENDAR_ID })), 'remote');
      const folders = r.folders ? ` and ${r.folders} folder${r.folders === 1 ? '' : 's'}` : '';
      toast(`Imported ${r.imported} note${r.imported === 1 ? '' : 's'}${folders}${r.skipped ? `, skipped ${r.skipped}` : ''}.`);
    });
    $('v-export').onclick = guard(async () => {
      const d = await T.dialog.open({ directory: true });
      if (!d) return;
      const r = await inv('export_vault', { path: d });
      toast(`Exported ${r.notes} note${r.notes === 1 ? '' : 's'} and ${r.folders} folder${r.folders === 1 ? '' : 's'} to ${d}.`);
    });
    $('v-trash').onclick = () => showTrash();
    $('v-backup-pick').onclick = guard(async () => {
      const d = await T.dialog.open({ directory: true });
      if (!d) return;
      const out = await inv('set_backup', { dir: d });
      toast(out ? `Wrote today's copy to ${out}` : 'Daily copy is on');
      close();
    });
    if ($('v-backup-off')) $('v-backup-off').onclick = guard(async () => { await inv('set_backup', { dir: null }); toast('Daily copy is off'); close(); });
    wireVaultForm();
  }, `<h3 class="w-h">New or join vault</h3>${vaultForm()}`);
});
const COPY = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg>';
$('btn-invite').onclick = guard(async () => {
  const code = await inv('invite');
  dlg('Invite', `<div class="set-sec">Invite code</div><div class="set-group"><div class="set-row"><span class="invite-code mono">${esc(code)}</span><button id="copy" class="icon" title="Copy" aria-label="Copy">${COPY}</button></div></div><p class="set-note">Anyone with this code can read and edit the whole vault. It contains the encryption key, so send it over a private channel. The copy clears itself after 30 seconds.</p>`, () => {
    $('copy').onclick = guard(async () => {
      await copyEphemeral(code);
      $('copy').title = 'Copied, clears in 30s';
      $('copy').classList.add('done');
    });
  });
});
$('btn-settings').onclick = guard(async () => {
  const info = await inv('app_state');
  const lk = await inv('lock_state');
  const toggle = (id, title, desc, on) => `<label class="set-row"><span><b>${title}</b><small>${desc}</small></span><input type="checkbox" class="switch" id="${id}" ${on ? 'checked' : ''}></label>`;
  const MOON = '<svg viewBox="0 0 24 24" width="13" height="13"><path fill="currentColor" d="M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.389 5.389 0 0 1-4.4 2.26 5.403 5.403 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z"/></svg>';
  const SUN = '<svg viewBox="0 0 24 24" width="13" height="13"><circle cx="12" cy="12" r="5" fill="currentColor"/><path stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 1.5v2.5M12 20v2.5M1.5 12H4M20 12h2.5M4.6 4.6l1.8 1.8M17.6 17.6l1.8 1.8M4.6 19.4l1.8-1.8M17.6 6.4l1.8-1.8"/></svg>';
  const isAuto = () => settings.theme === 'system' || !themes[settings.theme];
  const autoName = () => (dark.matches ? 'Catppuccin Mocha' : 'Catppuccin Latte');
  const tile = (name, label, kind) => {
    const [bg, fg, , , ...pal] = label === 'System' && systemColors ? systemColors : themes[name];
    const border = mix(bg, fg, 0.25);
    return `<div class="tp-item" data-n="${esc(label === 'System' ? 'system' : name)}" style="background:${bg};color:${fg};border-color:${border}"><span class="tp-dots">${pal.slice(0, 5).map((c) => `<i style="background:${c}"></i>`).join('')}<span class="tp-kind">${kind}</span></span><span class="tp-name">${esc(label)}</span></div>`;
  };
  const kindOf = (n) => (themeVars(themes[n]).dark ? MOON : SUN);
  const X = '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';
  modal(`<div class="set-split no-themes"><div class="set-left">
    <div class="set-head"><h3>Settings</h3><span class="muted esc-hint" style="font-size:12px;margin-left:auto;margin-right:10px">Esc to close</span><button id="s-x" class="icon" title="Close" aria-label="Close">${X}</button></div>
    <div class="set-sec">Profile</div>
    <div class="set-group"><div class="set-row"><span><b>Icon</b><small>Shown next to files you are in</small></span><div class="seg" id="s-avatar">${Object.entries(AVATARS).map(([k, a]) => `<button data-k="${k}" title="${a.label}" class="${k === settings.avatar ? 'on' : ''}"><svg viewBox="0 0 32 32" width="22" height="22" fill="currentColor" style="display:block">${a.svg}</svg></button>`).join('')}</div></div><label class="set-row"><span><b>Name</b><small>Shown on your cursor to collaborators</small></span><input id="s-name" value="${esc(me.name)}"></label></div>
    <div class="set-sec">Appearance</div>
    <div class="set-group"><div class="set-row"><span><b>Theme</b><small>Click to show or hide the list</small></span><div id="s-cur"></div></div><div class="set-row desktop-only"><span><b>Interface size</b><small>Scales the whole app</small></span><div class="seg" id="s-scale">${Object.keys(SCALES).map((k) => `<button data-k="${k}" class="${k === settings.scale ? 'on' : ''}">${LABELS[k]}</button>`).join('')}</div></div></div>
    <div class="set-sec">Editor</div>
    <div class="set-group">${toggle('s-words', 'Word count', 'Show the number of words in the title bar', settings.words)}${toggle('s-spell', 'Spell check', 'Underline misspelled words while typing', settings.spellcheck)}${toggle('s-live', 'Live preview', 'Hide markdown marks except on the line being edited', settings.live !== false)}</div>
    <div class="set-sec">Privacy</div>
    <div class="set-group">${toggle('s-lock', 'App lock', 'Ask for a PIN when Rhodon opens or comes back after a minute away', lk.enabled)}<div class="set-row" id="s-pin-row"${lk.enabled ? '' : ' hidden'}><span><b>PIN</b><small>Choose a new PIN</small></span><button id="s-pin">Change</button></div>${lk.canBiometric ? `<div id="s-bio-row"${lk.enabled ? '' : ' hidden'}>${toggle('s-bio', 'Fingerprint', 'Unlock with your fingerprint instead of the PIN', lk.biometric)}</div>` : ''}</div>
    <div class="set-sec">Updates</div>
    <div class="set-group"><div class="set-row"><span><b>Version</b><small id="s-upd">Checking for updates...</small></span><button id="s-upd-go" disabled>Check</button></div><div class="desktop-only">${toggle('s-auto', 'Download automatically', 'Install new versions in the background; they start on the next restart', settings.autoUpdate)}</div></div>
    <div class="set-sec">Vault</div>
    <div class="set-group"><div class="set-row desktop-only"><span><b>Location</b><small class="mono">${esc(info.vault?.path || '')}</small></span></div><div class="set-row"><span><b>Id</b><small class="mono">${esc(info.vault?.id || '')}</small></span></div></div>
  </div><div class="set-right">
    <div class="tp-bar"><button id="tp-done" class="mobile-only">Done</button><input id="tp-q" placeholder="Search themes..." autocomplete="off" spellcheck="false"><div class="seg" id="tp-kind"><button data-k="all" class="on">All</button><button data-k="dark">Dark</button><button data-k="mid">Mid</button><button data-k="light">Light</button></div></div>
    <div id="tp-list"></div>
  </div></div>`, (close) => {
    let shown = null, query = '', kindF = 'all';
    const draw = () => {
      const q = query.toLowerCase();
      const ok = (n) => n.toLowerCase().includes(q);
      const group = (title, k) => { if (kindF !== 'all' && kindF !== k) return ''; const l = THEME_NAMES.filter((n) => ok(n) && tierOf(themes[n][0]) === k); return l.length ? `<div class="tp-sec">${title}</div><div class="tp-grid">${l.map((n) => tile(n, n, kindOf(n))).join('')}</div>` : ''; };
      $('tp-list').innerHTML = (!q || 'system'.includes(q) ? `<div class="tp-grid">${tile(autoName(), 'System', MOON + SUN)}</div>` : '') + group('Dark', 'dark') + group('Mid', 'mid') + group('Light', 'light') || '<div class="muted" style="padding:16px">No match</div>';
      mark();
    };
    const mark = () => {
      const on = shown ?? (isAuto() ? 'system' : settings.theme);
      $('tp-list').querySelectorAll('.tp-item').forEach((x) => x.classList.toggle('on', x.dataset.n === on));
      const n = isAuto() ? autoName() : settings.theme;
      $('s-cur').innerHTML = tile(n, isAuto() ? 'System' : n, isAuto() ? MOON + SUN : kindOf(n));
    };
    const preview = (n) => { shown = n; applyTheme(n === 'system' ? undefined : n, n === 'system'); renderTree(); mark(); };
    const keep = (n) => { settings.theme = n; saveSettings(settings); shown = null; applyTheme(); renderTree(); mark(); };
    const revert = () => { if (shown !== null) { shown = null; applyTheme(); renderTree(); } };
    const items = () => [...$('tp-list').querySelectorAll('.tp-item')];
    const end = () => { revert(); document.removeEventListener('keydown', onKey, true); close(); };
    function onKey(e) {
      if ($('modal').hidden || $('modal').classList.contains('closing')) { revert(); document.removeEventListener('keydown', onKey, true); return; }
      if (e.key === 'Escape') { e.preventDefault(); end(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const l = items(); if (!l.length) return;
        const i = l.findIndex((x) => x.classList.contains('on'));
        const j = Math.min(l.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 2 : -2)));
        preview(l[j].dataset.n);
        $('tp-list').querySelector('.tp-item.on')?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && shown !== null && e.target.tagName !== 'BUTTON') { e.preventDefault(); keep(shown); }
      else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !['INPUT', 'TEXTAREA'].includes(e.target.tagName)) $('tp-q').focus();
    }
    document.addEventListener('keydown', onKey, true);
    $('s-x').onclick = end;
    const checkNow = async () => {
      $('s-upd-go').disabled = true; $('s-upd-go').textContent = 'Check'; $('s-upd-go').onclick = checkNow;
      $('s-upd').textContent = 'Checking for updates...';
      try {
        const r = await backend('update_check');
        update = r; $('btn-update').hidden = !r.release;
        $('s-upd').textContent = r.release ? `Rhodon ${r.current}, ${r.release.tag} is available` : `Rhodon ${r.current}, up to date`;
        if (r.release) { $('s-upd-go').textContent = 'Update'; $('s-upd-go').onclick = showUpdate; }
      } catch (e) { $('s-upd').textContent = String(e); }
      $('s-upd-go').disabled = false;
    };
    checkNow();
    $('s-auto').onchange = () => { settings.autoUpdate = $('s-auto').checked; saveSettings(settings); if (settings.autoUpdate) checkUpdate(); };
    $('tp-done').onclick = () => document.querySelector('.set-split').classList.add('no-themes');
    $('s-cur').onclick = () => { const h = document.querySelector('.set-split').classList.toggle('no-themes'); if (!h) $('tp-q').focus(); };
    $('tp-q').oninput = () => { query = $('tp-q').value.trim(); draw(); };
    document.querySelectorAll('#tp-kind button').forEach((b) => b.onclick = () => {
      kindF = b.dataset.k; document.querySelectorAll('#tp-kind button').forEach((x) => x.classList.toggle('on', x === b)); draw();
    });
    $('tp-list').onclick = (e) => { const it = e.target.closest('.tp-item'); if (it) keep(it.dataset.n); };
    draw();
    document.querySelectorAll('#s-scale button').forEach((b) => b.onclick = () => {
      settings.scale = b.dataset.k; saveSettings(settings); applyScale();
      document.querySelectorAll('#s-scale button').forEach((x) => x.classList.toggle('on', x === b));
    });
    document.querySelectorAll('#s-avatar button').forEach((b) => b.onclick = () => {
      settings.avatar = b.dataset.k; saveSettings(settings);
      const a = cur?.awareness, u = a?.getLocalState()?.user;
      if (u) a.setLocalStateField('user', { ...u, icon: settings.avatar });
      document.querySelectorAll('#s-avatar button').forEach((x) => x.classList.toggle('on', x === b));
    });
    $('s-name').onchange = () => { me.name = $('s-name').value.trim().slice(0, 40) || me.name; $('s-name').value = me.name; localStorage.setItem('name', me.name); };
    // the PIN prompts replace this dialog, so it opens again afterwards to show the new state
    const reopen = () => $('btn-settings').click();
    $('s-lock').onchange = guard(async () => {
      if ($('s-lock').checked) await choosePin(false);
      else await inv('set_lock', { pin: null, biometric: false });
      reopen();
    });
    $('s-pin').onclick = guard(async () => { await choosePin(lk.biometric); reopen(); });
    if ($('s-bio')) $('s-bio').onchange = guard(() => inv('set_lock_biometric', { on: $('s-bio').checked }));
    $('s-words').onchange = () => { settings.words = $('s-words').checked; saveSettings(settings); renderCount(); };
    $('s-spell').onchange = () => {
      settings.spellcheck = $('s-spell').checked; saveSettings(settings);
      cur?.view?.dispatch({ effects: spellCompartment.reconfigure(EditorView.contentAttributes.of(spellcheckAttrs(settings.spellcheck))) });
    };
    $('s-live').onchange = () => {
      settings.live = $('s-live').checked; saveSettings(settings);
      cur?.view?.dispatch({ effects: liveCompartment.reconfigure(liveExt(settings.live)) });
    };
  });
});

// ---------- app lock ----------
// covers the app on launch and after a minute in the background, until the PIN or a fingerprint unlocks it
const PIN_INPUT = 'type="password" inputmode="numeric" autocomplete="off"';
async function choosePin(biometric) {
  const pin = await askText('New PIN', '', [0, 0], PIN_INPUT);
  if (!pin) return false;
  if ((await askText('Repeat the PIN', '', [0, 0], PIN_INPUT)) !== pin) { toast('The PINs did not match', { error: true }); return false; }
  await inv('set_lock', { pin, biometric });
  toast('App lock is on');
  return true;
}
const unlockApp = () => { document.body.classList.remove('locked'); $('lock').hidden = true; };
const tryBiometric = () => backend('unlock_biometric').then(unlockApp, () => $('lock-pin').focus());
async function lockApp() {
  const lk = await backend('lock_state').catch(() => ({}));
  if (!lk.enabled) return;
  document.body.classList.add('locked'); $('lock').hidden = false;
  $('lock-pin').value = ''; $('lock-err').textContent = '';
  $('lock-bio').hidden = !(lk.biometric && lk.canBiometric);
  if ($('lock-bio').hidden) $('lock-pin').focus(); else tryBiometric();
}
$('lock-go').onclick = async () => {
  try {
    if (await backend('check_pin', { pin: $('lock-pin').value })) { unlockApp(); return; }
    $('lock-err').textContent = 'Wrong PIN';
  } catch (e) { $('lock-err').textContent = String(e); }
  $('lock-pin').value = ''; $('lock-pin').focus();
};
$('lock-pin').onkeydown = (e) => { if (e.key === 'Enter') $('lock-go').click(); };
$('lock-bio').onclick = tryBiometric;
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  // phones keep the app alive for days, so look for updates again on return, at most hourly
  if (document.hidden) hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > 60000 && $('lock').hidden && !embedded) lockApp();
});

// ---------- updates ----------
// A few times a day the app asks GitHub for the latest release; when it is newer, the title bar
// shows a download button. With "Download automatically" on, it installs in the background and
// says so; the button then offers the restart. The popup has the release notes, the progress bar
// while it downloads, then the restart.
let update = null; // { current, release }
let installing = null; // { tag, done, ok }: the release being or already swapped in
const UPDATE_EVERY = 6 * 3600 * 1000;
async function checkUpdate() {
  // raw invoke: being offline is not an error worth reporting here; Settings shows it
  const r = await backend('update_check').catch(() => null);
  if (r) update = r;
  $('btn-update').hidden = !update?.release;
  const rel = update?.release;
  if (settings.autoUpdate && rel && (!installing || (installing.ok && installing.tag !== rel.tag))) {
    install(rel).then(() => toast(`Rhodon ${rel.tag} is downloaded and starts on the next restart.`, { action: ['Restart now', showUpdate] }), () => {});
  }
  return r;
}
// one download at a time; a failed one is dropped so the popup's Update button can try again
function install(release) {
  const job = { tag: release.tag, ok: false };
  job.done = backend('update_now', { release }).then(() => {
    job.ok = true;
    $('btn-update').title = `${release.tag} is installed, restart to use it`;
    $('btn-update').querySelector('span').textContent = 'Restart';
    $('btn-update').querySelector('svg').innerHTML = '<path fill="currentColor" d="M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/>';
  }, (e) => { if (installing === job) installing = null; throw e; });
  installing = job;
  return job.done;
}
// release notes: "- item" lines as bullets ("Fixed: x" gets a small label), "## heading" lines as captions
const notesHtml = (text) => {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return '<p class="muted">A new version of Rhodon is ready.</p>';
  const item = (t) => { const m = /^(Fixed|Phone|Whiteboards|Calendar|Reminders):\s*/.exec(t); return `<li>${m ? `<span class="u-tag">${esc(m[1])}</span>` : ''}${esc(m ? t.slice(m[0].length) : t)}</li>`; };
  return lines.map((l) => /^[-*] /.test(l) ? item(l.slice(2)) : l.startsWith('#') ? `<div class="u-cap">${esc(l.replace(/^#+\s*/, ''))}</div>` : `<p>${esc(l)}</p>`).join('').replace(/(<li>.*?<\/li>)+/g, '<ul>$&</ul>');
};
const U_ARROW = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M12 4l-1.41 1.41L16.17 11H4v2h12.17l-5.58 5.59L12 20l8-8z"/></svg>';
const U_OK = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z"/></svg>';
const U_ERR = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>';
function showUpdate() {
  const r = update?.release;
  if (!r) return;
  const logo = document.querySelector('#titlebar .brand svg')?.outerHTML || '';
  modal(`<div class="u-card">
    <div class="u-head"><div class="u-logo">${logo}</div><div class="u-titles"><h3 id="u-title">Rhodon ${esc(r.tag.replace(/^v/, ''))}</h3><div class="u-ver"><span>${esc(update.current)}</span>${U_ARROW}<span>${esc(r.tag.replace(/^v/, ''))}</span></div></div><button id="u-x" class="icon" title="Close" aria-label="Close">${XICON}</button></div>
    <div class="set-sec">What's new</div>
    <div class="set-group u-notes">${notesHtml(r.notes)}</div>
    <div id="u-status" class="u-status" hidden></div>
    <div class="row u-actions" id="u-actions"></div></div>`, (close) => {
    $('u-x').onclick = close;
    const status = (html, kind = '') => { const el = $('u-status'); el.hidden = !html; el.className = `u-status ${kind}`; el.innerHTML = html; };
    const actions = (html) => { $('u-actions').innerHTML = html; $('u-later')?.addEventListener('click', close); };
    const offered = (err) => {
      status(err ? `${U_ERR}<span><b>The update failed</b><small>${esc(err)}</small></span>` : '', 'bad');
      actions(`<button id="u-later">Later</button><button id="u-go" class="primary">${err ? 'Try again' : 'Update'}</button>`);
      $('u-go').onclick = go;
    };
    const go = async () => {
      const mb = (b) => (b / 1048576).toFixed(1);
      const total = Math.max(r.size, 1);
      status(`<div class="u-prog"><div class="u-prog-row"><b>Downloading</b><span id="u-size">0.0 of ${mb(total)} MB</span></div><div class="u-bar"><div id="u-fill"></div></div></div>`);
      actions('<button id="u-later">Hide</button>');
      const off = await T.event.listen('update-progress', (ev) => {
        if (!$('u-fill')) return;
        const have = Math.min(ev.payload, total);
        $('u-fill').style.width = `${(100 * have) / total}%`;
        $('u-size').textContent = `${mb(have)} of ${mb(total)} MB`;
      });
      let err = null;
      try { await (installing?.tag === r.tag ? installing.done : install(r)); } catch (e) { err = String(e); }
      off();
      // the popup may have been closed while the download ran
      if (!$('u-status')) return;
      if (err) offered(err); else installed();
    };
    const installed = () => {
      status(`${U_OK}<span><b>Installed</b><small>It starts the next time Rhodon opens.</small></span>`, 'good');
      actions('<button id="u-later">Later</button><button id="u-restart" class="primary">Restart now</button>');
      $('u-restart').onclick = async () => {
        try { await cur?.save?.(); } catch {}
        await drainWrites();
        backend('update_restart').catch((e) => toast(String(e), { error: true }));
      };
    };
    if (installing?.tag !== r.tag) offered();
    else if (installing.ok) installed();
    else go();
  });
}
$('btn-update').onclick = showUpdate;

// ---------- status + events ----------
const NET_ICON = {
  on: 'M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM10 17l-3.5-3.5 1.41-1.41L10 14.17 15.59 8.58 17 10l-7 7z',
  off: 'M19.35 10.04C18.67 6.59 15.64 4 12 4c-1.48 0-2.85.43-4.01 1.17l1.46 1.46C10.21 6.23 11.08 6 12 6c3.04 0 5.5 2.46 5.5 5.5v.5H19c1.66 0 3 1.34 3 3 0 1.13-.64 2.11-1.56 2.62l1.45 1.45C23.16 18.16 24 16.68 24 15c0-2.64-2.05-4.78-4.65-4.96zM3 5.27l2.75 2.74C2.56 8.15 0 10.77 0 14c0 3.31 2.69 6 6 6h11.73l2 2L21 20.73 4.27 4 3 5.27zM7.73 10l8 8H6c-2.21 0-4-1.79-4-4s1.79-4 4-4h1.73z',
};
function renderNet() {
  const { online, msg } = netState;
  const kind = online ? 'on' : msg === 'starting' ? 'wait' : msg === 'local only' ? 'local' : 'off';
  const label = { on: 'Synced', wait: 'Connecting', local: 'Local only', off: 'Offline' }[kind];
  const n = $('net'); n.className = kind;
  n.title = online ? 'Connected and in sync' : msg ? label + ': ' + msg : label;
  n.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="${NET_ICON[online ? 'on' : 'off']}"/></svg><span>${label}</span>`;
}

let listening = false;
// Event payloads come from the backend, so a malformed one must not kill the listener.
const onEvent = (name, fn) => (e) => { try { fn(e); } catch (error) { reporter.report('event ' + name, error); } };
async function listen() {
  if (listening) return; listening = true;
  setInterval(() => cur?.awareness.setLocalState(cur.awareness.getLocalState()), 5000);
  // Presence for notes that are not open is only kept so the tree can show who
  // is there; drop it once the peer went quiet instead of holding a doc forever.
  setInterval(() => {
    const stale = stalePresence(presenceSeen, { keep: cur?.id });
    if (!stale.length) return;
    for (const doc of stale) {
      const a = presence.get(doc);
      a?.destroy();
      a?.doc?.destroy();
      presence.delete(doc);
      presenceSeen.delete(doc);
    }
    renderTree();
  }, 60000);
  const handlers = {
    'doc-update': onEvent('doc-update', (e) => {
      const { id, update } = e.payload;
      if (id === 'manifest') refreshFiles().catch(() => {});
      else if (cur && cur.id === id) Y.applyUpdate(cur.ydoc, fromB64(update), 'remote');
      else if (id === CALENDAR_ID) Y.applyUpdate(calDoc, fromB64(update), 'remote');
      else { unread.add(id); renderTree(); clearTimeout(linksTimer); linksTimer = setTimeout(refreshBacklinks, 1000); }
    }),
    aware: onEvent('aware', (e) => {
      const { doc, update } = e.payload;
      if (cur && cur.id === doc) { applyAwarenessUpdate(cur.awareness, fromB64(update), 'remote'); return; }
      let a = presence.get(doc);
      if (!a) { a = new SafeAwareness(new Y.Doc()); a.setLocalState(null); a.on('change', renderTree); a.on('update', ({ added }) => { if (added.length) cur?.awareness.setLocalState(cur.awareness.getLocalState()); }); presence.set(doc, a); }
      presenceSeen.set(doc, Date.now());
      applyAwarenessUpdate(a, fromB64(update), 'remote');
    }),
    // a synced image was written to disk: show it in the preview; disk writes trail the event by a tick
    attachment: onEvent('attachment', () => { clearTimeout(imgTimer); imgTimer = setTimeout(() => renderPreview(), 600); }),
    net: onEvent('net', (e) => {
      netState = { online: e.payload.state === 'online', msg: e.payload.msg || '' };
      renderNet();
      if (netState.online && cur) cur.awareness.setLocalState(cur.awareness.getLocalState());
    }),
  };
  for (const [name, fn] of Object.entries(handlers)) {
    try { await T.event.listen(name, fn); }
    catch (error) { reporter.report('listen ' + name, error); }
  }
}

async function showApp() {
  document.body.classList.remove('welcome');
  $('welcome').hidden = true; $('app').hidden = false;
  const info = await inv('app_state');
  lastKey = 'last:' + info.vault.id;
  if (!info.vault.server) { netState = { online: false, msg: 'local only' }; renderNet(); }
  await listen();
  try { await refreshFiles(); } catch { /* reported by inv; the tree stays empty */ }
  loadCalendar().catch(() => {});
  try {
    const net = await inv('net_state');
    if (net) { netState = { online: net.state === 'online', msg: net.msg || '' }; renderNet(); }
  } catch { /* reported by inv; keep the current indicator */ }
  renderNet();
  if (!cur) $('editor').innerHTML = emptyState();
}

// text or a link shared into Rhodon becomes a new note at the top of the vault
async function saveShared({ share: text, subject }) {
  if (document.body.classList.contains('loose') || $('app').hidden) { toast('Open a vault to save shared text', { error: true }); return; }
  const url = /^https?:\/\/\S+$/.test(text.trim()) && new URL(text.trim());
  const name = (subject || (url ? url.hostname : text.split('\n')[0])).replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Shared note';
  const id = await inv('create_file', { path: uniquePath('', name) });
  await refreshFiles();
  await openFile(id);
  cur?.view?.dispatch({ changes: { from: 0, insert: (subject ? `# ${subject}\n\n` : '') + text.trim() + '\n' } });
}

(async () => {
  // another file was double-clicked while we run: reload and let app_state route it
  await T.event.listen('launch', async () => { try { await cur?.save?.(); } catch {} location.reload(); });
  // the phone app locks and updates itself
  if (!embedded) { await lockApp(); checkUpdate(); setInterval(checkUpdate, UPDATE_EVERY); }
  try {
    const st = await inv('app_state');
    if (st.open?.loose) await showLoose(st.open.loose);
    else if (st.vault) {
      await showApp();
      // the double-clicked note, else the one open when the app last closed
      const f = files.find((x) => x.path === st.open?.note) || files.find((x) => x.id === localStorage.getItem(lastKey));
      if (f) openFile(f.id);
      else if (localStorage.getItem(lastKey) === CALENDAR_ID) openCalendar();
    } else await showWelcome(st.error);
    if (embedded) { window.RhodonHost.title($('title').textContent, cur?.id || ''); window.RhodonHost.ready(); }
  } catch (error) { showFatal(error); }
})();

window.__rhodon = { openFile, inv, checkUpdate, get cur() { return cur; }, get files() { return files; } };

// what the phone app's Kotlin side calls; it learns the open note from the title
if (embedded) {
  const host = window.RhodonHost;
  new MutationObserver(() => host.title($('title').textContent, cur?.id || (cal ? CALENDAR_ID : ''))).observe($('title'), { childList: true, characterData: true, subtree: true });
  const setUser = (k, v) => { const a = cur?.awareness, u = a?.getLocalState()?.user; if (u) a.setLocalStateField('user', { ...u, [k]: v }); };
  // Android leaves the keyboard up when focus moves from a field to a button; drop it once nothing editable has focus
  document.addEventListener('focusout', () => setTimeout(() => {
    if (!document.activeElement?.matches('input:not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable="true"]')) T.core.invoke('hide_keyboard').catch(() => {});
  }));
  window.embed = {
    blur: () => document.activeElement?.blur(),
    // the phone's Back in the calendar: an open event first, then back to the note it was opened from
    back() {
      if (!$('modal').hidden) closeModal();
      else if (cal?.from && files.some((f) => f.id === cal.from)) openFile(cal.from);
      else closeCalendar();
    },
    calendar: (date) => openCalendar(date || undefined),
    async open(id) { if (!files.some((f) => f.id === id)) await refreshFiles(); await openFile(id); },
    format(cmd) { if (cur?.view) FORMAT[cmd](cur.view); },
    preview: (on) => setPreview(on),
    share: (text, subject) => saveShared({ share: text, subject }),
    systemColors(colors) { systemColors = colors; applyTheme(); },
    setting(key, value) {
      if (key === 'name') { me.name = value; localStorage.setItem('name', value); setUser('name', value); return; }
      settings[key] = value; saveSettings(settings);
      if (key === 'theme') applyTheme();
      if (key === 'spellcheck') cur?.view?.dispatch({ effects: spellCompartment.reconfigure(EditorView.contentAttributes.of(spellcheckAttrs(value))) });
      if (key === 'live') cur?.view?.dispatch({ effects: liveCompartment.reconfigure(liveExt(value)) });
      if (key === 'avatar') setUser('icon', value);
    },
    save: () => cur?.save?.(),
  };
}
