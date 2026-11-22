// Shared checks for "is this position inside code or a comment?", used by the
// markdown decorations and commands. The parser only covers the viewport, so
// callers render optimistically until `treeCovers` is true.
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';

const skipNodes = new Set(['FencedCode', 'CodeBlock', 'CodeText', 'InlineCode', 'CommentBlock', 'Comment']);

export function treeCovers(state, pos) {
  return syntaxTreeAvailable(state, pos + 1);
}

export function inCodeNode(tree, pos) {
  for (let n = tree.resolveInner(pos, 1); n; n = n.parent) if (skipNodes.has(n.name)) return true;
  return false;
}

export function inUrlNode(tree, pos) {
  for (let n = tree.resolveInner(pos, 1); n; n = n.parent) if (n.name === 'URL') return true;
  return false;
}

export function inCodeAt(state, pos) {
  return treeCovers(state, pos) && inCodeNode(syntaxTree(state), pos);
}
