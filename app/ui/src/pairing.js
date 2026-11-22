// Markdown-aware input: pair backticks via closeBrackets and double emphasis
// markers (**, __, ~~) when the second character is typed.
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { inCodeAt } from './markdown-syntax.js';

export const markdownBrackets = EditorState.languageData.of(() => [
  { closeBrackets: { brackets: ['(', '[', '{', "'", '"', '`'] } },
]);

export function pairMarkdown(view, from, to, insert) {
  if (from !== to) return false;
  if (insert !== '*' && insert !== '_' && insert !== '~') return false;
  if (from < 1) return false;
  const state = view.state;
  if (state.sliceDoc(from - 1, from) !== insert) return false;
  if (from > 1 && state.sliceDoc(from - 2, from - 1) === insert) return false;
  if (inCodeAt(state, from)) return false;
  // "**" -> "****" with the caret between the opening and closing pairs.
  view.dispatch({
    changes: { from, insert: insert.repeat(3) },
    selection: { anchor: from + 1 },
    userEvent: 'input.type',
  });
  return true;
}

export const markdownPairing = EditorView.inputHandler.of((view, from, to, insert) => pairMarkdown(view, from, to, insert));
