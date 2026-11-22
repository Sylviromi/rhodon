// Wiki links: style [[note]] spans and follow them on Ctrl/Cmd+click.
// Matches inside code or comments, and escaped \[[brackets]], stay literal.
import { EditorView, ViewPlugin, Decoration } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { inCodeAt, inCodeNode, treeCovers } from './markdown-syntax.js';

export const wikiRe = /\[\[([^\]\n]+)\]\]/g;

// "note#section|alias" -> { note, section, alias }. A link can have a section
// without a note ([[#heading]]) to mean the current note.
export function parseWikiLink(raw) {
  const [head, ...alias] = raw.split('|');
  const [note, ...section] = head.split('#');
  return { note: note.trim(), section: section.join('#').trim(), alias: alias.join('|').trim() };
}

const hasTarget = (raw) => {
  const { note, section } = parseWikiLink(raw);
  return note !== '' || section !== '';
};

function escapedAt(state, pos) {
  const before = state.doc.sliceString(Math.max(0, pos - 32), pos);
  let n = 0;
  for (let i = before.length - 1; i >= 0 && before[i] === '\\'; i--) n++;
  return n % 2 === 1;
}

// The wiki link under a document position, or null if there is none.
export function wikiLinkAt(state, pos) {
  const line = state.doc.lineAt(pos);
  for (const m of line.text.matchAll(wikiRe)) {
    const from = line.from + m.index, to = from + m[0].length;
    if (pos < from || pos > to) continue;
    if (!hasTarget(m[1])) return null;
    if (escapedAt(state, from) || inCodeAt(state, from)) return null;
    return { from, to, name: m[1] };
  }
  return null;
}

export function wikiLinkExtensions(follow) {
  const deco = Decoration.mark({ class: 'cm-wikilink' });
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
        for (const m of text.matchAll(wikiRe)) {
          const start = from + m.index;
          if (!hasTarget(m[1])) continue;
          if (escapedAt(v.state, start)) continue;
          if (tree && inCodeNode(tree, start)) continue;
          r.push(deco.range(start, start + m[0].length));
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
      const link = wikiLinkAt(view.state, pos);
      if (!link) return false;
      follow(link.name);
      return true;
    },
  });
  return [plugin, click];
}
