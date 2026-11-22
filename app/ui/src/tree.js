export const ICON = {
  chev: '<svg class="chev" viewBox="0 0 16 16"><path d="M5.5 3.8v8.4a.6.6 0 0 0 .93.5l6-4.2a.6.6 0 0 0 0-1l-6-4.2a.6.6 0 0 0-.93.5z" fill="currentColor"/></svg>',
  folder: '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M10 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z"/></svg>',
  folderOpen: '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M20 6h-8l-2-2H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2zm0 12H4V8h16v10z"/></svg>',
  note: '<svg class="ico" viewBox="0 0 24 24"><path fill="currentColor" d="M22.269 19.385H1.731a1.73 1.73 0 0 1-1.73-1.73V6.345a1.73 1.73 0 0 1 1.73-1.73h20.538a1.73 1.73 0 0 1 1.73 1.73v11.31a1.73 1.73 0 0 1-1.73 1.73zm-16.5-3.462v-4.5l2.308 2.885 2.307-2.885v4.5h2.309V8.077h-2.309l-2.307 2.885-2.308-2.885H3.46v7.846zM21.231 12h-2.309V8.077h-2.307V12h-2.308l3.461 4.039z"/></svg>',
};

export const hueOf = (name) => { let h = 2166136261; for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 16777619); h ^= h >>> 15; h = Math.imul(h, 2246822507); h ^= h >>> 13; h = Math.imul(h, 3266489909); h ^= h >>> 16; return (h >>> 0) % 360; };

// Visible rows in display order. passes[j]: the trunk in column j keeps going below this row; more: this row has later siblings.
export function flatten(root, open) {
  const out = [];
  const walk = (node, prefix, hues, passes, depth) => {
    const dirs = Object.keys(node.dirs).sort();
    const files = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
    const total = dirs.length + files.length;
    let i = 0;
    for (const d of dirs) {
      const key = prefix + d + '/', path = key.slice(0, -1), isOpen = open.has(key), hue = hueOf(path), more = ++i < total;
      out.push({ kind: 'dir', name: d, path, key, open: isOpen, hue, hues, passes, more, depth });
      if (isOpen) walk(node.dirs[d], key, [...hues, hue], depth ? [...passes, more] : [], depth + 1);
    }
    for (const file of files) out.push({ kind: 'file', file, dir: prefix.slice(0, -1), hues, passes, more: ++i < total, depth });
  };
  walk(root, '', [], [], 0);
  return out;
}

export function connectors(r) {
  if (!r.depth) return '';
  const cell = (cls, j) => `<i class="${cls}" style="--h:${r.hues[j]}"></i>`;
  return `<span class="indent">${r.passes.map((p, j) => cell(p ? 'pass' : '', j)).join('')}${cell(r.more ? 'tee' : 'elbow', r.depth - 1)}</span>`;
}
