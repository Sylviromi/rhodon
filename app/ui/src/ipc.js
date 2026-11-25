// Reporting for failed IPC calls to the backend.
//
// Every rejection is shown once per command per window; repeats of the same
// command only bump a counter, so a broken sync loop cannot flood the UI.
// Callers still receive the rejection and keep their own fallbacks.

const DEFAULT_WINDOW_MS = 15000;

export function ipcFailureMessage(cmd, error) {
  const detail = (error instanceof Error ? error.message : String(error ?? '')).trim();
  return `${cmd.replace(/_/g, ' ')} failed: ${detail || 'unknown error'}`;
}

export function createReporter(sink, { windowMs = DEFAULT_WINDOW_MS, now = Date.now, log } = {}) {
  const seen = new Map();
  let failures = 0;
  return {
    report(cmd, error) {
      failures++;
      log?.(cmd, error);
      const t = now();
      const prev = seen.get(cmd);
      if (prev && t - prev.at < windowMs) { prev.suppressed++; return null; }
      const event = { cmd, error, message: ipcFailureMessage(cmd, error), failures, suppressed: prev?.suppressed ?? 0 };
      seen.set(cmd, { at: t, suppressed: 0 });
      try { sink(event); } catch {}
      return event;
    },
    get failures() { return failures; },
    reset() { failures = 0; },
  };
}

export function createInvoker(invoke, reporter) {
  return (cmd, args) => {
    let call;
    try { call = Promise.resolve(invoke(cmd, args)); }
    catch (error) { call = Promise.reject(error); }
    return call.then(
      (value) => { reporter.reset(); return value; },
      (error) => { reporter.report(cmd, error); throw error; },
    );
  };
}
