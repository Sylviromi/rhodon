// GFM tables: styling for header/delimiter rows and Tab navigation between cells.
import { EditorView, Decoration, WidgetType, keymap } from '@codemirror/view';
import { Prec, StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';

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
const cellPrefix = /^[ \t]*(?:>[ \t]?[ \t]*)*/;

function alignments(rows) {
  return (rows[1] || []).map((cell) => {
    const t = cell.text.trim();
    const left = t.startsWith(':'), right = t.endsWith(':');
    return left && right ? 'center' : right ? 'right' : 'left';
  });
}

function parseTable(state, table) {
  const lines = [];
  for (let pos = table.from; ;) {
    const line = state.doc.lineAt(pos);
    lines.push(line);
    if (line.to >= table.to) break;
    pos = line.to + 1;
  }
  return lines.map((line) => {
    const prefix = cellPrefix.exec(line.text)[0];
    const content = line.text.slice(prefix.length);
    const cells = [];
    let start = 0;
    const push = (end) => {
      let a = start, b = end;
      while (a < b && content[a] === ' ') a++;
      while (b > a && content[b - 1] === ' ') b--;
      cells.push({ text: content.slice(a, b), offset: line.from + prefix.length + a });
      start = end + 1;
    };
    for (let i = 0; i < content.length; i++) {
      if (content[i] === '\\' && content[i + 1] === '|') { i++; continue; }
      if (content[i] === '|') push(i);
    }
    push(content.length);
    if (cells.length && cells[0].text === '') cells.shift();
    if (cells.length && cells[cells.length - 1].text === '') cells.pop();
    return cells;
  });
}

const inlineRe = /(`[^`]+`)|(\*\*|__)([\s\S]+?)\2|(\*|_)([\s\S]+?)\4|~~([\s\S]+?)~~|\[([^\]]*)\]\(([^)]*)\)/g;

function renderInline(text, parent) {
  const src = text.replace(/\\\|/g, '|').replace(/\\\\/g, '\\');
  let last = 0;
  for (const m of src.matchAll(inlineRe)) {
    if (m.index > last) parent.appendChild(document.createTextNode(src.slice(last, m.index)));
    if (m[1] !== undefined) {
      const el = document.createElement('code');
      el.textContent = m[1].slice(1, -1);
      parent.appendChild(el);
    } else if (m[2] !== undefined) {
      const el = document.createElement('strong');
      renderInline(m[3], el);
      parent.appendChild(el);
    } else if (m[4] !== undefined) {
      const el = document.createElement('em');
      renderInline(m[5], el);
      parent.appendChild(el);
    } else if (m[6] !== undefined) {
      const el = document.createElement('s');
      renderInline(m[6], el);
      parent.appendChild(el);
    } else if (m[7] !== undefined) {
      const el = document.createElement('span');
      el.className = 'cm-table-link';
      el.title = m[8];
      renderInline(m[7], el);
      parent.appendChild(el);
    }
    last = m.index + m[0].length;
  }
  if (last < src.length) parent.appendChild(document.createTextNode(src.slice(last)));
}

class TableWidget extends WidgetType {
  constructor(from, rows, aligns) {
    super();
    this.from = from;
    this.rows = rows;
    this.aligns = aligns;
    this.key = from + ':' + rows.map((r) => r.map((c) => c.text).join('|')).join('/') + ':' + aligns.join(',');
  }
  eq(other) { return other.key === this.key; }
  toDOM(view) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-table-widget';
    const table = document.createElement('table');
    table.className = 'cm-rendered-table';
    const row = (cells, tag) => {
      const tr = document.createElement('tr');
      for (let i = 0; i < cells.length; i++) {
        const cell = cells[i];
        const el = document.createElement(tag);
        renderInline(cell.text, el);
        if (this.aligns[i]) el.style.textAlign = this.aligns[i];
        el.addEventListener('mousedown', (e) => {
          e.preventDefault();
          view.dispatch({ selection: { anchor: cell.offset }, scrollIntoView: true });
          view.focus();
        });
        tr.appendChild(el);
      }
      return tr;
    };
    const thead = document.createElement('thead');
    thead.appendChild(row(this.rows[0] || [], 'th'));
    const tbody = document.createElement('tbody');
    for (const cells of this.rows.slice(2)) tbody.appendChild(row(cells, 'td'));
    table.appendChild(thead);
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }
}

function tableRanges(state) {
  const tree = syntaxTree(state);
  const tables = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== 'Table') return;
      const marks = [];
      tree.iterate({
        from: ref.from, to: ref.to,
        enter: (sub) => {
          if (sub.name === 'TableHeader' || sub.name === 'TableDelimiter') {
            marks.push({ name: sub.name, from: sub.from, to: sub.to });
          }
        },
      });
      const rows = parseTable(state, ref.node);
      tables.push({ from: ref.from, to: ref.to, rows, aligns: alignments(rows), marks });
    },
  });
  return tables;
}

function tableDecorations(tables, state) {
  const ranges = state.selection.ranges;
  const r = [];
  for (const t of tables) {
    const active = ranges.some((s) => s.from <= t.to && s.to >= t.from);
    if (active) {
      for (const m of t.marks) r.push((m.name === 'TableHeader' ? head : delim).range(m.from, m.to));
    } else if (t.rows.length >= 2) {
      r.push(Decoration.replace({ block: true, widget: new TableWidget(t.from, t.rows, t.aligns) }).range(t.from, t.to));
    }
  }
  return Decoration.set(r, true);
}

// A state field (not a view plugin) because CodeMirror only allows block
// decorations to be provided by state fields. The cursor's table shows its
// source; every other table is rendered.
export const tableField = StateField.define({
  create(state) {
    const tables = tableRanges(state);
    return { tables, decorations: tableDecorations(tables, state) };
  },
  update(value, tr) {
    if (!tr.docChanged && syntaxTree(tr.state) === syntaxTree(tr.startState)) {
      return { tables: value.tables, decorations: tableDecorations(value.tables, tr.state) };
    }
    const tables = tableRanges(tr.state);
    return { tables, decorations: tableDecorations(tables, tr.state) };
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
});

// Add an empty column at the right edge of the table.
export function addColumn({ state, dispatch }) {
  const table = tableAt(syntaxTree(state), state.selection.main.head);
  if (!table) return false;
  const lines = [];
  for (let pos = table.from; ;) {
    const line = state.doc.lineAt(pos);
    lines.push(line);
    if (line.to >= table.to) break;
    pos = line.to + 1;
  }
  if (!lines.length) return false;
  const changes = lines.map((line, i) => {
    const tail = line.text.endsWith('|');
    const insert = i === 1 ? (tail ? ' --- |' : ' | --- ') : (tail ? '  |' : ' |  ');
    return { from: line.to, insert };
  });
  dispatch(state.update({
    changes,
    selection: { anchor: lines[0].to + 1 },
    scrollIntoView: true,
    userEvent: 'input',
  }));
  return true;
}

export const tableKeymap = Prec.highest(keymap.of([
  { key: 'Tab', run: nextCell },
  { key: 'Shift-Tab', run: prevCell },
  { key: 'Alt-Shift-ArrowRight', run: addColumn },
]));
