// The phone app shows this UI as its editor, in a WebView without Tauri. Kotlin's
// RhodonHost stands in for the parts of window.__TAURI__ the UI uses: it answers
// invoke(id, cmd, args) by calling __rhResolve, and pushes events with __rhEvent.
export function hostBridge(host) {
  const waiting = new Map();
  const listeners = new Map();
  let next = 1;
  window.__rhResolve = (id, ok, value) => {
    const w = waiting.get(id);
    waiting.delete(id);
    if (w) (ok ? w.resolve : w.reject)(value);
  };
  window.__rhEvent = (name, payload) => {
    for (const fn of listeners.get(name) || []) fn({ payload });
  };
  return {
    core: {
      invoke: (cmd, args) => new Promise((resolve, reject) => {
        const id = next++;
        waiting.set(id, { resolve, reject });
        host.invoke(id, cmd, JSON.stringify(args ?? {}));
      }),
    },
    event: {
      listen: async (name, fn) => {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(fn);
        return () => listeners.set(name, listeners.get(name).filter((f) => f !== fn));
      },
    },
  };
}
