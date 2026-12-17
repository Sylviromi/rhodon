// Phone toolbar formatting commands.
// Run with: npm test
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { wrap, cycleHeading, toggleBullet, toggleQuote, toggleNumbered } from '../src/format.js';

const run = (cmd, doc, anchor = 0, head = anchor) => {
  let state = EditorState.create({ doc, selection: { anchor, head } });
  cmd({ state, dispatch: (tr) => { state = tr.state; } });
  return { doc: state.doc.toString(), sel: [state.selection.main.from, state.selection.main.to] };
};

assert.deepEqual(run(wrap('**'), 'a word b', 2, 6), { doc: 'a **word** b', sel: [4, 8] });
assert.deepEqual(run(wrap('**'), 'a **word** b', 4, 8), { doc: 'a word b', sel: [2, 6] }, 'unwraps');
assert.deepEqual(run(wrap('**'), 'ab', 1), { doc: 'a****b', sel: [3, 3] }, 'empty selection puts the cursor inside');
assert.deepEqual(run(wrap('[[', ']]'), 'see note', 4, 8), { doc: 'see [[note]]', sel: [6, 10] });

assert.equal(run(cycleHeading, 'title', 2).doc, '# title');
assert.equal(run(cycleHeading, '# title', 2).doc, '## title');
assert.equal(run(cycleHeading, '## title').doc, '### title');
assert.equal(run(cycleHeading, '### title').doc, 'title');
assert.equal(run(cycleHeading, 'a\nb', 3).doc, 'a\n# b', 'acts on the cursor line');

assert.equal(run(toggleBullet, 'item').doc, '- item');
assert.equal(run(toggleBullet, '  item').doc, '  - item', 'keeps indentation');
assert.equal(run(toggleBullet, '- item').doc, 'item');
assert.equal(run(toggleBullet, '  - [x] done').doc, '  done', 'removes a task box with the bullet');
assert.equal(run(toggleQuote, 'said').doc, '> said');
assert.equal(run(toggleQuote, '  > said').doc, '  said', 'removes it again, keeping the indent');
assert.equal(run(toggleNumbered, 'step').doc, '1. step');
assert.equal(run(toggleNumbered, '12. step').doc, 'step');

console.log('format tests passed');
