// GFM tables: parsing, styling and Tab navigation (jsdom).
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
const { tableKeymap, tablePlugin, nextCell } = await import('../src/tables.js');

const make = (doc, pos) => {
  const view = new EditorView({
    parent: document.getElementById('ed'),
    state: EditorState.create({ doc, selection: { anchor: pos }, extensions: [markdownSupport, tablePlugin, tableKeymap] }),
  });
  forceParsing(view, doc.length);
  return view;
};
const press = (view, key, mods = {}) => view.contentDOM.dispatchEvent(
  new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods }));

const doc = '| a | b |\n| - | - |\n| 1 | 2 |';
const view = make(doc, 2);

assert.ok([...view.contentDOM.querySelectorAll('.cm-table-head')].some((e) => e.textContent.includes('| a | b |')));
assert.ok([...view.contentDOM.querySelectorAll('.cm-table-delim')].some((e) => e.textContent.includes('| - | - |')));

press(view, 'Tab');
assert.equal(view.state.selection.main.head, 6, 'Tab goes to the next cell');
press(view, 'Tab');
assert.equal(view.state.selection.main.head, 22, 'Tab goes to the next row');
press(view, 'Tab');
assert.equal(view.state.selection.main.head, 26, 'Tab goes to the last cell');
press(view, 'Tab');
assert.equal(view.state.doc.toString(), doc + '\n|  |  |', 'Tab on the last cell adds a row');
assert.equal(view.state.selection.main.head, 31, 'caret in the new row');

view.dispatch({ selection: { anchor: 26 } });
press(view, 'Tab', { shiftKey: true });
assert.equal(view.state.selection.main.head, 22, 'Shift+Tab goes to the previous cell');

const outside = make('hello', 2);
assert.equal(nextCell({ state: outside.state, dispatch: () => {} }), false, 'no table, no navigation');
outside.destroy();
view.destroy();

console.log('table tests passed');
