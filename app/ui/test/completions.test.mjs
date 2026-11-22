// [[ note/heading completion and the / block menu (jsdom).
// Run with: npm test
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';

const dom = new JSDOM('<!doctype html><html><body><div id="ed"></div></body></html>', { pretendToBeVisual: true });
const w = dom.window;
for (const k of ['window', 'document', 'navigator', 'MutationObserver', 'requestAnimationFrame',
  'cancelAnimationFrame', 'getComputedStyle', 'Element', 'Node', 'HTMLElement', 'Event',
  'KeyboardEvent', 'MouseEvent', 'InputEvent', 'DOMParser', 'Range', 'DocumentFragment', 'Window', 'Document']) {
  if (w[k] !== undefined) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
}
globalThis.getSelection = () => w.getSelection();

const { EditorView } = await import('@codemirror/view');
const { EditorState } = await import('@codemirror/state');
const { forceParsing } = await import('@codemirror/language');
const { markdownSupport } = await import('../src/markdown-support.js');
const { wikiCompletion } = await import('../src/completions.js');

const make = (doc, pos) => {
  const view = new EditorView({
    parent: document.getElementById('ed'),
    state: EditorState.create({ doc, selection: { anchor: pos }, extensions: [markdownSupport] }),
  });
  forceParsing(view, doc.length);
  return view;
};

const index = [
  { path: 'Alpha.md', headings: ['Intro', 'Details'] },
  { path: 'folder/Beta.md', headings: ['Notes'] },
];
const wiki = wikiCompletion({ getIndex: () => index, getPath: () => 'Alpha.md' });
const at = (doc) => make(doc, doc.length);

let view = at('[[ ]]');
let res = await wiki({ state: view.state, pos: 2 });
assert.deepEqual(res.options.map((o) => o.label).sort(), ['Alpha', 'Beta']);
assert.equal(res.from, 2);
view.destroy();

view = at('[[Al');
res = await wiki({ state: view.state, pos: 4 });
assert.deepEqual(res.options.map((o) => o.label), ['Alpha']);
view.destroy();

view = at('[[Alpha#');
res = await wiki({ state: view.state, pos: 8 });
assert.deepEqual(res.options.map((o) => o.label), ['Intro', 'Details']);
assert.equal(res.from, 8);
view.destroy();

view = at('[[Beta#');
res = await wiki({ state: view.state, pos: 7 });
assert.deepEqual(res.options.map((o) => o.label), ['Notes'], 'headings from the index');
view.destroy();

view = at('[[#\n\n# Local heading');
res = await wiki({ state: view.state, pos: 3 });
assert.deepEqual(res.options.map((o) => o.label), ['Local heading'], 'current note headings are live');
view.destroy();

view = at('`[[`');
assert.equal(await wiki({ state: view.state, pos: 3 }), null, 'no completion in inline code');
view.destroy();

view = at('[[Alpha|');
assert.equal(await wiki({ state: view.state, pos: 8 }), null, 'no completion while typing an alias');
view.destroy();

// --- accepting a completion closes the link ---
view = at('[[]');
let r = await wiki({ state: view.state, pos: 2 });
let alpha = r.options.find((o) => o.label === 'Alpha');
alpha.apply(view, alpha, r.from, 2);
assert.equal(view.state.doc.toString(), '[[Alpha]]', 'auto-paired bracket is completed');
assert.equal(view.state.selection.main.head, 9);
view.destroy();

view = at('[[');
r = await wiki({ state: view.state, pos: 2 });
alpha = r.options.find((o) => o.label === 'Alpha');
alpha.apply(view, alpha, r.from, 2);
assert.equal(view.state.doc.toString(), '[[Alpha]]', 'missing brackets are added');
view.destroy();

view = at('[[Alpha]]', 4);
r = await wiki({ state: view.state, pos: 4 });
alpha = r.options.find((o) => o.label === 'Alpha');
alpha.apply(view, alpha, r.from, 4);
assert.equal(view.state.doc.toString(), '[[Alpha]]', 'editing a link replaces its body');
assert.equal(view.state.selection.main.head, 9);
view.destroy();

view = at('[[Alpha#]', 8);
r = await wiki({ state: view.state, pos: 8 });
const intro = r.options.find((o) => o.label === 'Intro');
intro.apply(view, intro, r.from, 8);
assert.equal(view.state.doc.toString(), '[[Alpha#Intro]]', 'heading completion completes the link');
view.destroy();

// --- other notes' headings are re-read ---
{
  let headings = ['Old'];
  const dynamic = wikiCompletion({ getIndex: async () => [{ path: 'Alpha.md', headings }], getPath: () => 'Other.md' });
  const v = at('[[Alpha#');
  let d = await dynamic({ state: v.state, pos: 8 });
  assert.deepEqual(d.options.map((o) => o.label), ['Old']);
  headings = ['New'];
  d = await dynamic({ state: v.state, pos: 8 });
  assert.deepEqual(d.options.map((o) => o.label), ['New'], 'the index is re-read');
  v.destroy();
}

console.log('completion tests passed');
