// Formatting commands for the phone toolbar, shaped like CodeMirror commands ({ state, dispatch }).
import { EditorSelection } from '@codemirror/state';

// Wrap every selection in open/close, or unwrap it when the markers are already around it.
export const wrap = (open, close = open) => ({ state, dispatch }) => {
  dispatch(state.update(state.changeByRange((r) => {
    if (state.sliceDoc(r.from - open.length, r.from) === open && state.sliceDoc(r.to, r.to + close.length) === close) {
      return { changes: [{ from: r.from - open.length, to: r.from }, { from: r.to, to: r.to + close.length }], range: EditorSelection.range(r.from - open.length, r.to - open.length) };
    }
    return { changes: [{ from: r.from, insert: open }, { from: r.to, insert: close }], range: EditorSelection.range(r.from + open.length, r.to + open.length) };
  }), { scrollIntoView: true, userEvent: 'input' }));
  return true;
};

// Replace part of the cursor's line; fn gets the line text and returns [from, to, insert] within it.
const lineEdit = (fn) => ({ state, dispatch }) => {
  const line = state.doc.lineAt(state.selection.main.head);
  const [from, to, insert] = fn(line.text);
  dispatch(state.update({ changes: { from: line.from + from, to: line.from + to, insert }, scrollIntoView: true, userEvent: 'input' }));
  return true;
};

// plain -> # -> ## -> ### -> plain
export const cycleHeading = lineEdit((t) => {
  const h = /^(#{1,6}) /.exec(t);
  if (!h) return [0, 0, '# '];
  return h[1].length >= 3 ? [0, h[0].length, ''] : [0, h[0].length, h[1] + '# '];
});

// Add "- ", or remove the bullet (and a task box with it).
export const toggleBullet = lineEdit((t) => {
  const indent = /^\s*/.exec(t)[0].length;
  const m = /^\s*[-*+] (\[[ xX]\] )?/.exec(t);
  return m ? [indent, m[0].length, ''] : [indent, indent, '- '];
});

// Add or remove a line prefix such as "> " (kept after the indent).
const togglePrefix = (re, add) => lineEdit((t) => {
  const indent = /^\s*/.exec(t)[0].length;
  const m = re.exec(t.slice(indent));
  return m ? [indent, indent + m[0].length, ''] : [indent, indent, add];
});
export const toggleQuote = togglePrefix(/^> ?/, '> ');
export const toggleNumbered = togglePrefix(/^\d+[.)] /, '1. ');
