// #tags: styled inline and Ctrl/Cmd+clickable to search for them.
import { EditorView, ViewPlugin, Decoration } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { inCodeAt, inCodeNode, treeCovers } from './markdown-syntax.js';

// A # starts a tag at the start of a line or after whitespace/brackets/quotes.
export const tagRe = /(^|[\s([{"'])#([\p{L}\p{N}_/-]+)/gu;

const hasLetter = (name) => /[\p{L}_/-]/u.test(name);

function inUrl(tree, pos) {
  for (let n = tree.resolveInner(pos, 1); n; n = n.parent) if (n.name === 'URL') return true;
  return false;
}

function inWikiLink(text, index) {
  for (const m of text.matchAll(/\[\[[^\]\n]+\]\]/g)) {
    if (index >= m.index && index < m.index + m[0].length) return true;
  }
  return false;
}

// The tag under a document position, or null.
export function tagAt(state, pos) {
  const line = state.doc.lineAt(pos);
  for (const m of line.text.matchAll(tagRe)) {
    const name = m[2];
    if (!hasLetter(name)) continue;
    const start = line.from + m.index + m[1].length;
    const end = start + name.length + 1;
    if (pos < start || pos >= end) continue;
    if (inWikiLink(line.text, start - line.from)) return null;
    if (inCodeAt(state, start)) return null;
    if (treeCovers(state, start) && inUrl(syntaxTree(state), start)) return null;
    return { from: start, to: end, name };
  }
  return null;
}

export function tagExtensions(onSearch) {
  const plugin = ViewPlugin.fromClass(class {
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
        for (const m of text.matchAll(tagRe)) {
          const name = m[2];
          if (!hasLetter(name)) continue;
          const start = from + m.index + m[1].length;
          const line = v.state.doc.lineAt(start);
          if (inWikiLink(line.text, start - line.from)) continue;
          if (tree && inCodeNode(tree, start)) continue;
          if (tree && inUrl(tree, start)) continue;
          const mark = Decoration.mark({ class: 'cm-tag', attributes: { title: 'Ctrl/Cmd+click to search' } });
          r.push(mark.range(start, start + name.length + 1));
        }
      }
      return Decoration.set(r, true);
    }
  }, { decorations: (p) => p.decorations });
  const click = EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!(e.ctrlKey || e.metaKey)) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos == null) return false;
      const tag = tagAt(view.state, pos);
      if (!tag) return false;
      onSearch(tag.name);
      return true;
    },
  });
  return [plugin, click];
}
