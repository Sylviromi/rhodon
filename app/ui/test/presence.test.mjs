// Awareness sanitizing and stale-presence pruning (plain node).
// Run with: node test/presence.test.mjs
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import {
  DEFAULT_COLOR,
  DEFAULT_NAME,
  sanitizeUser,
  SafeAwareness,
  stalePresence,
} from '../src/presence.js';

// --- names ---
{
  assert.deepEqual(
    sanitizeUser({ name: '\u0000  Ada\u001f  Lovelace\u007f\u009f ', color: '#a1b2c3', icon: 'fox' }),
    { name: 'Ada Lovelace', color: '#a1b2c3', icon: 'fox' },
  );
  assert.equal(sanitizeUser({ name: 'A\t B\nC' }).name, 'A B C', 'whitespace collapses');
  assert.equal(sanitizeUser({ name: ' \u0000 \u001f ' }).name, DEFAULT_NAME, 'blank name falls back');
  assert.equal(sanitizeUser({ name: 'x'.repeat(41) }).name, 'x'.repeat(40), 'name capped at 40');
  assert.equal(sanitizeUser({ name: 42 }).name, '42', 'name is stringified');
}

// --- colors and icons ---
{
  assert.equal(sanitizeUser({ color: 'red;background:url(https://x)' }).color, DEFAULT_COLOR);
  assert.equal(sanitizeUser({ color: 'javascript:alert(1)' }).color, DEFAULT_COLOR);
  assert.equal(sanitizeUser({ color: '#fff' }).color, DEFAULT_COLOR);
  assert.equal(sanitizeUser({ color: ' #a1b2c3' }).color, DEFAULT_COLOR);
  assert.equal(sanitizeUser({ color: 123 }).color, DEFAULT_COLOR);
  assert.equal(sanitizeUser({ color: '#a1b2c3' }).color, '#a1b2c3');
  assert.equal(sanitizeUser({ color: '#A1B2C3' }).color, '#A1B2C3', 'case-insensitive hex');

  assert.equal(sanitizeUser({ icon: 'fox' }).icon, 'fox');
  assert.equal(sanitizeUser({ icon: 'unicorn' }).icon, 'raccoon', 'unknown icon falls back');
  assert.equal(sanitizeUser({ icon: 'toString' }).icon, 'raccoon', 'prototype keys are not avatars');
  assert.equal(sanitizeUser({ icon: 7 }).icon, 'raccoon');
}

// --- non-object users ---
{
  const defaults = { name: DEFAULT_NAME, color: DEFAULT_COLOR, icon: 'raccoon' };
  for (const value of [null, undefined, 'Eve', 5, true, [], () => {}]) {
    assert.deepEqual(sanitizeUser(value), defaults);
  }
  assert.deepEqual(sanitizeUser({}), defaults);
}

// --- SafeAwareness copies and sanitizes without mutating stored state ---
{
  const awareness = new SafeAwareness(new Y.Doc());
  try {
    const rawName = '  local\u0000\nuser ';
    awareness.setLocalState({
      user: { name: rawName, color: 'javascript:alert(1)', icon: 'nope' },
      cursor: { anchor: 3, head: 5 },
    });

    const rawLocal = awareness.states.get(awareness.clientID);
    const local = awareness.getLocalState();
    assert.deepEqual(local.user, { name: 'local user', color: DEFAULT_COLOR, icon: 'raccoon' });
    assert.deepEqual(local.cursor, { anchor: 3, head: 5 }, 'other fields untouched');
    assert.notEqual(local, rawLocal, 'local state is a copy');
    assert.notEqual(local.user, rawLocal.user, 'user is a copy');
    assert.equal(rawLocal.user.color, 'javascript:alert(1)', 'stored local state not mutated');
    assert.equal(rawLocal.user.name, rawName, 'stored local name not mutated');

    const remote = {
      user: { name: 'Eve\u0007 ', color: '#a1b2c3', icon: 'fox' },
      cursor: { anchor: 1, head: 2 },
    };
    awareness.states.set(999, remote);
    const states = awareness.getStates();
    assert.notEqual(states, awareness.states, 'getStates returns a new map');

    const got = states.get(999);
    assert.deepEqual(got.user, { name: 'Eve', color: '#a1b2c3', icon: 'fox' });
    assert.deepEqual(got.cursor, { anchor: 1, head: 2 });
    assert.notEqual(got, remote, 'state is copied');
    assert.notEqual(got.user, remote.user, 'user is copied');
    assert.equal(got.cursor, remote.cursor, 'copy is shallow');
    assert.equal(remote.user.name, 'Eve\u0007 ', 'injected state not mutated');
    assert.equal(awareness.states.get(999), remote, 'stored map not replaced');

    awareness.states.set(1000, { cursor: { anchor: 7 } });
    const plain = awareness.getStates().get(1000);
    assert.deepEqual(plain, { cursor: { anchor: 7 } });
    assert.equal('user' in plain, false, 'states without a user pass through');

    awareness.setLocalState({ cursor: { anchor: 9 } });
    const localPlain = awareness.getLocalState();
    assert.deepEqual(localPlain, { cursor: { anchor: 9 } });
    assert.equal('user' in localPlain, false);
  } finally {
    awareness.destroy();
  }
}

// --- stale presence: strict ttl boundary and keep ---
{
  const now = 1_000_000;
  const seen = new Map([
    ['fresh', now - 1000],
    ['edge', now - 5000],
    ['old', now - 5001],
    ['ancient', now - 50000],
  ]);
  assert.deepEqual(stalePresence(seen, { now, ttlMs: 5000 }), ['old', 'ancient']);
  assert.deepEqual(stalePresence(seen, { now, ttlMs: 5000, keep: 'old' }), ['ancient']);
  assert.deepEqual(stalePresence(seen, { now, ttlMs: 5000, keep: new Set(['old', 'ancient']) }), []);
  assert.deepEqual(stalePresence(seen, { now, ttlMs: 5000, keep: ['old', 'ancient'] }), []);
  assert.deepEqual(stalePresence(new Map([['future', now + 1000]]), { now, ttlMs: 5000 }), []);

  assert.deepEqual(stalePresence(new Map([['justOld', now - 300001]]), { now }), ['justOld']);
  assert.deepEqual(stalePresence(new Map([['almost', now - 300000]]), { now }), [], 'default ttl is 5 minutes');
}

console.log('presence tests passed');
