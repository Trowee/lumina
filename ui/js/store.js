// Global app state + a tiny event bus shared by all views.
export const store = {
  boot: null,
  settings: null,
  system: null,
  drives: [],
  categories: [],
  presets: [],
  scanSummary: null,
  scanProgress: null,
  junk: null,
  junkProgress: null,
  cleanProgress: null,
  dupes: null,
  dupesProgress: null,
  running: { scan: false, junk: false, clean: false, dupes: false, action: false },
  history: [],
  summary: null,
  lensIdx: [],
  largeKind: 'all',
};

const listeners = new Map();

export function on(ev, fn) {
  if (!listeners.has(ev)) listeners.set(ev, new Set());
  listeners.get(ev).add(fn);
  return () => listeners.get(ev)?.delete(fn);
}

export function emit(ev, data) {
  listeners.get(ev)?.forEach((fn) => {
    try { fn(data); } catch (e) { console.error(e); }
  });
}

/** Collect unsubscribe functions for a view and dispose all at once. */
export function scope() {
  const offs = [];
  return {
    on(ev, fn) { offs.push(on(ev, fn)); },
    add(off) { offs.push(off); },
    dispose() { offs.splice(0).forEach((f) => f()); },
  };
}

export function presetIds(id) {
  return store.presets.find((p) => p.id === id)?.categories || [];
}

export function junkBytesFor(ids) {
  if (!store.junk) return null;
  const set = new Set(ids);
  return store.junk.filter((r) => set.has(r.id)).reduce((a, r) => a + r.bytes, 0);
}
