// Sanitize the HTML produced for the markdown preview.
//
// Dependency-free: the policy is applied to a parsed document and the cleaned
// innerHTML is returned. Callers can wrap the result in their own container.
//
// Policy summary:
//  - dangerous elements are removed together with their contents;
//  - unknown elements are unwrapped, keeping sanitized children and text;
//  - only a small attribute allowlist survives, and href/src get extra checks;
//  - remote images become external links; vault images keep a data-local-src.

const DROP_WITH_CONTENTS = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'link',
  'meta', 'base', 'form', 'svg', 'math', 'template', 'noscript', 'textarea',
  'select', 'button', 'video', 'audio', 'source',
]);

// Common markdown/HTML flow and inline tags. Anything else is unwrapped.
const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote',
  'br', 'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details',
  'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img', 'input', 'ins', 'kbd',
  'li', 'main', 'mark', 'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp',
  'section', 'small', 'span', 'strike', 'strong', 'sub', 'summary', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul',
  'var', 'wbr',
]);

const ALLOWED_CLASSES = new Set(['wikilink', 'cm-tag', 'cm-task-box', 'blank']);

const ALLOWED_ATTRS = {
  a: new Set(['href', 'title', 'data-wiki', 'data-tag']),
  img: new Set(['src', 'alt', 'title', 'width', 'height', 'data-local-src']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan']),
  input: new Set(['type', 'checked']),
};

const DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const MAX_DATA_IMAGE = 4_000_000;
const SAFE_HREF_RE = /^(?:https?:|mailto:|#)/i;
const REMOTE_IMAGE_RE = /^(?:https?:\/\/|\/\/)/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const VAULT_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif)$/i;
const NUMERIC_RE = /^\d+$/;
// Control characters and whitespace. Stripped before matching URLs.
const CONTROL_RE = /[\u0000-\u0020\u007f-\u009f]/g;

const stripUnsafeUrlChars = (value) => String(value ?? '').replace(CONTROL_RE, '');

const classTokens = (el) => {
  const kept = [];
  for (const name of (el.getAttribute('class') || '').split(/\s+/)) {
    if (ALLOWED_CLASSES.has(name) && !kept.includes(name)) kept.push(name);
  }
  return kept;
};

const numericAttr = (value) => {
  const v = String(value ?? '').trim();
  return NUMERIC_RE.test(v) && Number(v) > 0 ? v : null;
};

function cleanClass(el) {
  const kept = classTokens(el);
  if (kept.length) el.setAttribute('class', kept.join(' '));
  else el.removeAttribute('class');
}

function isRemoteImage(src) {
  return REMOTE_IMAGE_RE.test(src);
}

// A note-relative image path, with leading "./" segments normalised away.
// No scheme, no leading slash/backslash, no empty or dot-prefixed segment, and
// a supported raster extension. Returns the path to resolve, or null.
export function vaultPath(src) {
  if (!src || /[\u0000-\u001f\u007f-\u009f]/.test(src)) return null;
  const path = src.replace(/^(?:\.\/)+/, '');
  if (!path || path.startsWith('/') || path.includes('\\') || SCHEME_RE.test(path)) return null;
  if (!VAULT_EXT_RE.test(path)) return null;
  if (!path.split('/').every((segment) => segment !== '' && !segment.startsWith('.'))) return null;
  return path;
}

function resetImage(el, { src = null, local = null, alt, title, width, height, classes }) {
  for (const attr of [...el.attributes]) el.removeAttribute(attr.name);
  if (classes.length) el.setAttribute('class', classes.join(' '));
  if (alt !== null) el.setAttribute('alt', alt);
  if (title !== null) el.setAttribute('title', title);
  if (width !== null) el.setAttribute('width', width);
  if (height !== null) el.setAttribute('height', height);
  if (src !== null) el.setAttribute('src', src);
  if (local !== null) el.setAttribute('data-local-src', local);
}

function rewriteImage(el, doc) {
  const raw = String(el.getAttribute('src') ?? '').trim();
  const alt = el.getAttribute('alt');
  const title = el.getAttribute('title');
  const width = el.getAttribute('width');
  const height = el.getAttribute('height');
  const classes = classTokens(el);
  const url = stripUnsafeUrlChars(raw);

  if (raw.length <= MAX_DATA_IMAGE && DATA_IMAGE_RE.test(raw)) {
    resetImage(el, { src: raw, alt, title, width, height, classes });
    return el;
  }

  const local = vaultPath(raw);
  if (local) {
    resetImage(el, { local, alt, title, width, height, classes });
    return el;
  }

  if (isRemoteImage(url)) {
    const a = doc.createElement('a');
    a.setAttribute('class', 'img-remote');
    // Protocol-relative URLs cannot reach the OS opener; give them a scheme.
    a.setAttribute('href', url.startsWith('//') ? 'https:' + url : url);
    a.setAttribute('rel', 'noreferrer');
    a.textContent = alt || url;
    return a;
  }

  const span = doc.createElement('span');
  span.setAttribute('class', 'img-blocked');
  span.textContent = alt || 'Image blocked';
  return span;
}

function cleanAttributes(el, tag) {
  const allowed = ALLOWED_ATTRS[tag];
  for (const attr of [...el.attributes]) {
    const name = attr.name.toLowerCase();
    if (name === 'class') continue;
    if (!allowed || !allowed.has(name)) {
      el.removeAttribute(attr.name);
      continue;
    }
    if (name === 'href') {
      const href = stripUnsafeUrlChars(attr.value);
      if (SAFE_HREF_RE.test(href)) el.setAttribute('href', href);
      else el.removeAttribute('href');
    } else if (name === 'colspan' || name === 'rowspan') {
      const v = numericAttr(attr.value);
      if (v) el.setAttribute(name, v);
      else el.removeAttribute(name);
    } else if (name === 'checked') {
      el.setAttribute('checked', '');
    }
  }
  cleanClass(el);
}

function cleanInput(el) {
  const type = String(el.getAttribute('type') ?? '').trim().toLowerCase();
  if (type !== 'checkbox') {
    el.remove();
    return;
  }
  const checked = el.hasAttribute('checked');
  const classes = classTokens(el).filter((name) => name === 'cm-task-box');
  for (const attr of [...el.attributes]) el.removeAttribute(attr.name);
  el.setAttribute('type', 'checkbox');
  if (classes.length) el.setAttribute('class', classes.join(' '));
  if (checked) el.setAttribute('checked', '');
}

function sanitizeChildren(parent, doc) {
  for (const node of [...parent.childNodes]) {
    if (node.nodeType === 3) continue; // text is safe once re-serialized
    if (node.nodeType !== 1) {
      node.remove(); // comments, processing instructions, ...
      continue;
    }

    const tag = node.localName.toLowerCase();
    if (DROP_WITH_CONTENTS.has(tag)) {
      node.remove();
      continue;
    }

    if (tag === 'img') {
      node.replaceWith(rewriteImage(node, doc));
      continue;
    }

    if (tag === 'input') {
      cleanInput(node);
      continue;
    }

    sanitizeChildren(node, doc);

    if (!ALLOWED_TAGS.has(tag)) {
      node.replaceWith(...node.childNodes);
      continue;
    }

    cleanAttributes(node, tag);
  }
}

// Parse `html` and return the sanitized body innerHTML.
export function sanitizePreviewHtml(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  sanitizeChildren(doc.body, doc);
  return doc.body.innerHTML;
}
