// Emoji shortcodes rendered in a real DOM (jsdom).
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
const { emojiPlugin } = await import('../src/emoji.js');

const doc = [
  ':smile: and :+1: and :tada:',
  ':not_a_code:',
  'foo:smile: and 10:30:00',
  '`:smile:` inline code',
  '',
  '```md',
  ':smile:',
  '```',
  '',
  '\\:smile:',
  '[url](https://example.com/:smile:)',
].join('\n');

const view = new EditorView({
  parent: document.getElementById('ed'),
  state: EditorState.create({ doc, extensions: [markdownSupport, emojiPlugin] }),
});
forceParsing(view, doc.length);

const rendered = [...view.contentDOM.querySelectorAll('.cm-emoji')].map((e) => e.textContent);
assert.deepEqual(rendered, ['😄', '👍', '🎉'], 'only known shortcodes outside code/URLs/escapes render');
assert.equal(view.state.doc.toString(), doc, 'source text untouched');

view.destroy();
console.log('emoji tests passed');
