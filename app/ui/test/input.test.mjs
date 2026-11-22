// Auto-pairing and blockquote/callout continuation (jsdom).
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

const { EditorView, keymap } = await import('@codemirror/view');
const { EditorState } = await import('@codemirror/state');
const { defaultKeymap, indentWithTab } = await import('@codemirror/commands');
const { forceParsing } = await import('@codemirror/language');
const { closeBrackets, closeBracketsKeymap, insertBracket } = await import('@codemirror/autocomplete');
const { markdownSupport } = await import('../src/markdown-support.js');
const { taskKeymap } = await import('../src/tasks.js');
const { editingKeymap } = await import('../src/editing.js');
const { tableKeymap } = await import('../src/tables.js');
const { markdownBrackets, pairMarkdown } = await import('../src/pairing.js');

// --- pairing ---
const state = (doc, pos = 0) => EditorState.create({ doc, selection: { anchor: pos }, extensions: [markdownSupport, markdownBrackets, closeBrackets()] });
assert.equal(insertBracket(state(''), '(').state.doc.toString(), '()', 'round brackets pair');
assert.equal(insertBracket(state(''), '[').state.doc.toString(), '[]', 'square brackets pair');
assert.equal(insertBracket(state(''), '"').state.doc.toString(), '""', 'double quotes pair');
assert.equal(insertBracket(state(''), "'").state.doc.toString(), "''", 'single quotes pair');
assert.equal(insertBracket(state(''), '`').state.doc.toString(), '``', 'backticks pair');

// --- continuing quotes and callouts ---
const view = (doc, pos) => {
  const v = new EditorView({
  parent: document.getElementById('ed'),
  state: EditorState.create({
    doc,
    selection: { anchor: pos },
    extensions: [
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, indentWithTab]),
      markdownSupport, markdownBrackets, closeBrackets(), taskKeymap, editingKeymap, tableKeymap,
    ],
  }),
  });
  forceParsing(v, doc.length);
  return v;
};
const enter = (v) => v.contentDOM.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

for (const [doc, pos, want] of [
  ['> quote', 7, '> quote\n> '],
  ['>> deep', 7, '>> deep\n>> '],
  ['> [!note] Title', 15, '> [!note] Title\n> '],
  ['> [!warning]', 12, '> [!warning]\n> '],
  ['> [!tip]\n> body', 15, '> [!tip]\n> body\n> '],
  ['> - [ ] task', 12, '> - [ ] task\n> - [ ] '],
]) {
  const v = view(doc, pos);
  enter(v);
  assert.equal(v.state.doc.toString(), want, JSON.stringify(doc));
  v.destroy();
}

// --- emphasis pairing ---
{
  const v = view('*', 1);
  assert.equal(pairMarkdown(v, 1, 1, '*'), true);
  assert.equal(v.state.doc.toString(), '****', 'second star completes the pair');
  assert.equal(v.state.selection.main.head, 2, 'caret sits between the pairs');
  assert.equal(pairMarkdown(v, 2, 2, '*'), false, 'a third star is not paired');
  v.destroy();
}
{
  for (const [marker, doc] of [['_', '____'], ['~', '~~~~']]) {
    const v = view(marker, 1);
    assert.equal(pairMarkdown(v, 1, 1, marker), true, marker);
    assert.equal(v.state.doc.toString(), doc);
    v.destroy();
  }
}
{
  const v = view('', 0);
  assert.equal(pairMarkdown(v, 0, 0, '*'), false, 'start of doc is not paired');
  v.destroy();
}
{
  const v = view('`*`', 2);
  assert.equal(pairMarkdown(v, 2, 2, '*'), false, 'code is not paired');
  v.destroy();
}

console.log('input tests passed');
