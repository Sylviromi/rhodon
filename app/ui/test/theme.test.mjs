import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { themeVars, mix, contrast } from '../src/theme.js';

const themes = JSON.parse(readFileSync(new URL('../src/themes.json', import.meta.url)));
assert.ok(Object.keys(themes).length >= 50);
assert.equal(mix('#000000', '#ffffff', 0.5), '#808080');
for (const [name, t] of Object.entries(themes)) {
  const { vars, dark } = themeVars(t);
  assert.ok(Object.values(vars).every((v) => /^#[0-9a-f]{6,8}$/.test(v)), name);
  assert.ok(contrast(vars['--fg'], vars['--bg']) > 1.5, name + ' text contrast');
  assert.equal(dark, themeVars(t).dark);
}
assert.equal(themeVars(themes['Catppuccin Mocha']).dark, true);
assert.equal(themeVars(themes['Catppuccin Latte']).dark, false);
console.log('theme tests passed');
import { orderBySimilarity } from '../src/theme.js';
const order = orderBySimilarity(Object.keys(themes), themes);
assert.equal(order.length, Object.keys(themes).length);
assert.equal(new Set(order).size, order.length);
for (const [name, t] of Object.entries(themes)) {
  const { vars } = themeVars(t);
  assert.ok(contrast(vars['--muted'], vars['--panel']) >= Math.min(4.5, contrast(vars['--fg'], vars['--panel'])) - 0.01, name + ' muted contrast');
}
