// Settings and word counting.
// Run with: npm test
import assert from 'node:assert/strict';
import { countWords, loadSettings, saveSettings, spellcheckAttrs } from '../src/settings.js';

assert.deepEqual(countWords(''), { words: 0, chars: 0 });
assert.equal(countWords('# Hello world').words, 2, 'heading marker is not a word');
assert.equal(countWords('- [ ] one\n- [x] two').words, 2, 'list and task markers are not words');
assert.equal(countWords('see [the docs](https://example.com) now').words, 4, 'link labels count');
assert.equal(countWords('| a | b |\n| - | - |').words, 2, 'table pipes are not words');
assert.equal(countWords('hello   world\n\nnext').words, 3);
assert.equal(countWords('hello').chars, 5);

const store = new Map();
const fake = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
assert.deepEqual(loadSettings(fake), { words: true, spellcheck: true, scale: 'normal', theme: 'system', avatar: 'raccoon', autoUpdate: false }, 'defaults');
saveSettings({ words: false, spellcheck: false, scale: 'large', theme: 'dark' }, fake);
assert.deepEqual(loadSettings(fake), { words: false, spellcheck: false, scale: 'large', theme: 'dark', avatar: 'raccoon', autoUpdate: false }, 'round trip');
store.set('settings', 'not json');
assert.deepEqual(loadSettings(fake), { words: true, spellcheck: true, scale: 'normal', theme: 'system', avatar: 'raccoon', autoUpdate: false }, 'bad json falls back');

assert.deepEqual(spellcheckAttrs(true), { spellcheck: 'true' });
assert.deepEqual(spellcheckAttrs(false), { spellcheck: 'false' });

console.log('settings tests passed');
