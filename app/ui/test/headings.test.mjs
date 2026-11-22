// [[note#heading]] heading lookup.
// Run with: npm test
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { headingPosition, headingSlug } from '../src/headings.js';

const doc = [
  '# First',
  '',
  '## Two Words',
  '',
  'Setext Heading',
  '--------------',
  '',
  '```md',
  '# Fenced',
  '```',
  '',
  '## trailing hashes ##',
].join('\n');
const state = EditorState.create({ doc });

const at = (needle) => doc.indexOf(needle);
assert.equal(headingPosition(state, 'First'), at('# First'));
assert.equal(headingPosition(state, 'two words'), at('## Two Words'), 'case-insensitive');
assert.equal(headingPosition(state, 'two-words'), at('## Two Words'), 'slug match');
assert.equal(headingPosition(state, 'Setext Heading'), at('Setext Heading'));
assert.equal(headingPosition(state, 'setext-heading'), at('Setext Heading'));
assert.equal(headingPosition(state, 'trailing hashes'), at('## trailing hashes'), 'closing hashes ignored');
assert.equal(headingPosition(state, 'Fenced'), null, 'headings inside fences are ignored');
assert.equal(headingPosition(state, 'missing'), null);
assert.equal(headingPosition(state, '  '), null);
assert.equal(headingSlug('Two Words!'), 'two-words');

console.log('heading tests passed');
