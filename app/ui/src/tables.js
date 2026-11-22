// GFM tables: styling for header/delimiter rows and Tab navigation between cells.
import { ViewPlugin, Decoration, keymap } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { treeCovers } from './markdown-syntax.js';

function tableAt(tree, pos) {
  for (let n = tree.resolveInner(pos, 1); n; n = n.parent) if (n.name === 'Table') return n;
  return null;
}

function cellsIn(tree, table) {
  const cells = [];
  tree.iterate({
    from: table.from, to: table.to,
    enter: (ref) => { if (ref.name === 'TableCell') cells.push({ from: ref.from, to: ref.to }); },
  });
  return cells;
}

function columnCount(tree, table) {
  let cols = 0;
  const header = table.getChild('TableHeader');
  if (header) tree.iterate({ from: header.from, to: header.to, enter: (ref) => { if (ref.name === 'TableCell') cols++; } });
  return cols || 3;
}

// Tab moves to the next cell, adding a row after the last one.
export function nextCell({ state, dispatch }) {
  const sel = state.selection.main;
  const tree = syntaxTree(state);
  const table = tableAt(tree, sel.head);
  if (!table) return false;
  const next = cellsIn(tree, table).find((c) => c.from > sel.head);
  if (next) {
    dispatch(state.update({ selection: { anchor: next.from }, scrollIntoView: true }));
    return true;
  }
  const cols = columnCount(tree, table);
  const prefix = /^[ \t]*(?:>[ \t]?)*/.exec(state.doc.lineAt(table.to).text)[0];
  const row = '\n' + prefix + '|' + '  |'.repeat(cols);
  dispatch(state.update({
    changes: { from: table.to, insert: row },
    selection: { anchor: table.to + prefix.length + 2 },
    scrollIntoView: true,
    userEvent: 'input',
  }));
  return true;
}

export function prevCell({ state, dispatch }) {
  const sel = state.selection.main;
  const tree = syntaxTree(state);
  const table = tableAt(tree, sel.head);
  if (!table) return false;
  let prev = null;
  for (const cell of cellsIn(tree, table)) {
    if (cell.to < sel.head) prev = cell;
    else break;
  }
  if (!prev) return false;
  dispatch(state.update({ selection: { anchor: prev.from }, scrollIntoView: true }));
  return true;
}

const head = Decoration.mark({ class: 'cm-table-head' });
const delim = Decoration.mark({ class: 'cm-table-delim' });

export const tablePlugin = ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = this.build(v); }
  update(u) {
    const ready = treeCovers(u.state, u.view.viewport.to);
    if (u.docChanged || u.viewportChanged || (ready && !this.ready)) this.decorations = this.build(u.view);
  }
  build(v) {
    this.ready = treeCovers(v.state, v.viewport.to);
    if (!this.ready) return Decoration.none;
    const tree = syntaxTree(v.state);
    const r = [];
    for (const { from, to } of v.visibleRanges) {
      tree.iterate({
        from, to,
        enter: (ref) => {
          if (ref.name === 'TableHeader') r.push(head.range(ref.from, ref.to));
          else if (ref.name === 'TableDelimiter') r.push(delim.range(ref.from, ref.to));
        },
      });
    }
    return Decoration.set(r, true);
  }
}, { decorations: (p) => p.decorations });

export const tableKeymap = Prec.highest(keymap.of([
  { key: 'Tab', run: nextCell },
  { key: 'Shift-Tab', run: prevCell },
]));
