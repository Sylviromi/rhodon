// Editor keyboard commands (jsdom).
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
const { markdown } = await import('@codemirror/lang-markdown');
const { forceParsing } = await import('@codemirror/language');
const { editingKeymap } = await import('../src/editing.js');

const make = (doc, anchor = 0, head = anchor) => {
  const view = new EditorView({
    parent: document.getElementById('ed'),
    state: EditorState.create({ doc, selection: { anchor, head }, extensions: [markdown(), keymap.of([...defaultKeymap, indentWithTab]), editingKeymap] }),
  });
  forceParsing(view, doc.length);
  return view;
};
const press = (view, key, mods = {}) => view.contentDOM.dispatchEvent(
  new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods }));

// --- move line up/down ---
{
  const view = make('a\nb\nc', 3);
  press(view, 'ArrowUp', { altKey: true });
  assert.equal(view.state.doc.toString(), 'b\na\nc', 'Alt+Up moves the line up');
  view.dispatch({ selection: { anchor: 2 } });
  press(view, 'ArrowDown', { altKey: true });
  assert.equal(view.state.doc.toString(), 'b\nc\na', 'Alt+Down moves the line down');
  view.destroy();
}
{
  const view = make('a\nb\nc\nd', 2, 5); // lines 2-3 selected
  press(view, 'ArrowUp', { altKey: true });
  assert.equal(view.state.doc.toString(), 'b\nc\na\nd', 'a multi-line selection moves as a block');
  view.destroy();
}

// --- duplicate lines ---
{
  const view = make('a\nb', 2);
  press(view, 'ArrowUp', { altKey: true, shiftKey: true });
  assert.equal(view.state.doc.toString(), 'a\nb\nb', 'Shift+Alt+Up duplicates upwards');
  view.destroy();
}
{
  const view = make('a\nb', 0);
  press(view, 'ArrowDown', { altKey: true, shiftKey: true });
  assert.equal(view.state.doc.toString(), 'a\na\nb', 'Shift+Alt+Down duplicates downwards');
  view.destroy();
}

// --- select block ---
{
  const view = make('# Head\n\none two\nthree\n\n- [ ] item');
  view.dispatch({ selection: { anchor: 10 } }); // inside "one two"
  press(view, 'i', { ctrlKey: true });
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to),
    'one two\nthree', 'Mod-i selects the paragraph');
  view.destroy();
}
{
  const view = make('- [ ] item');
  view.dispatch({ selection: { anchor: 7 } });
  press(view, 'i', { ctrlKey: true });
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), '[ ] item');
  press(view, 'i', { ctrlKey: true });
  assert.equal(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to), '- [ ] item',
    'a second press selects the list item');
  view.destroy();
}

// --- list outdent ---
{
  const view = make('  - [ ] a\n  - [ ] b', 4);
  press(view, 'Tab', { shiftKey: true });
  assert.equal(view.state.doc.toString(), '- [ ] a\n  - [ ] b', 'Shift-Tab outdents a list item');
  view.destroy();
}
{
  const view = make('  - [ ] parent\n    - [ ] child', 22);
  press(view, 'Tab', { shiftKey: true });
  assert.equal(view.state.doc.toString(), '  - [ ] parent\n  - [ ] child', 'aligns with the parent list');
  view.destroy();
}
{
  const view = make('>   - [ ] q', 7);
  press(view, 'Tab', { shiftKey: true });
  assert.equal(view.state.doc.toString(), '> - [ ] q', 'keeps the blockquote marker');
  view.destroy();
}
{
  const view = make('  - [ ] a\n  - [ ] b', 3, 14);
  press(view, 'Tab', { shiftKey: true });
  assert.equal(view.state.doc.toString(), '- [ ] a\n- [ ] b', 'a selected block outdents together');
  view.destroy();
}
{
  const view = make('  plain', 3);
  press(view, 'Tab', { shiftKey: true });
  assert.equal(view.state.doc.toString(), 'plain', 'non-list lines use the default outdent');
  view.destroy();
}

console.log('editing tests passed');
