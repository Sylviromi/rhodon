// GFM task lists: render "- [ ]"/"- [x]" as checkboxes, toggle them, and
// continue them on Enter. Text itself stays plain markdown so the file on
// disk (and the CRDT) is unchanged by the rendering.
import { ViewPlugin, Decoration, WidgetType, keymap } from '@codemirror/view';
import { Prec } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { inCodeAt, inCodeNode, treeCovers } from './markdown-syntax.js';

// Optional blockquote markers (e.g. "> ", ">> ") plus indentation before a list marker.
const quote = '(?:[ \\t]*>[ \\t]?)*[ \\t]*';
// A task item: optional blockquote prefix, list marker, then [ ], [] or [x].
const taskRe = new RegExp(`^(${quote})([-*+]|\\d+[.)])([ \\t]+)\\[([ xX]?)\\](?=[ \\t]|$)`);
const bulletRe = new RegExp(`^(${quote})(?:[-*+]|\\d+[.)])([ \\t]+)`);
const bareRe = new RegExp(`^(${quote})\\[([ xX]?)\\](?=[ \\t]|$)`);
const orderedItemRe = new RegExp(`^(${quote})(\\d+)([.)])([ \\t]+)`);
const quoteRe = /^[ \t]*(?:>[ \t]?[ \t]*)+/;

export function taskInfo(line) {
  const m = taskRe.exec(line.text);
  if (!m) return null;
  const start = line.from + m[1].length + m[2].length + m[3].length; // position of '['
  return {
    checked: m[4].toLowerCase() === 'x',
    prefix: m[1], // blockquote markers and indentation before the list marker
    marker: m[2],
    gap: m[3],
    boxFrom: start,
    boxTo: start + m[4].length + 2, // just past ']'
    flagFrom: start + 1,
    flagTo: start + 1 + m[4].length,
  };
}

class TaskWidget extends WidgetType {
  constructor(checked, flagFrom, flagTo, label) {
    super();
    this.checked = checked; this.flagFrom = flagFrom; this.flagTo = flagTo; this.label = label;
  }
  eq(o) {
    return o.checked === this.checked && o.flagFrom === this.flagFrom &&
      o.flagTo === this.flagTo && o.label === this.label;
  }
  toDOM(view) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.className = 'cm-task-box';
    box.checked = this.checked;
    box.setAttribute('aria-label', this.label || 'Task');
    box.title = this.checked ? 'Mark as not done' : 'Mark as done';
    box.onchange = () => {
      // Re-derive the marker from the current document: a concurrent remote
      // edit may have moved the line since this widget was rendered.
      const doc = view.state.doc;
      const t = taskInfo(doc.lineAt(Math.min(this.flagFrom, doc.length)));
      if (t) view.dispatch({
        changes: { from: t.flagFrom, to: t.flagTo, insert: t.checked ? ' ' : 'x' },
        userEvent: 'input',
      });
      else box.checked = this.checked; // line changed remotely; don't lie visually
      view.focus();
    };
    return box;
  }
}

export const taskPlugin = ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = this.build(v); }
  update(u) {
    const codeAware = treeCovers(u.state, u.view.viewport.to);
    if (u.docChanged || u.viewportChanged || (codeAware && !this.codeAware)) {
      this.codeAware = codeAware;
      this.decorations = this.build(u.view);
    }
  }
  build(v) {
    this.codeAware = treeCovers(v.state, v.viewport.to);
    const tree = this.codeAware ? syntaxTree(v.state) : null;
    const r = [];
    const { doc } = v.state;
    for (const { from, to } of v.visibleRanges) {
      let pos = from;
      for (;;) {
        const line = doc.lineAt(pos);
        const t = taskInfo(line);
        if (t && !(tree && inCodeNode(tree, t.boxFrom))) {
          if (t.checked) {
            r.push(Decoration.line({ class: 'cm-task-done' }).range(line.from));
            const bodyFrom = t.boxTo + 1;
            if (bodyFrom < line.to) r.push(Decoration.mark({ class: 'cm-task-done-text' }).range(bodyFrom, line.to));
          }
          const label = line.text.slice(t.boxTo - line.from).trim().slice(0, 120);
          const widget = new TaskWidget(t.checked, t.flagFrom, t.flagTo, label);
          r.push(Decoration.replace({ widget }).range(t.boxFrom, t.boxTo));
        }
        if (line.to >= to || line.to >= doc.length) break;
        pos = line.to + 1;
      }
    }
    return Decoration.set(r, true);
  }
}, { decorations: (p) => p.decorations });

// Ctrl/Cmd+Enter: toggle the current task, or turn the current line into one.
export function toggleTaskLine({ state, dispatch }) {
  const line = state.doc.lineAt(state.selection.main.head);
  if (inCodeAt(state, line.from)) return false;
  const t = taskInfo(line);
  if (t) {
    dispatch(state.update({
      changes: { from: t.flagFrom, to: t.flagTo, insert: t.checked ? ' ' : 'x' },
      scrollIntoView: true,
      userEvent: 'input',
    }));
    return true;
  }
  const b = bulletRe.exec(line.text);
  const bare = bareRe.exec(line.text);
  let changes;
  if (b) {
    const at = line.from + b[0].length;
    changes = { from: at, to: at, insert: '[ ] ' };
  } else if (bare) {
    // A bare "[ ] text" line: add the bullet instead of stacking a second checkbox.
    const at = line.from + bare[1].length;
    changes = { from: at, to: at, insert: '- ' };
  } else {
    const q = quoteRe.exec(line.text);
    const at = line.from + (q ? q[0].length : /^[ \t]*/.exec(line.text)[0].length);
    changes = { from: at, to: at, insert: '- [ ] ' };
  }
  // a cursor sitting where the marker goes would otherwise stay in front of it
  const head = state.selection.main.head;
  const selection = head === changes.from ? { anchor: head + changes.insert.length } : undefined;
  dispatch(state.update({ changes, selection, scrollIntoView: true, userEvent: 'input' }));
  return true;
}

// Enter at the end of a task continues the list; on an empty task it ends it.
export function continueTask({ state, dispatch }) {
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const line = state.doc.lineAt(sel.head);
  if (sel.head !== line.to) return false;
  if (inCodeAt(state, line.from)) return false;
  const t = taskInfo(line);
  if (!t) return false;
  if (!line.text.slice(t.boxTo - line.from).trim()) {
    // Inside a blockquote, keep the quote prefix and drop just the item.
    const keep = t.prefix.includes('>') ? line.from + t.prefix.length : line.from;
    dispatch(state.update({
      changes: { from: keep, to: line.to, insert: '' },
      selection: { anchor: keep },
      scrollIntoView: true,
      userEvent: 'delete',
    }));
    return true;
  }
  const ord = /^(\d+)([.)])$/.exec(t.marker);
  const number = ord ? Number(ord[1]) + 1 : 0;
  const marker = ord ? number + ord[2] : t.marker;
  const insert = '\n' + t.prefix + marker + t.gap + '[ ] ';
  const changes = [{ from: line.to, insert }];
  if (ord) changes.push(...renumberAfter(state.doc, line.to + 1, t.prefix, ord[2], number));
  dispatch(state.update({
    changes,
    selection: { anchor: line.to + insert.length },
    scrollIntoView: true,
    userEvent: 'input',
  }));
  return true;
}


// A new ordered item shifts the consecutive siblings after it, the way
// insertNewlineContinueMarkup renumbers a plain ordered list.
function renumberAfter(doc, from, prefix, delim, expected) {
  const changes = [];
  for (let pos = from; pos < doc.length;) {
    const line = doc.lineAt(pos);
    const text = line.text;
    if (!text.trim()) { pos = line.to + 1; continue; }
    const m = orderedItemRe.exec(text);
    if (m && m[1] === prefix && m[3] === delim) {
      if (+m[2] !== expected) break;
      const at = line.from + m[1].length;
      changes.push({ from: at, to: at + m[2].length, insert: String(expected + 1) });
      expected++;
      pos = line.to + 1;
      continue;
    }
    // Indented continuation of the current item: keep looking for siblings.
    if (text.startsWith(prefix) && /^[ \t]/.test(text.slice(prefix.length))) { pos = line.to + 1; continue; }
    break;
  }
  return changes;
}

// Must outrank the markdown language's own (Prec.high) Enter binding so an
// empty task can end the list; non-task lines fall through to it.
export const taskKeymap = Prec.highest(keymap.of([
  { key: 'Mod-Enter', run: toggleTaskLine },
  { key: 'Enter', run: continueTask },
]));
