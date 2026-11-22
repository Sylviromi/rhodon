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
// jsdom has no layout; CodeMirror's block-widget measuring asks for client rects.
w.Range.prototype.getClientRects = () => [];
w.Range.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 });

const { EditorView } = await import('@codemirror/view');
const { EditorState } = await import('@codemirror/state');
const { forceParsing } = await import('@codemirror/language');
const { markdownSupport } = await import('../src/markdown-support.js');
const { tableKeymap, tableField, nextCell, insertColumn, insertRow } = await import('../src/tables.js');

const make = (doc, pos) => {
  const view = new EditorView({
    parent: document.getElementById('ed'),
    state: EditorState.create({ doc, selection: { anchor: pos }, extensions: [markdownSupport, tableField, tableKeymap] }),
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

// --- rendering when the cursor is outside the table ---
const renderedDoc = '| a | b |\n| :-: | ---: |\n| 1 | 2 |\n\nafter';
const renderedView = make(renderedDoc, renderedDoc.length);
const rendered = renderedView.contentDOM.querySelector('.cm-rendered-table');
assert.ok(rendered, 'table is rendered while the cursor is outside');
const ths = [...rendered.querySelectorAll('th')];
assert.deepEqual(ths.map((e) => e.textContent), ['a', 'b']);
assert.equal(ths[0].style.textAlign, 'center');
assert.equal(ths[1].style.textAlign, 'right');
assert.deepEqual([...rendered.querySelectorAll('td')].map((e) => e.textContent), ['1', '2']);
assert.equal(renderedView.contentDOM.querySelectorAll('.cm-table-head').length, 0, 'source styling hidden while rendered');

const cell = rendered.querySelector('td');
cell.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
await new Promise((r) => setTimeout(r, 0));
assert.equal(renderedView.contentDOM.querySelector('.cm-rendered-table'), null, 'click reveals the source');
assert.equal(renderedView.state.selection.main.head, renderedDoc.indexOf('| 1 | 2 |') + 2, 'caret lands in the clicked cell');
renderedView.destroy();

// --- inserting columns and rows in both directions ---
{
  const v = make(doc, 2); // cell a
  assert.equal(insertColumn({ state: v.state, dispatch: (tr) => v.dispatch(tr) }, 1), true);
  assert.equal(v.state.doc.toString(),
    '| a |   | b |\n| - | --- | - |\n| 1 |   | 2 |', 'column to the right of a');
  assert.equal(v.state.doc.lineAt(v.state.selection.main.head).number, 1, 'caret in the new header cell');
  v.destroy();
}
{
  const v = make(doc, 6); // cell b
  assert.equal(insertColumn({ state: v.state, dispatch: (tr) => v.dispatch(tr) }, -1), true);
  assert.equal(v.state.doc.toString(),
    '| a |   | b |\n| - | --- | - |\n| 1 |   | 2 |', 'column to the left of b');
  v.destroy();
}
{
  const v = make(doc, 6); // cell b
  assert.equal(insertColumn({ state: v.state, dispatch: (tr) => v.dispatch(tr) }, 1), true);
  assert.equal(v.state.doc.toString(),
    '| a | b |   |\n| - | - | --- |\n| 1 | 2 |   |', 'column after the last cell');
  v.destroy();
}
{
  const v = make(doc, 2); // cell a
  assert.equal(insertColumn({ state: v.state, dispatch: (tr) => v.dispatch(tr) }, -1), true);
  assert.equal(v.state.doc.toString(),
    '|   | a | b |\n| --- | - | - |\n|   | 1 | 2 |', 'column before the first cell');
  v.destroy();
}
{
  const v = make(doc, 22); // body cell 1
  assert.equal(insertRow({ state: v.state, dispatch: (tr) => v.dispatch(tr) }, 1), true);
  assert.equal(v.state.doc.toString(),
    '| a | b |\n| - | - |\n| 1 | 2 |\n|   |   |', 'row below');
  assert.equal(v.state.doc.lineAt(v.state.selection.main.head).number, 4);
  v.destroy();
}
{
  const v = make(doc, 22);
  assert.equal(insertRow({ state: v.state, dispatch: (tr) => v.dispatch(tr) }, -1), true);
  assert.equal(v.state.doc.toString(),
    '| a | b |\n| - | - |\n|   |   |\n| 1 | 2 |', 'row above');
  assert.equal(v.state.doc.lineAt(v.state.selection.main.head).number, 3);
  v.destroy();
}
{
  const compact = '|a|b|\n|-|-|\n|1|2|';
  const v = make(compact, 1);
  assert.equal(insertColumn({ state: v.state, dispatch: (tr) => v.dispatch(tr) }, 1), true);
  assert.equal(v.state.doc.toString(),
    '|a|   |b|\n|-| --- |-|\n|1|   |2|', 'existing padding is preserved');
  v.destroy();
}
{
  const v = make(doc, 6);
  press(v, 'ArrowLeft', { altKey: true, shiftKey: true });
  assert.equal(v.state.doc.toString(),
    '| a |   | b |\n| - | --- | - |\n| 1 |   | 2 |', 'Alt+Shift+Left inserts a column');
  v.destroy();
}

// --- shortcuts work with the caret between cells too ---
{
  const v = make(doc, 4); // the pipe between a and b
  press(v, 'ArrowRight', { altKey: true, shiftKey: true });
  assert.equal(v.state.doc.toString(),
    '| a |   | b |\n| - | --- | - |\n| 1 |   | 2 |', 'Alt+Shift+Right on a pipe inserts a column');
  v.destroy();
}
{
  const v = make(doc, 5); // padding before b
  press(v, 'ArrowLeft', { altKey: true, shiftKey: true });
  assert.equal(v.state.doc.toString(),
    '| a |   | b |\n| - | --- | - |\n| 1 |   | 2 |', 'Alt+Shift+Left on padding inserts a column');
  v.destroy();
}
{
  const v = make(doc, 24); // pipe in the body row
  press(v, 'ArrowDown', { altKey: true, shiftKey: true });
  assert.equal(v.state.doc.toString(),
    '| a | b |\n| - | - |\n| 1 | 2 |\n|   |   |', 'Alt+Shift+Down on a pipe inserts below');
  v.destroy();
}
{
  const v = make(doc, 24);
  press(v, 'ArrowUp', { altKey: true, shiftKey: true });
  assert.equal(v.state.doc.toString(),
    '| a | b |\n| - | - |\n|   |   |\n| 1 | 2 |', 'Alt+Shift+Up on a pipe inserts above');
  v.destroy();
}

// --- inline markdown in rendered cells ---
const richDoc = '| **bold** | *em* | `code` | ~~del~~ | [label](https://e) |\n| --- | --- | --- | --- | --- |\n| x | y | z | w | v |\n\nafter';
const rich = make(richDoc, richDoc.length);
const rtable = rich.contentDOM.querySelector('.cm-rendered-table');
assert.ok(rtable, 'rich table rendered');
assert.equal(rtable.querySelector('th strong')?.textContent, 'bold');
assert.equal(rtable.querySelector('th em')?.textContent, 'em');
assert.equal(rtable.querySelector('th code')?.textContent, 'code');
assert.equal(rtable.querySelector('th s')?.textContent, 'del');
assert.equal(rtable.querySelector('th .cm-table-link')?.textContent, 'label');
assert.equal(rtable.querySelector('th .cm-table-link')?.title, 'https://e');
assert.ok(!rtable.textContent.includes('**'), 'markers are not shown');
rich.destroy();

console.log('table tests passed');
