// User settings that live in localStorage, plus the word counter.
const DEFAULTS = { words: true, spellcheck: true, scale: 'normal', theme: 'system', avatar: 'raccoon', autoUpdate: false };
export const SCALES = { small: 0.9, normal: 1, large: 1.15, huge: 1.3 };

export function loadSettings(storage = globalThis.localStorage) {
  let saved = {};
  try { saved = JSON.parse(storage.getItem('settings') || '{}'); } catch {}
  return { ...DEFAULTS, ...saved };
}

export function saveSettings(settings, storage = globalThis.localStorage) {
  storage.setItem('settings', JSON.stringify(settings));
}

export function countWords(text) {
  const cleaned = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links keep their label
    .replace(/^\s{0,3}(?:#{1,6}|[-*+>]|\d+[.)])\s+/gm, '') // block markers
    .replace(/\[[ xX]?\]/g, ' ') // task checkboxes
    .replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, '') // table delimiter rows
    .replace(/[`*_~|]/g, ' ');
  const words = cleaned.trim() ? cleaned.trim().split(/\s+/).length : 0;
  return { words, chars: text.length };
}

export const spellcheckAttrs = (on) => ({ spellcheck: on ? 'true' : 'false' });
