// :shortcodes: rendered as emoji, leaving the markdown source untouched.
import { ViewPlugin, Decoration, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { get, has } from 'node-emoji';
import { inCodeNode, inUrlNode, treeCovers } from './markdown-syntax.js';

export const emojiRe = /(^|[^\w:])(:([a-z0-9_+-]+):)/gi;

class EmojiWidget extends WidgetType {
  constructor(char, name) { super(); this.char = char; this.name = name; }
  eq(o) { return o.char === this.char && o.name === this.name; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-emoji';
    span.textContent = this.char;
    span.title = ':' + this.name + ':';
    return span;
  }
}

export const emojiPlugin = ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = this.build(v); }
  update(u) {
    const ready = treeCovers(u.state, u.view.viewport.to);
    if (u.docChanged || u.viewportChanged || (ready && !this.ready)) this.decorations = this.build(u.view);
  }
  build(v) {
    this.ready = treeCovers(v.state, v.viewport.to);
    const tree = this.ready ? syntaxTree(v.state) : null;
    const r = [];
    for (const { from, to } of v.visibleRanges) {
      const text = v.state.doc.sliceString(from, to);
      for (const m of text.matchAll(emojiRe)) {
        if (m[1] === '\\') continue;
        const name = m[3].toLowerCase();
        if (!has(name)) continue;
        const char = get(name);
        if (!char) continue;
        const start = from + m.index + m[1].length;
        if (tree && inCodeNode(tree, start)) continue;
        if (tree && inUrlNode(tree, start)) continue;
        r.push(Decoration.replace({ widget: new EmojiWidget(char, name) }).range(start, start + m[2].length));
      }
    }
    return Decoration.set(r, true);
  }
}, { decorations: (p) => p.decorations });
