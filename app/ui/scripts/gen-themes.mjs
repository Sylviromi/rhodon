// Reads Ghostty's theme folder and writes src/themes.json: name -> [bg, fg, selection, cursor, p1..p6, p12].
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const dir = process.argv[2] || '/usr/share/ghostty/themes';
const out = {};
for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
  const c = {}, pal = {};
  for (const line of readFileSync(`${dir}/${name}`, 'utf8').split('\n')) {
    const m = line.match(/^\s*([\w-]+)\s*=\s*(.+?)\s*$/);
    if (!m) continue;
    if (m[1] === 'palette') { const [i, v] = m[2].split('='); pal[+i] = v; } else c[m[1]] = m[2];
  }
  const hex = /^#[0-9a-f]{6}$/i;
  if (!hex.test(c.background) || !hex.test(c.foreground)) continue;
  const get = (v, d) => (hex.test(v) ? v.toLowerCase() : d.toLowerCase());
  out[name] = [c.background, c.foreground, get(c['selection-background'], c.foreground), get(c['cursor-color'], c.foreground), ...[1, 2, 3, 4, 5, 6, 12].map((i) => get(pal[i], c.foreground))].map((v) => v.toLowerCase());
}
writeFileSync(new URL('../src/themes.json', import.meta.url), JSON.stringify(out));
console.log(Object.keys(out).length, 'themes');
