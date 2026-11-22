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

export const editingKeymap = Prec.high(keymap.of([
  { key: 'Alt-ArrowUp', run: moveLineUp },
  { key: 'Alt-ArrowDown', run: moveLineDown },
  { key: 'Shift-Alt-ArrowUp', run: copyLineUp },
  { key: 'Shift-Alt-ArrowDown', run: copyLineDown },
  { key: 'Mod-i', run: selectBlock },
]));
