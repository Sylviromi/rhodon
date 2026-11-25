// IPC failure reporting (plain node, no DOM).
// Run with: npm test
import assert from 'node:assert/strict';
import { createInvoker, createReporter, ipcFailureMessage } from '../src/ipc.js';

assert.equal(ipcFailureMessage('doc_update', 'no vault open'), 'doc update failed: no vault open');
assert.equal(ipcFailureMessage('list_files', new Error('boom')), 'list files failed: boom');
assert.equal(ipcFailureMessage('search', ''), 'search failed: unknown error');

// reports once per command per window, counting repeats without reshowing them
{
  let t = 1000;
  const events = [];
  const r = createReporter((e) => events.push(e), { now: () => t });
  r.report('doc_update', 'offline');
  t += 10;
  r.report('doc_update', 'offline');
  t += 10;
  r.report('doc_update', 'offline');
  assert.equal(events.length, 1, 'throttled while inside the window');
  assert.equal(events[0].message, 'doc update failed: offline');
  assert.equal(r.failures, 3, 'failures still counted');

  t += 20000;
  r.report('doc_update', 'offline');
  assert.equal(events.length, 2, 'reports again once the window has passed');
  assert.equal(events[1].suppressed, 2, 'repeats are reported as a count');

  r.report('list_files', 'nope');
  assert.equal(events.length, 3, 'other commands report immediately');
  assert.equal(events[2].suppressed, 0);
}

// a throwing sink must not lose the failure or break the caller
{
  const r = createReporter(() => { throw new Error('sink'); });
  assert.doesNotThrow(() => r.report('open_doc', 'bad'));
}

// invoker reports, rethrows, and resets its counter on success
{
  const calls = [];
  const r = createReporter((e) => calls.push(e));
  let fail = true;
  const inv = createInvoker(async (cmd, args) => {
    if (fail) throw new Error(cmd + ':' + JSON.stringify(args));
    return 'ok';
  }, r);

  await assert.rejects(() => inv('doc_update', { id: 'a' }), /doc_update/);
  assert.equal(calls.length, 1);
  assert.equal(r.failures, 1);

  fail = false;
  assert.equal(await inv('doc_update', { id: 'a' }), 'ok');
  assert.equal(r.failures, 0, 'a success resets the failure count');
}

// a synchronous throw from invoke is turned into a reported rejection
{
  const calls = [];
  const r = createReporter((e) => calls.push(e));
  const inv = createInvoker(() => { throw new Error('no tauri'); }, r);
  await assert.rejects(() => inv('app_state'), /no tauri/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message, 'app state failed: no tauri');
}

console.log('ipc tests passed');
