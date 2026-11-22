// #tag styling and click-to-search, in a real DOM (jsdom).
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
const { markdownSupport } = await import('../src/markdown-support.js');
const { forceParsing } = await import('@codemirror/language');
const { tagAt, tagExtensions } = await import('../src/tags.js');

const doc = [
  '# Heading',
  '',
  '#tag and #nested/tag, #123, foo#bar',
  '`#inline`',
  '',
  '```md',
  '#fenced',
  '```',
  '',
  '[[#section]] and [#linked](https://example.com#frag)',
].join('\n');

const searched = [];
const [tagPlugin, tagClick] = tagExtensions((name) => searched.push(name));
const view = new EditorView({
  parent: document.getElementById('ed'),
  state: EditorState.create({ doc, extensions: [markdownSupport, tagPlugin, tagClick] }),
});
forceParsing(view, doc.length);

const at = (needle) => doc.indexOf(needle) + 1;
const nameAt = (needle) => tagAt(view.state, at(needle))?.name ?? null;

assert.equal(nameAt('#tag'), 'tag');
assert.equal(nameAt('#nested/tag'), 'nested/tag');
assert.equal(nameAt('#123'), null, 'all-digit tags are not tags');
assert.equal(nameAt('foo#bar'), null, 'needs a boundary before #');
assert.equal(nameAt('#inline'), null, 'inline code is not a tag');
assert.equal(nameAt('#fenced'), null, 'fenced code is not a tag');
assert.equal(nameAt('#section'), null, 'a wiki link section is not a tag');
assert.equal(nameAt('example.com#frag'), null, 'a URL fragment is not a tag');
assert.equal(tagAt(view.state, doc.indexOf('# Heading') + 1), null, 'a heading sigil is not a tag');

const styled = [...view.contentDOM.querySelectorAll('.cm-tag')].map((e) => e.textContent);
assert.ok(styled.includes('#tag'), 'plain tag styled');
assert.ok(styled.includes('#nested/tag'), 'nested tag styled');
assert.ok(!styled.includes('#123'), 'numeric tag not styled');
assert.ok(!styled.includes('#fenced'), 'fenced tag not styled');
assert.ok(!styled.includes('#section'), 'wiki section not styled');

// Clicking a tag searches for it.
view.posAtCoords = () => at('#tag');
view.contentDOM.dispatchEvent(new w.MouseEvent('mousedown', {
  bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 10, clientY: 10,
}));
assert.deepEqual(searched, ['tag']);

view.destroy();
console.log('tag tests passed');
