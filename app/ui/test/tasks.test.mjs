// Task list rendering and commands, exercised in a real DOM (jsdom).
// Run with: npm test
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';

const dom = new JSDOM('<!doctype html><html><body><div id="ed"></div></body></html>', { pretendToBeVisual: true });
const w = dom.window;
for (const k of ['window', 'document', 'navigator', 'MutationObserver', 'requestAnimationFrame',
  'cancelAnimationFrame', 'getComputedStyle', 'Element', 'Node', 'HTMLElement', 'Event',
  'KeyboardEvent', 'MouseEvent', 'InputEvent', 'DOMParser', 'Range', 'DocumentFragment']) {
  if (w[k] !== undefined) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
}
globalThis.getSelection = () => w.getSelection();

// Imported after the DOM globals exist.
const { EditorView, keymap } = await import('@codemirror/view');
const { EditorState } = await import('@codemirror/state');
const { defaultKeymap } = await import('@codemirror/commands');
const { markdownSupport } = await import('../src/markdown-support.js');
const { forceParsing } = await import('@codemirror/language');
const { taskPlugin, taskKeymap, toggleTaskLine, continueTask } = await import('../src/tasks.js');

const make = (doc, pos = 0) => {
  const view = new EditorView({
    parent: document.getElementById('ed'),
    state: EditorState.create({
      doc,
      selection: { anchor: pos },
      extensions: [keymap.of([...defaultKeymap]), markdownSupport, taskPlugin, taskKeymap],
    }),
  });
  // Deterministic parse: the plugin should then rebuild without code-block items.
  forceParsing(view, doc.length);
  return view;
};
const run = (view, cmd) => cmd({ state: view.state, dispatch: (tr) => view.dispatch(tr) });
const boxes = (view) => [...view.contentDOM.querySelectorAll('input.cm-task-box')];
const press = (view, key, mods = {}) => {
  view.contentDOM.dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods }));
};

// --- rendering ---
{
  const doc = '- [ ] one\n- [x] two\n- [X] three\n* [] four\n  - [ ] nested\nnot a task [ ] wow\n---\n- [x]link\n1. [ ] ordered';
  const view = make(doc);
  const bs = boxes(view);
  assert.equal(bs.length, 6, 'six task checkboxes, "- [x]link" is not a task');
  assert.deepEqual(bs.map((b) => b.checked), [false, true, true, false, false, false]);
  assert.equal(view.contentDOM.textContent.includes('[x]link'), true, 'non-task bracket text stays visible');
  assert.equal(view.contentDOM.querySelectorAll('.cm-line.cm-task-done').length, 2, 'completed lines dimmed');
  assert.equal(view.contentDOM.querySelectorAll('.cm-task-done-text').length, 2, 'text struck, checkbox/bullet not');
  assert.equal(view.state.doc.toString(), doc, 'source text untouched');
  view.destroy();
}

// --- labels for assistive tech ---
{
  const view = make('- [ ] water the plants\n- [x] **bold** task\n- [ ]');
  assert.deepEqual(boxes(view).map((b) => b.getAttribute('aria-label')), ['water the plants', '**bold** task', 'Task']);
  view.destroy();
}

// --- fenced and indented code is not a task list ---
{
  const doc = '- [ ] outside\n```\n- [ ] inside fence\n```\n\n    - [ ] inside indented code\n\n- [ ] after';
  const view = make(doc);
  assert.deepEqual(view.state.doc.toString(), doc);
  assert.deepEqual(boxes(view).map((b) => b.getAttribute('aria-label')), ['outside', 'after']);
  view.destroy();
}

// --- a 4-space nested list is still a list, not code ---
{
  const view = make('- parent\n    - [ ] nested child');
  assert.deepEqual(boxes(view).map((b) => b.getAttribute('aria-label')), ['nested child']);
  view.destroy();
}

// --- clicking a checkbox toggles the document ---
{
  const view = make('- [ ] first\n- [x] second');
  boxes(view)[0].click();
  assert.equal(view.state.doc.toString(), '- [x] first\n- [x] second');
  assert.equal(boxes(view)[0].checked, true, 'checkbox re-rendered as checked');
  boxes(view)[1].click();
  assert.equal(view.state.doc.toString(), '- [x] first\n- [ ] second');
  assert.equal(boxes(view)[1].checked, false);
  view.destroy();
}

// --- [] and [X] variants toggle ---
{
  const view = make('- [] empty\n- [X] upper');
  boxes(view)[0].click();
  assert.equal(view.state.doc.toString(), '- [x] empty\n- [X] upper');
  boxes(view)[1].click();
  assert.equal(view.state.doc.toString(), '- [x] empty\n- [ ] upper');
  view.destroy();
}

// --- Mod-Enter: toggle and taskify ---
{
  const doc = '- [ ] one\n- bullet item\nplain text\n   indented\n[ ] bare\n  [x] bare indented';
  const view = make(doc, doc.indexOf('[ ]') + 1);
  assert.equal(run(view, toggleTaskLine), true);
  assert.equal(view.state.doc.toString(), doc.replace('- [ ] one', '- [x] one'));

  view.dispatch({ selection: { anchor: doc.indexOf('bullet') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /- \[ \] bullet item/);

  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('plain') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /- \[ \] plain text/);

  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('indented') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /   - \[ \] indented/);

  // A bare checkbox gets a bullet, not a second checkbox.
  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('bare') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /\n- \[ \] bare\n/);

  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('bare indented') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /\n  - \[x\] bare indented$/);
  view.destroy();
}

// --- Enter continues a task, preserving indent / marker / numbering ---
{
  const doc = '- [ ] one\n  - [x] sub\n1. [ ] step';
  const view = make(doc, 9); // end of first line
  assert.equal(run(view, continueTask), true);
  assert.equal(view.state.doc.toString(), '- [ ] one\n- [ ] \n  - [x] sub\n1. [ ] step');
  assert.equal(view.state.selection.main.head, 16, 'caret after new task marker');

  view.dispatch({ selection: { anchor: view.state.doc.length } });
  run(view, continueTask);
  assert.equal(view.state.doc.toString(), '- [ ] one\n- [ ] \n  - [x] sub\n1. [ ] step\n2. [ ] ', 'ordered marker increments');
  view.destroy();
}

// --- inserting into an ordered task list renumbers the items after it ---
{
  const doc = '1. [ ] a\n2. [ ] b\n3. [ ] c';
  const view = make(doc, 8); // end of item 1
  assert.equal(run(view, continueTask), true);
  assert.equal(view.state.doc.toString(), '1. [ ] a\n2. [ ] \n3. [ ] b\n4. [ ] c');
  assert.equal(view.state.selection.main.head, 16, 'caret at the end of the new item');
  view.destroy();
}
{
  const doc = '  1. [ ] a\n  2. [ ] b';
  const view = make(doc, doc.indexOf('\n'));
  run(view, continueTask);
  assert.equal(view.state.doc.toString(), '  1. [ ] a\n  2. [ ] \n  3. [ ] b', 'same indent only');
  view.destroy();
}

// --- Enter on an empty task ends the list ---
{
  const doc = '- [ ] one\n- [ ] \nafter';
  const view = make(doc, doc.indexOf('- [ ] \nafter') + 6);
  assert.equal(run(view, continueTask), true);
  assert.equal(view.state.doc.toString(), '- [ ] one\n\nafter');
  assert.equal(view.state.selection.main.head, '- [ ] one\n'.length, 'caret on the blank line');
  view.destroy();
}

// --- Enter in the middle / on non-task lines is left to CodeMirror ---
{
  const doc = '- [ ] one two\nplain';
  const view = make(doc, 8); // inside "one two"
  assert.equal(run(view, continueTask), false);
  view.dispatch({ selection: { anchor: doc.indexOf('plain') + 5 } });
  assert.equal(run(view, continueTask), false);
  view.destroy();
}

// --- tasks inside code are not commands either ---
{
  const doc = '```\n- [ ] code\n```';
  const view = make(doc, doc.indexOf('code') + 4); // end of the code line
  assert.equal(run(view, continueTask), false);
  assert.equal(run(view, toggleTaskLine), false);
  press(view, 'Enter', { ctrlKey: true });
  assert.ok(view.state.doc.toString().includes('- [ ] code'), 'code line untouched');
  assert.ok(!view.state.doc.toString().includes('- [x]'), 'Ctrl+Enter does not toggle in code');
  view.destroy();
}
{
  const doc = '```\n- [ ] code\n```';
  const view = make(doc, doc.indexOf('code') + 4);
  press(view, 'Enter');
  assert.equal(view.state.doc.toString(), '```\n- [ ] code\n\n```', 'plain Enter falls through inside code');
  view.destroy();
}

// --- non-task lists still get the markdown language's continuation ---
{
  const doc = '- item';
  const view = make(doc, doc.length);
  press(view, 'Enter');
  assert.equal(view.state.doc.toString(), '- item\n- ', 'fallback to insertNewlineContinueMarkup');
  view.destroy();
}

// --- blockquoted task lists ---
{
  const doc = '> - [ ] quoted\n> > - [x] deep\n> - [ ] next';
  const view = make(doc);
  assert.deepEqual(boxes(view).map((b) => b.checked), [false, true, false]);
  assert.equal(view.contentDOM.querySelectorAll('.cm-line.cm-task-done').length, 1);
  view.destroy();
}
{
  const doc = '> plain quote\n> - bullet\n> [ ] bare\n> - [x] done';
  const view = make(doc, doc.indexOf('plain') + 2);
  run(view, toggleTaskLine);
  assert.equal(view.state.doc.toString(), '> - [ ] plain quote\n> - bullet\n> [ ] bare\n> - [x] done');

  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('bullet') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /> - \[ \] bullet/);

  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('bare') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /> - \[ \] bare/);

  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf('done') } });
  run(view, toggleTaskLine);
  assert.match(view.state.doc.toString(), /> - \[ \] done/);
  view.destroy();
}
{
  const doc = '> 1. [ ] a\n> 2. [ ] b\n> 3. [ ] c';
  const view = make(doc, doc.indexOf('\n'));
  run(view, continueTask);
  assert.equal(view.state.doc.toString(), '> 1. [ ] a\n> 2. [ ] \n> 3. [ ] b\n> 4. [ ] c');
  view.destroy();
}
{
  const doc = '> - [ ] a';
  const view = make(doc, doc.length);
  run(view, continueTask);
  assert.equal(view.state.doc.toString(), '> - [ ] a\n> - [ ] ');
  view.destroy();
}
{
  const doc = '> - [ ] \n> text';
  const view = make(doc, 8);
  assert.equal(run(view, continueTask), true);
  assert.equal(view.state.doc.toString(), '> \n> text', 'empty quoted task keeps the quote');
  assert.equal(view.state.selection.main.head, 2);
  view.destroy();
}

// --- real key events go through the keymap, in order ---
{
  const doc = '- [ ] one';
  const view = make(doc, doc.length);
  press(view, 'Enter');
  assert.equal(view.state.doc.toString(), '- [ ] one\n- [ ] ', 'Enter continues the task');
  assert.equal(view.state.selection.main.head, doc.length + 7, 'caret at end of new task');

  press(view, 'Enter');
  assert.equal(view.state.doc.toString(), '- [ ] one\n', 'second Enter ends the list');
  assert.equal(view.state.selection.main.head, view.state.doc.length, 'caret on the blank line');

  press(view, 'Enter');
  assert.equal(view.state.doc.toString(), '- [ ] one\n\n', 'plain Enter falls through to defaultKeymap');

  const before = view.state.doc.toString();
  view.dispatch({ selection: { anchor: 3 } });
  press(view, 'Enter', { ctrlKey: true });
  assert.equal(view.state.doc.toString(), before.replace('- [ ] one', '- [x] one'), 'Ctrl+Enter toggles the task');
  view.destroy();
}

console.log('task list tests passed');

{
  // an empty line becomes a task with the cursor after the box, ready to type
  let state = EditorState.create({ doc: 'a\n', selection: { anchor: 2 } });
  toggleTaskLine({ state, dispatch: (tr) => { state = tr.state; } });
  assert.equal(state.doc.toString(), 'a\n- [ ] ');
  assert.equal(state.selection.main.head, 8);
  console.log('toggle task cursor test passed');
}
