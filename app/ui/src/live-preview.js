// Live preview: markdown shows formatted while editing. Syntax marks (#, **, `, >, [[ ]],
// link targets...) are hidden on every line except the ones the cursor or a selection
// touches, where the raw text comes back for editing. The document itself never changes.
import { ViewPlugin, Decoration, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { taskInfo } from './tasks.js';
import { wikiRe, parseWikiLink } from './wikilinks.js';
import { inCodeNode } from './markdown-syntax.js';

// Lines the selection touches, by number; none while the editor is not focused.
export function activeLines(state, focused = true) {
  const out = new Set();
  if (!focused) return out;
  for (const r of state.selection.ranges) {
    for (let n = state.doc.lineAt(r.from).number; n <= state.doc.lineAt(r.to).number; n++) out.add(n);
  }
  return out;
}

// What to do with each piece of markup between from and to, on lines not in `active`:
// { from, to, kind } with kind 'hide', 'bullet', 'rule', 'image' (with src, alt),
// 'line' (a class for the whole line, at from) or 'mark' (a class for the range).
export function liveRanges(state, active, from = 0, to = state.doc.length) {
  const out = [];
  const doc = state.doc;
  const idle = (pos) => !active.has(doc.lineAt(pos).number);
  const tree = syntaxTree(state);
  tree.iterate({
    from, to,
    enter(n) {
      const name = n.name;
      if (name === 'FencedCode' || name === 'CodeBlock') {
        // a code block gets the rendered view's background; its ``` lines hide unless being edited
        for (let p = n.from; p <= n.to;) { const l = doc.lineAt(p); out.push({ from: l.from, to: l.from, kind: 'line', cls: 'cm-lp-codeblock' }); p = l.to + 1; }
        if (name === 'FencedCode') for (const m of n.node.getChildren('CodeMark')) { const l = doc.lineAt(m.from); if (idle(m.from)) out.push({ from: l.from, to: l.to, kind: 'hide' }, { from: l.from, to: l.from, kind: 'line', cls: 'cm-lp-fence' }); }
        return false;
      }
      if (!idle(n.from)) return;
      if (name === 'HeaderMark' && n.node.parent?.name.startsWith('ATXHeading')) {
        // the opening hashes with the space after them, or closing hashes with the space before
        const opening = n.from === n.node.parent.from;
        if (opening) out.push({ from: n.from, to: doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to, kind: 'hide' });
        else out.push({ from: doc.sliceString(n.from - 1, n.from) === ' ' ? n.from - 1 : n.from, to: n.to, kind: 'hide' });
      } else if (name === 'InlineCode') {
        out.push({ from: n.from, to: n.to, kind: 'mark', cls: 'cm-lp-code' });
      } else if (name === 'EmphasisMark' || name === 'StrikethroughMark' || (name === 'CodeMark' && n.node.parent?.name === 'InlineCode')) {
        out.push({ from: n.from, to: n.to, kind: 'hide' });
      } else if (name === 'Image') {
        const url = n.node.getChild('URL');
        const alt = doc.sliceString(n.from + 2, (n.node.getChildren('LinkMark')[1] ?? n).from);
        if (url) out.push({ from: n.from, to: n.to, kind: 'image', src: doc.sliceString(url.from, url.to), alt });
        return false;
      } else if (name === 'Link') {
        const marks = n.node.getChildren('LinkMark');
        // [text](url "title"): keep the text, hide the brackets and everything after "]"
        // the parser also sees [x] inside [[x]]; wiki links are handled below
        if (marks.length >= 2 && doc.sliceString(marks[0].from, marks[0].to) === '[' && doc.sliceString(n.from - 1, n.from) !== '[') {
          out.push({ from: marks[0].from, to: marks[0].to, kind: 'hide' });
          out.push({ from: marks[1].from, to: n.to, kind: 'hide' });
          out.push({ from: marks[0].to, to: marks[1].from, kind: 'link' });
        }
        return false;
      } else if (name === 'QuoteMark') {
        const end = doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
        out.push({ from: n.from, to: end, kind: 'hide' });
        out.push({ from: doc.lineAt(n.from).from, to: doc.lineAt(n.from).from, kind: 'line', cls: 'cm-lp-quote' });
      } else if (name === 'ListMark' && /^[-*+]$/.test(doc.sliceString(n.from, n.to))) {
        // a task's checkbox stands in for its bullet
        const task = taskInfo(doc.lineAt(n.from));
        const end = doc.sliceString(n.to, n.to + 1) === ' ' ? n.to + 1 : n.to;
        out.push(task ? { from: n.from, to: end, kind: 'hide' } : { from: n.from, to: n.to, kind: 'bullet' });
      } else if (name === 'HorizontalRule') {
        out.push({ from: n.from, to: n.to, kind: 'rule' });
      }
    },
  });
  // [[note|alias]]: show the alias (or the note), hide the brackets
  for (const m of doc.sliceString(from, to).matchAll(wikiRe)) {
    const start = from + m.index, end = start + m[0].length;
    if (!idle(start) || inCodeNode(tree, start)) continue;
    const raw = m[1];
    const shown = parseWikiLink(raw).alias ? start + 2 + raw.lastIndexOf('|') + 1 : start + 2;
    out.push({ from: start, to: shown, kind: 'hide' });
    out.push({ from: end - 2, to: end, kind: 'hide' });
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

class Bullet extends WidgetType {
  eq() { return true; }
  toDOM() { return Object.assign(document.createElement('span'), { className: 'cm-lp-bullet', textContent: '•' }); }
}

class Rule extends WidgetType {
  eq() { return true; }
  toDOM() { return Object.assign(document.createElement('span'), { className: 'cm-lp-rule' }); }
}

class Picture extends WidgetType {
  constructor(src, alt, load) { super(); this.src = src; this.alt = alt; this.load = load; }
  eq(o) { return o.src === this.src && o.alt === this.alt; }
  toDOM() {
    const img = Object.assign(document.createElement('img'), { className: 'cm-lp-image', alt: this.alt });
    this.load(this.src).then((url) => { if (url) img.src = url; else img.replaceWith(Object.assign(document.createElement('span'), { className: 'cm-lp-missing', textContent: this.alt || this.src })); });
    return img;
  }
}

/** The editor extension. `loadImage(src)` resolves to a URL to show, or null. */
export function livePreview(loadImage) {
  const build = (view) => {
    const active = activeLines(view.state, view.hasFocus);
    const decos = [];
    for (const { from, to } of view.visibleRanges) {
      for (const r of liveRanges(view.state, active, from, to)) {
        if (r.kind === 'hide') decos.push(Decoration.replace({}).range(r.from, r.to));
        else if (r.kind === 'bullet') decos.push(Decoration.replace({ widget: new Bullet() }).range(r.from, r.to));
        else if (r.kind === 'rule') decos.push(Decoration.replace({ widget: new Rule() }).range(r.from, r.to));
        else if (r.kind === 'image') decos.push(Decoration.replace({ widget: new Picture(r.src, r.alt, loadImage) }).range(r.from, r.to));
        else if (r.kind === 'link' && r.to > r.from) decos.push(Decoration.mark({ class: 'cm-lp-link' }).range(r.from, r.to));
        else if (r.kind === 'line') decos.push(Decoration.line({ class: r.cls }).range(r.from));
        else if (r.kind === 'mark' && r.to > r.from) decos.push(Decoration.mark({ class: r.cls }).range(r.from, r.to));
      }
    }
    return Decoration.set(decos, true);
  };
  return ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = build(view); }
    update(u) {
      if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.decorations = build(u.view);
    }
  }, { decorations: (p) => p.decorations });
}
