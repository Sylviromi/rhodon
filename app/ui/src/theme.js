// Turns a Ghostty theme entry (see scripts/gen-themes.mjs) into the app's CSS variables.
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const hex = (c) => '#' + c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
export const mix = (a, b, t) => { const x = rgb(a), y = rgb(b); return hex(x.map((v, i) => v + (y[i] - v) * t)); };
const alpha = (h, a) => h + Math.round(a * 255).toString(16).padStart(2, '0');
const lum = (h) => { const [r, g, b] = rgb(h).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

export function themeVars([bg, fg, sel, cursor, red, green, yellow, blue, , , brightBlue]) {
  const dark = lum(bg) < 0.4;
  const accent = [blue, brightBlue, fg].find((c) => contrast(c, bg) >= 3) || fg;
  const readable = (c) => (contrast(c, bg) >= 3 ? c : mix(c, fg, 0.5));
  const panel = mix(bg, fg, 0.05);
  let muted = mix(bg, fg, 0.55);
  for (let t = 0.6; contrast(muted, panel) < 4.5 && t < 1.05; t += 0.05) muted = mix(bg, fg, Math.min(1, t));
  const vars = {
    '--bg': bg, '--fg': fg, '--panel': panel, '--crust': dark ? mix(bg, '#000000', 0.3) : mix(bg, fg, 0.09), '--line': mix(bg, fg, 0.14), '--muted': muted,
    '--accent': accent, '--err': readable(red), '--ok': readable(green),
    '--on-accent': lum(accent) > 0.4 ? '#101218' : '#ffffff',
    '--hover': alpha(fg, 0.06), '--glow': alpha(fg, dark ? 0.24 : 0.16), '--accent-bg': alpha(accent, 0.18),
    '--sel': contrast(sel, bg) < 1.3 ? mix(bg, accent, 0.35) : sel, '--caret': cursor,
    '--tag-fg': readable(green), '--tag-bg': mix(bg, green, 0.16), '--tag-hover': mix(bg, green, 0.26),
    '--stripe': mix(bg, fg, 0.03), '--code-bg': mix(bg, fg, 0.09), '--box': mix(bg, fg, 0.5), '--pick': mix(bg, accent, 0.25),
    '--shadow': '#00000066', '--scrim': dark ? '#000000aa' : '#00000066', '--head': fg, '--code-fg': readable(yellow),
  };
  return { vars, dark, onDark: lum(accent) <= 0.4 };
}

// Orders themes so neighbours look alike: greedy nearest-neighbour walk over background and palette colours.
export function orderBySimilarity(names, themes) {
  const feat = (n) => { const t = themes[n]; return [...rgb(t[0]), ...rgb(t[1]).map((v) => v * 0.4), ...[4, 5, 6, 7, 8, 9].flatMap((i) => rgb(t[i]).map((v) => v * 0.25))]; };
  const f = new Map(names.map((n) => [n, feat(n)]));
  const d = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return s; };
  const left = new Set(names), out = [];
  let cur = names.reduce((m, n) => (lum(themes[n][0]) < lum(themes[m][0]) ? n : m));
  while (left.size) {
    left.delete(cur); out.push(cur);
    let best = null, bd = Infinity;
    for (const n of left) { const x = d(f.get(cur), f.get(n)); if (x < bd) { bd = x; best = n; } }
    cur = best;
    if (!left.size) break;
  }
  return out;
}

// Perceived lightness class of a theme's background: dark, mid or light.
export const tierOf = (bg) => { const y = lum(bg), l = 116 * Math.cbrt(y) - 16; return l < 25 ? 'dark' : l < 75 ? 'mid' : 'light'; };
