// Editor ergonomics: line movement, duplication, block selection, list outdent.
import { keymap } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { moveLineUp, moveLineDown } from '@codemirror/commands';

export const editingKeymap = Prec.high(keymap.of([
  { key: 'Alt-ArrowUp', run: moveLineUp },
  { key: 'Alt-ArrowDown', run: moveLineDown },
]));
