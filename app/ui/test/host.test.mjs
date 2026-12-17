// The phone app's stand-in for window.__TAURI__ (plain node, no DOM).
// Run with: npm test
import assert from 'node:assert/strict';
globalThis.window = globalThis;
const { hostBridge } = await import('../src/host.js');

const sent = [];
const T = hostBridge({ invoke: (id, cmd, args) => sent.push({ id, cmd, args: JSON.parse(args) }) });

// each invoke waits for its own answer, in any order
const a = T.core.invoke('call', { cmd: 'list_files', args: {} });
const b = T.core.invoke('open_url', { url: 'https://x' });
assert.deepEqual(sent.map((s) => s.cmd), ['call', 'open_url']);
assert.deepEqual(sent[0].args, { cmd: 'list_files', args: {} });
window.__rhResolve(sent[1].id, false, 'no browser');
window.__rhResolve(sent[0].id, true, [{ id: 'x', path: 'a.md' }]);
assert.deepEqual(await a, [{ id: 'x', path: 'a.md' }]);
await assert.rejects(b, (e) => e === 'no browser');
// a stray or repeated answer is ignored
window.__rhResolve(sent[0].id, true, 'again');
window.__rhResolve(999, true, null);

// events reach every listener until it unlistens
const got = [];
const off = await T.event.listen('net', (e) => got.push(e.payload));
await T.event.listen('net', (e) => got.push('second ' + e.payload.state));
window.__rhEvent('net', { state: 'online' });
off();
window.__rhEvent('net', { state: 'offline' });
window.__rhEvent('aware', { doc: 'd' });
assert.deepEqual(got, [{ state: 'online' }, 'second online', 'second offline']);
console.log('host tests passed');
