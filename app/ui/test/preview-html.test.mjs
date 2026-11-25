// Preview HTML sanitizer and image policy (jsdom).
// Run with: node test/preview-html.test.mjs
import { JSDOM } from 'jsdom';
import assert from 'node:assert/strict';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
const w = dom.window;
for (const k of ['window', 'document', 'navigator', 'MutationObserver', 'Element', 'Node',
  'HTMLElement', 'Document', 'DocumentFragment', 'Event', 'MouseEvent', 'DOMParser']) {
  if (w[k] !== undefined) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
}

// Imported after the DOM globals exist.
const { sanitizePreviewHtml } = await import('../src/preview-html.js');

const body = (html) => new DOMParser().parseFromString(sanitizePreviewHtml(html), 'text/html').body;

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// --- elements dropped with their contents ---
{
  const b = body(`
    <p>before</p>
    <script>alert('script text')</script>
    <style>.x { color: red }</style>
    <noscript><p>noscript text</p></noscript>
    <iframe src="https://example.com"><p>iframe text</p></iframe>
    <object data="x">object text</object>
    <audio src="x">audio text</audio>
    <form><input value="form text"><button>button text</button></form>
    <p>after</p>
  `);
  const text = b.textContent.replace(/\s+/g, ' ').trim();
  assert.equal(text, 'before after', 'only surrounding text survives');
  assert.equal(b.querySelector('script, style, noscript, iframe, object, audio, form, button'), null);
  assert.ok(!text.includes('script text'));
  assert.ok(!text.includes('iframe text'));
}

// --- script/style-like raw text never leaks as text ---
{
  const b = body('<p>ok</p><script>document.body.innerHTML = "pwned"</script><style>body{display:none}</style>');
  assert.equal(b.textContent, 'ok');
}

// --- event handlers are stripped everywhere ---
{
  const b = body(`
    <a href="https://example.com" onclick="steal()" onmouseover="x()">link</a>
    <p onerror="x()" onclick="y()">paragraph</p>
    <img src="https://cdn.example/a.png" alt="remote" onerror="alert(1)">
  `);
  const a = b.querySelector('a');
  assert.equal(a.getAttribute('href'), 'https://example.com');
  assert.equal(a.hasAttribute('onclick'), false);
  assert.equal(a.hasAttribute('onmouseover'), false);
  assert.equal(b.querySelector('p').hasAttribute('onerror'), false);
  assert.equal(b.querySelector('p').hasAttribute('onclick'), false);
  assert.equal(b.querySelector('img'), null, 'remote image was turned into an anchor');
  assert.equal(b.querySelector('a.img-remote').hasAttribute('onerror'), false);
}

// --- javascript: hrefs are removed, anchor text kept ---
{
  const b = body(`
    <a href="javascript:alert(1)">keep me</a>
    <a href="  jAvA\nScRiPt:alert(1)">also kept</a>
    <a href="java\tscript:alert(1)">tabbed</a>
  `);
  const anchors = [...b.querySelectorAll('a')];
  assert.equal(anchors.length, 3);
  for (const a of anchors) assert.equal(a.hasAttribute('href'), false, 'unsafe href removed');
  assert.equal(b.textContent.replace(/\s+/g, ' ').trim(), 'keep me also kept tabbed');
}

// --- href allowlist: http, https, mailto, # ---
{
  const b = body(`
    <a href="https://example.com/a">https</a>
    <a href="http://example.com/b">http</a>
    <a href="mailto:a@b.c">mailto</a>
    <a href="#section">hash</a>
    <a href="ftp://example.com/x">ftp</a>
    <a href="data:text/html,<b>x</b>">data</a>
    <a href="//protocol-relative.example/x">protocol relative</a>
  `);
  const hrefs = [...b.querySelectorAll('a')].map((a) => a.getAttribute('href'));
  assert.deepEqual(hrefs, [
    'https://example.com/a',
    'http://example.com/b',
    'mailto:a@b.c',
    '#section',
    null,
    null,
    null,
  ]);
}

// --- remote images become external links, never keeping src ---
{
  const b = body('<img src="https://cdn.example/pic.png" alt="Remote">');
  const a = b.querySelector('a.img-remote');
  assert.ok(a, 'remote image replaced by anchor');
  assert.equal(a.getAttribute('href'), 'https://cdn.example/pic.png');
  assert.equal(a.getAttribute('rel'), 'noreferrer');
  assert.equal(a.textContent, 'Remote');
  assert.equal(b.querySelector('img'), null);
}

{
  const b = body('<img src="//cdn.example/pic.jpg" alt="">');
  const a = b.querySelector('a.img-remote');
  assert.ok(a);
  assert.equal(a.getAttribute('href'), 'https://cdn.example/pic.jpg', 'protocol-relative gains https');
  assert.equal(a.textContent, '//cdn.example/pic.jpg', 'missing alt falls back to URL');
}

// --- vault-relative images keep the element but use data-local-src ---
{
  const b = body('<img src="notes/pic.png" alt="Local" width="320" height="200" style="border:0" id="pic">');
  const img = b.querySelector('img');
  assert.ok(img, 'relative image is kept');
  assert.equal(img.hasAttribute('src'), false, 'src removed');
  assert.equal(img.getAttribute('data-local-src'), 'notes/pic.png');
  assert.equal(img.getAttribute('alt'), 'Local');
  assert.equal(img.getAttribute('width'), '320');
  assert.equal(img.getAttribute('height'), '200');
  assert.equal(img.hasAttribute('style'), false);
  assert.equal(img.hasAttribute('id'), false);
}

{
  const b = body('<img src="a/b/photo.JPEG" alt="x"><img src="diagram.webp" alt="y">');
  assert.deepEqual([...b.querySelectorAll('img')].map((i) => i.getAttribute('data-local-src')), ['a/b/photo.JPEG', 'diagram.webp']);
}

// --- bad relative paths and non-image data URLs are blocked ---
{
  const b = body(`
    <img src="../secret.png" alt="parent">
    <img src="notes/./pic.png" alt="dot segment">
    <img src="/abs/pic.png" alt="absolute">
    <img src="notes//pic.png" alt="empty segment">
    <img src="notes/pic.txt" alt="bad extension">
    <img src="file:///etc/passwd" alt="file">
    <img src="javascript:alert(1)" alt="js">
    <img src="data:text/html,<script>alert(1)</script>" alt="html data">
    <img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svg data">
  `);
  assert.equal(b.querySelector('img'), null, 'none of these keep an image');
  assert.deepEqual(
    [...b.querySelectorAll('span.img-blocked')].map((s) => s.textContent),
    ['parent', 'dot segment', 'absolute', 'empty segment', 'bad extension', 'file', 'js', 'html data', 'svg data'],
  );
}

// --- a leading ./ is normalised, not blocked ---
{
  const b = body('<img src="./pic.png" alt="dot"><img src="././a/b.png" alt="twice">');
  assert.deepEqual(
    [...b.querySelectorAll('img')].map((i) => i.getAttribute('data-local-src')),
    ['pic.png', 'a/b.png'],
  );
}

// --- safe data images are kept, oversized ones are blocked ---
{
  const b = body(`<img src="${PNG_1PX}" alt="dot">`);
  const img = b.querySelector('img');
  assert.ok(img, 'png data URL kept');
  assert.equal(img.getAttribute('src'), PNG_1PX);
  assert.equal(img.getAttribute('alt'), 'dot');
}

{
  const huge = 'data:image/png;base64,' + 'A'.repeat(4_000_000);
  const b = body(`<img src="${huge}" alt="huge">`);
  assert.equal(b.querySelector('img'), null, 'data URL over 4,000,000 chars blocked');
  assert.equal(b.querySelector('span.img-blocked').textContent, 'huge');
}

// --- svg and math are removed with their contents ---
{
  const b = body('<p>a</p><svg onload="alert(1)"><circle r="2"></circle><script>alert(1)</script></svg><math><mi>x</mi></math><p>b</p>');
  assert.equal(b.querySelector('svg'), null);
  assert.equal(b.querySelector('circle'), null);
  assert.equal(b.querySelector('math'), null);
  assert.equal(b.textContent, 'ab');
}

// --- unknown tags are unwrapped, children kept ---
{
  const b = body('<p>start</p><custom-box id="x" onclick="y()"><strong>bold</strong> and <em>em</em></custom-box><p>end</p>');
  assert.equal(b.querySelector('custom-box'), null);
  assert.equal(b.querySelector('strong').textContent, 'bold');
  assert.equal(b.querySelector('em').textContent, 'em');
  assert.equal(b.textContent, 'startbold and emend');
}

// --- checkboxes survive, other inputs do not ---
{
  const b = body(`
    <input type="checkbox" class="cm-task-box other" checked onchange="x()">
    <input type="checkbox">
    <input type="text" value="nope">
    <input type="radio" checked>
  `);
  const inputs = [...b.querySelectorAll('input')];
  assert.equal(inputs.length, 2, 'only checkbox inputs survive');
  assert.equal(inputs[0].getAttribute('type'), 'checkbox');
  assert.equal(inputs[0].getAttribute('class'), 'cm-task-box');
  assert.equal(inputs[0].hasAttribute('checked'), true);
  assert.equal(inputs[0].hasAttribute('onchange'), false);
  assert.equal(inputs[1].getAttribute('type'), 'checkbox');
  assert.equal(inputs[1].hasAttribute('class'), false);
  assert.equal(inputs[1].hasAttribute('checked'), false);
}

// --- wikilinks and tags keep their data attributes and class ---
{
  const b = body(`
    <a class="wikilink evil" data-wiki="Note#Heading" href="#" title="go" id="w" style="color:red">Note</a>
    <a class="cm-tag evil" data-tag="foo/bar" href="javascript:alert(1)" onclick="x()">#foo</a>
  `);
  const [wiki, tag] = b.querySelectorAll('a');
  assert.equal(wiki.getAttribute('class'), 'wikilink');
  assert.equal(wiki.getAttribute('data-wiki'), 'Note#Heading');
  assert.equal(wiki.getAttribute('href'), '#');
  assert.equal(wiki.getAttribute('title'), 'go');
  assert.equal(wiki.hasAttribute('id'), false);
  assert.equal(wiki.hasAttribute('style'), false);
  assert.equal(tag.getAttribute('class'), 'cm-tag');
  assert.equal(tag.getAttribute('data-tag'), 'foo/bar');
  assert.equal(tag.hasAttribute('href'), false);
  assert.equal(tag.hasAttribute('onclick'), false);
}

// --- id, style and unknown attributes are stripped ---
{
  const b = body('<p id="p" class="evil" style="color:red" data-x="1" title="t">text</p>');
  const p = b.querySelector('p');
  assert.equal(p.getAttribute('id'), null);
  assert.equal(p.getAttribute('class'), null);
  assert.equal(p.getAttribute('style'), null);
  assert.equal(p.getAttribute('data-x'), null);
  assert.equal(p.getAttribute('title'), null);
}

// --- table span attributes: numeric kept, others dropped ---
{
  const b = body('<table><tr><td colspan="2" rowspan="x" style="x">a</td><th colspan="3" rowspan="2">b</th></tr></table>');
  const [td, th] = [b.querySelector('td'), b.querySelector('th')];
  assert.equal(td.getAttribute('colspan'), '2');
  assert.equal(td.hasAttribute('rowspan'), false);
  assert.equal(td.hasAttribute('style'), false);
  assert.equal(th.getAttribute('colspan'), '3');
  assert.equal(th.getAttribute('rowspan'), '2');
}

// --- srcset, ping and other image attributes do not survive ---
{
  const b = body('<img src="notes/pic.png" alt="a" srcset="https://evil/x.png 2x" ping="https://track/x" referrerpolicy="unsafe-url">');
  const img = b.querySelector('img');
  assert.equal(img.hasAttribute('src'), false);
  assert.equal(img.getAttribute('data-local-src'), 'notes/pic.png');
  assert.equal(img.hasAttribute('srcset'), false);
  assert.equal(img.hasAttribute('ping'), false);
  assert.equal(img.hasAttribute('referrerpolicy'), false);
}

// --- marked output is sanitized end to end ---
{
  const { marked } = await import('marked');
  const md = [
    '# Title',
    '[click](javascript:alert(1))',
    '![remote](https://tracker.example/pixel.png)',
    '![local](images/pic.png)',
    '<img src=x onerror=alert(1)>',
    '<script>alert(1)</script>',
    '[ok](https://example.com)',
  ].join('\n\n');
  const b = new DOMParser().parseFromString(sanitizePreviewHtml(marked.parse(md)), 'text/html').body;
  assert.equal(b.querySelector('h1').textContent, 'Title');
  assert.equal(b.querySelector('script'), null, 'raw html blocks are dropped');
  assert.equal(b.querySelector('a[href^="javascript"]'), null, 'javascript link has no href');
  assert.equal(b.querySelector('img[src*="tracker"]'), null, 'remote image is never fetched');
  assert.equal(b.querySelector('a.img-remote').getAttribute('href'), 'https://tracker.example/pixel.png');
  assert.equal(b.querySelector('img[onerror]'), null, 'raw image handlers are dropped');
  assert.equal(b.querySelector('img').getAttribute('data-local-src'), 'images/pic.png');
  assert.equal(b.querySelector('a[href="https://example.com"]').textContent, 'ok');
}

console.log('preview html tests passed');
