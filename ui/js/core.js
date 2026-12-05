// Cross-view helpers: look & feel, settings persistence, navigation hook.
import { api } from './api.js';
import { store, emit } from './store.js';
import { setLang, t } from './i18n.js';
import { toast } from './util.js';

export const nav = { go: (_route, _params) => {}, current: 'overview' };

const mq = window.matchMedia('(prefers-color-scheme: dark)');

export function resolvedTheme() {
  const th = store.settings?.theme || 'system';
  if (th === 'system') return mq.matches ? 'dark' : 'light';
  return th;
}

export function applyLook() {
  const s = store.settings;
  if (!s) return;
  const root = document.documentElement;
  root.dataset.theme = resolvedTheme();
  root.dataset.accent = s.accent || 'blue';
  root.classList.toggle('reduce-motion', !!s.reduceMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  document.body.classList.toggle('material-none', s.material === 'none');
  document.body.classList.toggle('wc-mac', s.windowControls !== 'windows');
  document.body.classList.toggle('wc-windows', s.windowControls === 'windows');
  document.body.dataset.mode = s.mode;
  setLang(s.language);
}
mq.addEventListener('change', () => { applyLook(); emit('theme'); });

let saveChain = Promise.resolve();
/** Mutate a copy of the settings, persist it, re-apply look. */
export function updateSettings(mutator, { quiet = true } = {}) {
  const next = structuredClone(store.settings);
  mutator(next);
  const prevLang = store.settings.language;
  const prevMode = store.settings.mode;
  store.settings = next;
  applyLook();
  saveChain = saveChain
    .then(() => api.saveSettings(next))
    .then((saved) => {
      store.settings = saved;
      if (!quiet) toast(t('toast.settingsSaved'), 'ok');
    })
    .catch((e) => toast(String(e), 'error'));
  emit('settings', next);
  if (prevLang !== next.language || prevMode !== next.mode) emit('relayout');
  return saveChain;
}

export function errText(e) {
  const s = String(e?.message || e);
  if (s.includes('busy')) return t('toast.busy');
  if (s.includes('needs_admin')) return t('toast.needsAdmin');
  if (s.includes('no_scan')) return t('large.noScan');
  return s;
}

export function handleError(e) {
  console.error(e);
  toast(errText(e), 'error');
}

export async function refreshJunk(ids) {
  if (store.running.junk || store.running.clean) return;
  const all = ids || store.categories.map((c) => c.id);
  store.running.junk = true;
  store.junkProgress = { done: 0, total: all.length };
  emit('running');
  try {
    await api.junkScan(all);
  } catch (e) {
    store.running.junk = false;
    emit('running');
    if (!String(e).includes('busy')) handleError(e);
  }
}

export async function startScan(roots) {
  try {
    store.running.scan = true;
    store.scanProgress = { files: 0, dirs: 0, bytes: 0, elapsedMs: 0, cpu: 0, current: '', roots };
    store.scanRoots = roots;
    emit('running');
    emit('scan-start', roots);
    // A just-cancelled scan frees its slot a moment after 'scan-done'; retry briefly.
    for (let i = 0; ; i++) {
      try { await api.startScan(roots); break; } catch (e) {
        if (!String(e).includes('busy') || i >= 15) throw e;
        await new Promise((r) => setTimeout(r, 120));
      }
    }
  } catch (e) {
    store.running.scan = false;
    emit('running');
    emit('scan-done', { cancelled: true });
    handleError(e);
  }
}

export async function elevate() {
  const ok = await api.elevate().catch(() => false);
  if (!ok) toast(t('toast.elevateFail'), 'warn');
}

export async function refreshHistory() {
  try {
    const b = await api.bootstrap();
    store.history = b.history;
    store.summary = b.summary;
    store.drives = b.drives;
    store.recycle = { bytes: b.recycleBytes, items: b.recycleItems };
    emit('history');
  } catch (e) { console.error(e); }
}
