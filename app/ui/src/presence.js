// Presence comes from remote peers, so validate it at the boundary.
import { Awareness } from 'y-protocols/awareness';
import { AVATARS } from './tree.js';

export const DEFAULT_COLOR = '#7c9cff';
export const DEFAULT_NAME = 'Someone';
const DEFAULT_ICON = 'raccoon';
const NAME_MAX = 40;
const COLOR_RE = /^#[0-9a-f]{6}$/i;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function cleanName(value) {
  return String(value ?? '')
    // Keep whitespace controls (tab/newline) for the collapse below.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX) || DEFAULT_NAME;
}

export function sanitizeUser(user) {
  const u = user && typeof user === 'object' ? user : {};
  return {
    name: cleanName(u.name),
    color: typeof u.color === 'string' && COLOR_RE.test(u.color) ? u.color : DEFAULT_COLOR,
    icon: typeof u.icon === 'string' && hasOwn(AVATARS, u.icon) ? u.icon : DEFAULT_ICON,
  };
}

// Shallow copy a state, validating only its user object.
function cleanState(state) {
  if (!state || typeof state !== 'object') return state;
  const copy = { ...state };
  if (hasOwn(copy, 'user')) copy.user = sanitizeUser(copy.user);
  return copy;
}

export class SafeAwareness extends Awareness {
  getLocalState() {
    return cleanState(super.getLocalState());
  }

  getStates() {
    return new Map([...super.getStates()].map(([id, state]) => [id, cleanState(state)]));
  }
}

const isKept = (keep, id) => {
  if (keep == null) return false;
  if (typeof keep === 'object' || typeof keep === 'function') {
    if (typeof keep.has === 'function') return keep.has(id);
    if (typeof keep[Symbol.iterator] === 'function') {
      for (const kept of keep) if (kept === id) return true;
      return false;
    }
  }
  return keep === id;
};

// Doc ids whose last-seen time is older than the TTL, except the kept ids.
export function stalePresence(seen, { now = Date.now(), ttlMs = 300000, keep = null } = {}) {
  const stale = [];
  for (const [id, lastSeen] of seen) {
    if (!isKept(keep, id) && now - lastSeen > ttlMs) stale.push(id);
  }
  return stale;
}
