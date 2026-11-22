// Autocomplete for [[note]] / [[note#heading]] links.
import { inCodeAt } from './markdown-syntax.js';
import { headingsIn } from './headings.js';

const noteName = (path) => path.split('/').pop().replace(/\.md$/, '');

export function wikiCompletion({ getIndex, getPath }) {
  return (ctx) => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = line.text.slice(0, ctx.pos - line.from);
    const open = before.lastIndexOf('[[');
    if (open < 0) return null;
    if (before.slice(open + 2).includes(']]')) return null;
    if (inCodeAt(ctx.state, line.from + open)) return null;

    const query = before.slice(open + 2);
    if (query.includes('|')) return null; // typing an alias
    const hash = query.indexOf('#');
    const index = getIndex();

    if (hash >= 0) {
      const wanted = query.slice(0, hash).trim().toLowerCase();
      const typed = query.slice(hash + 1);
      const here = getPath();
      const current = here ? noteName(here).toLowerCase() : '';
      const live = wanted === '' || wanted === current || wanted === (here || '').replace(/\.md$/, '').toLowerCase();
      const found = index.find((n) => noteName(n.path).toLowerCase() === wanted || n.path.replace(/\.md$/, '').toLowerCase() === wanted);
      const liveHeadings = live ? headingsIn(ctx.state) : [];
      const headings = liveHeadings.length ? liveHeadings : found ? found.headings : [];
      return {
        from: line.from + open + 2 + hash + 1,
        options: headings
          .filter((h) => h.toLowerCase().includes(typed.toLowerCase()))
          .map((h) => ({ label: h, apply: h })),
      };
    }

    const counts = new Map();
    for (const n of index) counts.set(noteName(n.path), (counts.get(noteName(n.path)) || 0) + 1);
    const options = index
      .map((n) => {
        const label = noteName(n.path);
        return { label, detail: n.path, apply: counts.get(label) > 1 ? n.path.replace(/\.md$/, '') : label };
      })
      .filter((o) => o.label.toLowerCase().includes(query.toLowerCase()));
    return { from: line.from + open + 2, options };
  };
}
