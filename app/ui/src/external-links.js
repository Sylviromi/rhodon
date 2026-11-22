// External links in markdown: Ctrl/Cmd+click opens http(s)/mailto in the OS.
import { EditorView, ViewPlugin, Decoration } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { treeCovers } from './markdown-syntax.js';

const schemes = ['http://', 'https://', 'mailto:'];

function urlOf(state, node) {
  if (node.name === 'URL') return state.sliceDoc(node.from, node.to);
  const url = node.getChild('URL');
  return url ? state.sliceDoc(url.from, url.to) : null;
}

const isExternal = (url) => {
  if (!url) return false;
  const u = url.toLowerCase();
  return schemes.some((scheme) => u.startsWith(scheme)) || u.startsWith('www.');
};

const normalize = (url) => (/^www\./i.test(url) ? 'https://' + url : url);

// The external link under a document position, or null for relative/other links.
export function externalLinkAt(state, pos) {
  for (let n = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (n.name !== 'Link' && n.name !== 'URL' && n.name !== 'Autolink') continue;
    const url = urlOf(state, n);
    if (isExternal(url)) return { from: n.from, to: n.to, url: normalize(url) };
  }
  return null;
}

export function externalLinkExtensions(open) {
  const mark = Decoration.mark({ class: 'cm-extlink', attributes: { title: 'Ctrl/Cmd+click to open' } });
  const plugin = ViewPlugin.fromClass(class {
    constructor(v) { this.decorations = this.build(v); }
    update(u) {
      const ready = treeCovers(u.state, u.view.viewport.to);
      if (u.docChanged || u.viewportChanged || (ready && !this.ready)) this.decorations = this.build(u.view);
    }
    build(v) {
      this.ready = treeCovers(v.state, v.viewport.to);
      if (!this.ready) return Decoration.none;
      const r = [];
      for (const { from, to } of v.visibleRanges) {
        syntaxTree(v.state).iterate({
          from, to,
          enter: (ref) => {
            if (ref.name !== 'Link' && ref.name !== 'Autolink' && ref.name !== 'URL') return;
            const parent = ref.node.parent;
            if (ref.name === 'URL' && parent && (parent.name === 'Link' || parent.name === 'Autolink')) return;
            if (!isExternal(urlOf(v.state, ref.node))) return;
            r.push(mark.range(ref.from, ref.to));
          },
        });
      }
      return Decoration.set(r, true);
    }
  }, { decorations: (p) => p.decorations });
  const click = EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!(e.ctrlKey || e.metaKey)) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos == null) return false;
      const link = externalLinkAt(view.state, pos);
      if (!link) return false;
      open(link.url);
      return true;
    },
  });
  return [plugin, click];
}
