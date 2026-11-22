// External markdown links and their click handler (jsdom).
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
const { externalLinkAt, externalLinkExtensions } = await import('../src/external-links.js');

const doc = [
  '[text](https://example.com/a) and <https://autolink.example> and www.bare.example',
  '[w](www.schemeless.example)',
  '[mail](mailto:a@b.c)',
  '[relative](notes/other.md)',
  '[script](javascript:alert(1))',
  '[ref][id]',
  '`[code](https://code.example)`',
].join('\n');

const opened = [];
const [plugin, click] = externalLinkExtensions((url) => opened.push(url));
const view = new EditorView({
  parent: document.getElementById('ed'),
  state: EditorState.create({ doc, extensions: [markdownSupport, plugin, click] }),
});
forceParsing(view, doc.length);

const at = (needle) => doc.indexOf(needle) + 1;
assert.equal(externalLinkAt(view.state, at('text'))?.url, 'https://example.com/a');
assert.equal(externalLinkAt(view.state, at('autolink.example'))?.url, 'https://autolink.example');
assert.equal(externalLinkAt(view.state, at('bare.example'))?.url, 'https://www.bare.example', 'www links gain https');
assert.equal(externalLinkAt(view.state, at('schemeless.example'))?.url, 'https://www.schemeless.example');
assert.equal(externalLinkAt(view.state, at('mailto'))?.url, 'mailto:a@b.c');
assert.equal(externalLinkAt(view.state, at('relative')), null, 'relative links are not external');
assert.equal(externalLinkAt(view.state, at('script')), null, 'javascript: is refused');
assert.equal(externalLinkAt(view.state, at('ref')), null, 'reference links are not resolved');
assert.equal(externalLinkAt(view.state, at('code.example')), null, 'code is not a link');
assert.ok([...view.contentDOM.querySelectorAll('.cm-extlink')].some((e) => e.textContent === 'www.bare.example'), 'bare www is decorated');
assert.ok([...view.contentDOM.querySelectorAll('.cm-extlink')].some((e) => e.textContent.includes('https://autolink.example')), 'bare https is decorated');

const marked = [...view.contentDOM.querySelectorAll('.cm-extlink')].map((e) => e.textContent);
assert.ok(marked.some((t) => t.includes('https://example.com/a')), 'inline link is decorated');
assert.ok(marked.some((t) => t.includes('mailto:a@b.c')), 'mailto link is decorated');
assert.ok(!marked.some((t) => t.includes('other.md')), 'relative link is not decorated');

view.posAtCoords = () => at('text');
view.contentDOM.dispatchEvent(new w.MouseEvent('mousedown', {
  bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 10, clientY: 10,
}));
assert.deepEqual(opened, ['https://example.com/a'], 'Ctrl+click opens the link');

view.destroy();
console.log('external link tests passed');
