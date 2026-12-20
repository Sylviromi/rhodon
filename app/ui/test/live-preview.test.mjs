// Live preview: which markup hides on lines away from the cursor (plain node).
// Run with: npm test
import assert from 'node:assert/strict';
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdownSupport } from '../src/markdown-support.js';
import { liveRanges, activeLines } from '../src/live-preview.js';

const at = (doc, cursor = doc.length) => {
  const state = EditorState.create({ doc, selection: { anchor: cursor }, extensions: [markdownSupport] });
  ensureSyntaxTree(state, doc.length, 5000);
  return state;
};
// the text left visible on idle lines (line classes, link and code styling do not hide anything)
const shown = (state, active = activeLines(state)) => {
  let text = state.doc.toString(), cut = 0;
  for (const r of liveRanges(state, active)) {
    if (r.kind === 'line' || r.kind === 'link' || r.kind === 'mark') continue;
    const rep = r.kind === 'bullet' ? '•' : r.kind === 'rule' ? '<hr>' : r.kind === 'image' ? `<img ${r.src}>` : '';
    text = text.slice(0, r.from - cut) + rep + text.slice(r.to - cut);
    cut += r.to - r.from - rep.length;
  }
  return text;
};

const doc = '# Title\n\nSome **bold**, _it_, ~~gone~~ and `code`.\n\n> quoted\n\n- item\n- [ ] task\n\n---\n\n[site](https://x.org "t") and [[notes/plan|the plan]] and [[other]]\n\n![cat](pics/cat.png)\n\n```\n**not bold**\n```\nend';
const idle = at(doc);
assert.equal(shown(idle, new Set()), '# Title'.replace('# ', '') + '\n\nSome bold, it, gone and code.\n\nquoted\n\n• item\n[ ] task\n\n<hr>\n\nsite and the plan and other\n\n<img pics/cat.png>\n\n\n**not bold**\n\nend', 'code blocks keep their markup; their fence lines hide');
// the cursor's line shows its raw markdown, the others stay formatted
const onBold = at(doc, doc.indexOf('bold'));
const text = shown(onBold);
assert.ok(text.includes('Some **bold**, _it_, ~~gone~~ and `code`.'), 'active line is raw');
assert.ok(text.startsWith('Title\n'), 'other lines stay formatted');
// a selection across lines reveals all of them
const sel = EditorState.create({ doc: 'a\nb\nc', selection: { anchor: 0, head: 3 } });
assert.deepEqual([...activeLines(sel)], [1, 2]);
assert.equal(activeLines(sel, false).size, 0, 'unfocused editors show everything formatted');
// quotes get a line class for their styling
assert.ok(liveRanges(idle, new Set()).some((r) => r.kind === 'line' && r.cls === 'cm-lp-quote'));
console.log('live preview tests passed');
