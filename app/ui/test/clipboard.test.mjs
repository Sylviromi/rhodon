// Ephemeral clipboard clearing, with injected timers (plain node).
// Run with: node test/clipboard.test.mjs
import assert from 'node:assert/strict';
import { EPHEMERAL_CLIPBOARD_MS, copyEphemeral } from '../src/clipboard.js';

const fakeClipboard = (value = '') => ({
  value,
  writes: [],
  async writeText(text) {
    this.writes.push(text);
    this.value = text;
  },
  async readText() {
    return this.value;
  },
});

const captureTimers = () => {
  const timers = [];
  return {
    timers,
    setTimer(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
  };
};

// --- writes initially and clears only its own text ---
{
  const clipboard = fakeClipboard();
  const timer = captureTimers();
  await copyEphemeral('invite-code', { clipboard, setTimer: timer.setTimer });
  assert.deepEqual(clipboard.writes, ['invite-code']);
  assert.equal(timer.timers.length, 1);
  assert.equal(timer.timers[0].ms, EPHEMERAL_CLIPBOARD_MS);

  await timer.timers[0].fn();
  assert.deepEqual(clipboard.writes, ['invite-code', ''], 'unchanged clipboard is cleared');
  assert.equal(clipboard.value, '');
}

// --- someone else's clipboard content is left alone ---
{
  const clipboard = fakeClipboard();
  const timer = captureTimers();
  await copyEphemeral('invite-code', { clipboard, setTimer: timer.setTimer });
  clipboard.value = 'something else';
  await timer.timers[0].fn();
  assert.deepEqual(clipboard.writes, ['invite-code'], 'changed clipboard is not cleared');
  assert.equal(clipboard.value, 'something else');
}

// --- readText rejection is swallowed ---
{
  const writes = [];
  const clipboard = {
    async writeText(text) { writes.push(text); },
    async readText() { throw new Error('no user gesture'); },
  };
  const timer = captureTimers();
  await copyEphemeral('invite-code', { clipboard, setTimer: timer.setTimer });
  await timer.timers[0].fn();
  assert.deepEqual(writes, ['invite-code'], 'failed read does not clear');
}

// --- writeText rejection during clearing is swallowed ---
{
  const writes = [];
  const clipboard = {
    async writeText(text) {
      writes.push(text);
      if (text === '') throw new Error('denied');
    },
    async readText() { return 'invite-code'; },
  };
  const timer = captureTimers();
  await copyEphemeral('invite-code', { clipboard, setTimer: timer.setTimer });
  await timer.timers[0].fn();
  assert.deepEqual(writes, ['invite-code', ''], 'clear was attempted');
}

// --- custom delay and missing clipboard ---
{
  const clipboard = fakeClipboard();
  const timer = captureTimers();
  await copyEphemeral('x', { clipboard, delayMs: 5, setTimer: timer.setTimer });
  assert.equal(timer.timers[0].ms, 5);

  await assert.rejects(() => copyEphemeral('x', { clipboard: null }), /clipboard/i);
  await assert.rejects(() => copyEphemeral('x', { clipboard: {} }), /clipboard/i);
}

assert.equal(EPHEMERAL_CLIPBOARD_MS, 30000);
console.log('clipboard tests passed');
