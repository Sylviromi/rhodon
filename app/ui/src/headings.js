// Find a heading by its text or slug, for [[note#heading]] links.
export function headingSlug(text) {
  return text
    .toLowerCase()
    .replace(/[`*_~[\]()!]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

export function headingsIn(state) {
  const out = [];
  let fence = null;
  for (let n = 1; n <= state.doc.lines; n++) {
    const text = state.doc.line(n).text;
    const fenceMark = /^ {0,3}(`{3,}|~{3,})/.exec(text);
    if (fenceMark) {
      const ch = fenceMark[1][0];
      if (fence === null) fence = ch;
      else if (fence === ch) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(text);
    if (m && m[1].trim() !== '') out.push(m[1].trim());
  }
  return out;
}

export function headingPosition(state, section) {
  const want = section.trim();
  if (!want) return null;
  const lower = want.toLowerCase();
  const slug = headingSlug(want);
  const matches = (text) => {
    const t = text.trim();
    return t.toLowerCase() === lower || (slug !== '' && headingSlug(t) === slug);
  };

  let fence = null; // fence character while inside a fenced code block
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    const fenceMark = /^ {0,3}(`{3,}|~{3,})/.exec(line.text);
    if (fenceMark) {
      const ch = fenceMark[1][0];
      if (fence === null) fence = ch;
      else if (fence === ch) fence = null;
      continue;
    }
    if (fence !== null) continue;

    const atx = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line.text);
    if (atx && matches(atx[1])) return line.from;

    if (n < state.doc.lines) {
      const next = state.doc.line(n + 1);
      if (/^ {0,3}(=+|-+)[ \t]*$/.test(next.text) && line.text.trim() !== '' && matches(line.text)) {
        return line.from;
      }
    }
  }
  return null;
}
