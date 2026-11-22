// Wiki link decorations and hit-testing, in a real DOM (jsdom).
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

// Imported after the DOM globals exist.
const { EditorView } = await import('@codemirror/view');
const { EditorState } = await import('@codemirror/state');
const { markdownSupport } = await import('../src/markdown-support.js');
const { forceParsing } = await import('@codemirror/language');
const { wikiLinkAt, wikiLinkExtensions, parseWikiLink } = await import('../src/wikilinks.js');

const doc = [
  '[[one]] and [[two|alias]]',
  '[[ ]] and [[|alias]]',
  '',
  '`[[inline]]`',
  '',
  '```md',
  '[[fenced]]',
  '```',
  '',
  '\\[[escaped]]',
  '',
  '> [[quoted]]',
  '[[#heading]]',
].join('\n');

const [wikiPlugin, wikiClick] = wikiLinkExtensions(() => {});
const view = new EditorView({
  parent: document.getElementById('ed'),
  state: EditorState.create({ doc, extensions: [markdownSupport, wikiPlugin, wikiClick] }),
});
forceParsing(view, doc.length);

const at = (needle) => doc.indexOf(needle) + 1;
const nameAt = (needle) => wikiLinkAt(view.state, at(needle))?.name ?? null;

assert.equal(nameAt('[[one]]'), 'one');
assert.equal(nameAt('[[two|alias]]'), 'two|alias');
assert.equal(nameAt('[[quoted]]'), 'quoted', 'wiki links work in blockquotes');
assert.equal(nameAt('[[#heading]]'), '#heading', 'section-only links are valid');
assert.equal(nameAt('[[inline]]'), null, 'inline code is not a link');
assert.equal(nameAt('[[fenced]]'), null, 'fenced code is not a link');
assert.equal(nameAt('[[escaped]]'), null, 'escaped brackets are not a link');
assert.equal(wikiLinkAt(view.state, doc.indexOf(' and ') + 1), null, 'plain text has no link');
assert.equal(nameAt('[[ ]]'), null, 'empty target is not a link');
assert.equal(nameAt('[[|alias]]'), null, 'alias without a target is not a link');

const marked = [...view.contentDOM.querySelectorAll('.cm-wikilink')].map((e) => e.textContent).join('|');
assert.ok(marked.includes('[[one]]'), 'plain wiki link rendered');
assert.ok(marked.includes('[[two|alias]]'), 'aliased wiki link rendered');
assert.ok(marked.includes('[[quoted]]'), 'blockquoted wiki link rendered');
assert.ok(marked.includes('[[#heading]]'), 'section-only link rendered');
assert.ok(!marked.includes('[[inline]]'), 'inline code not rendered');
assert.ok(!marked.includes('[[fenced]]'), 'fenced code not rendered');
assert.ok(!marked.includes('[[escaped]]'), 'escaped link not rendered');
assert.ok(!marked.includes('[[ ]]'), 'empty target not rendered');
assert.ok(!marked.includes('[[|alias]]'), 'alias-only link not rendered');
assert.equal(view.state.doc.toString(), doc, 'source text untouched');
view.destroy();

// --- link parts ---
assert.deepEqual(parseWikiLink('note#Head One|Alias'), { note: 'note', section: 'Head One', alias: 'Alias' });
assert.deepEqual(parseWikiLink('#Only Section'), { note: '', section: 'Only Section', alias: '' });
assert.deepEqual(parseWikiLink('note'), { note: 'note', section: '', alias: '' });

console.log('wiki link tests passed');
