// Editor ergonomics: line movement, duplication, block selection, list outdent.
import { keymap } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { moveLineUp, moveLineDown, copyLineUp, copyLineDown } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';

const blocks = /^(?:Document|Paragraph|ATXHeading[1-6]|SetextHeading[12]|BulletList|OrderedList|ListItem|Blockquote|FencedCode|CodeBlock|HorizontalRule|Table|HTMLBlock|CommentBlock)$/;

function blockParent(node) {
  for (let p = node.parent; p; p = p.parent) if (blocks.test(p.name)) return p;
  return null;
}

function blockFor(tree, from, to) {
  for (let n = tree.resolveInner(from, -1); n; n = n.parent) {
    if (blocks.test(n.name) && n.from <= from && n.to >= to) return n;
  }
  return null;
}

// Select the markdown block around the selection; repeat to widen to the parent block.
export function selectBlock({ state, dispatch }) {
  const sel = state.selection.main;
  let node = blockFor(syntaxTree(state), sel.from, sel.to);
  if (!node) return false;
  while (sel.from === node.from && sel.to === node.to) {
    let up = blockParent(node);
    while (up && up.from === node.from && up.to === node.to) up = blockParent(up);
    if (!up) return false;
    node = up;
  }
  dispatch(state.update({ selection: { anchor: node.from, head: node.to }, scrollIntoView: true }));
  return true;
}

const listLineRe = /^((?:[ \t]*>[ \t]?)*)([ \t]*)([-*+]|\d+[.)])([ \t]+)/;

// Shift-Tab on a list item: move it to the enclosing list level, keeping the
// blockquote prefix. Non-list lines fall through to the default indentLess.
export function outdentList({ state, dispatch }) {
  const changes = [];
  const seen = new Set();
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    for (let n = first; n <= last; n++) {
      if (seen.has(n)) continue;
      seen.add(n);
      const line = state.doc.line(n);
      const m = listLineRe.exec(line.text);
      if (!m || m[2] === '') continue;
      let target = '';
      for (let k = n - 1; k >= 1; k--) {
        const pm = listLineRe.exec(state.doc.line(k).text);
        if (pm && pm[1] === m[1] && pm[2].length < m[2].length) { target = pm[2]; break; }
      }
      const from = line.from + m[1].length;
      changes.push({ from, to: from + m[2].length, insert: target });
    }
  }
  if (!changes.length) return false;
  dispatch(state.update({ changes, userEvent: 'delete' }));
  return true;
}

export const editingKeymap = Prec.high(keymap.of([
  { key: 'Alt-ArrowUp', run: moveLineUp },
  { key: 'Alt-ArrowDown', run: moveLineDown },
  { key: 'Shift-Alt-ArrowUp', run: copyLineUp },
  { key: 'Shift-Alt-ArrowDown', run: copyLineDown },
  { key: 'Mod-i', run: selectBlock },
  { key: 'Shift-Tab', run: outdentList },
]));
