import { api, listen, isTauri } from './api.js';
import { store, emit, on } from './store.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { $, $$, h, esc, fmtBytes, fmtNum, fmtAgo, toast, modal, segmented, bindSegmented, syncSegmented } from './util.js';
import { nav, applyLook, updateSettings, refreshJunk, refreshHistory, elevate } from './core.js';
import { checkForUpdate } from './update.js';

const VIEWS = {
  overview: () => import('./views/overview.js'),
  clean: () => import('./views/clean.js'),
  lens: () => import('./views/lens.js'),
  large: () => import('./views/large.js'),
  dupes: () => import('./views/dupes.js'),
  insights: () => import('./views/insights.js'),
  auto: () => import('./views/auto.js'),
  logs: () => import('./views/logs.js'),
  settings: () => import('./views/settings.js'),
};
const NAV = [
  { id: 'overview', icon: 'overview' },
  { id: 'clean', icon: 'clean' },
  { id: 'lens', icon: 'lens' },
  { id: 'large', icon: 'large' },
  { id: 'dupes', icon: 'dupes', advanced: true },
  { id: 'insights', icon: 'insights' },
  { sep: 'auto' },
  { id: 'auto', icon: 'auto' },
  { id: 'logs', icon: 'logs' },
  { id: 'settings', icon: 'settings' },
];

let unmount = null;
let navToken = 0;

function renderShell() {
  const adv = store.settings.mode === 'advanced';
  const app = $('#app');
  app.innerHTML = `
    <aside class="sidebar glass">
      <div class="sb-head" data-tauri-drag-region>
        <div class="traffic">
          <button class="tl-close" data-win="close" title="${esc(t('common.close'))}"><svg viewBox="0 0 10 10"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
          <button class="tl-min" data-win="minimize"><svg viewBox="0 0 10 10"><path d="M2 5h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg></button>
          <button class="tl-max" data-win="maximize"><svg viewBox="0 0 10 10"><path d="M3 7V3h4M7 3v4H3" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/></svg></button>
        </div>
        <div class="brand" data-tauri-drag-region><img class="brand-logo" src="img/logo.svg" alt="" draggable="false" data-tauri-drag-region><span class="brand-name" data-tauri-drag-region>Lumina</span></div>
      </div>
      <nav class="nav">
        ${NAV.filter((n) => !n.advanced || adv).map((n) => n.sep ? '<div class="nav-label"></div>' :
          `<button class="nav-item" data-route="${n.id}">${icon(n.icon, 18)}<span>${esc(t('nav.' + n.id))}</span><span class="nav-extra" data-extra="${n.id}"></span></button>`).join('')}
      </nav>
      <div class="sb-foot">
        <div class="status-pill" id="status-pill"></div>
        <button class="admin-chip ${store.system.admin ? 'is-admin' : ''}" id="admin-chip">
          ${icon('shield', 16)}<span>${esc(store.system.admin ? t('common.admin') : t('common.runAsAdmin'))}</span>
        </button>
      </div>
    </aside>
    <main class="main">
      <header class="topbar" data-tauri-drag-region>
        <h1 id="view-title" data-tauri-drag-region></h1>
        <div class="spacer" data-tauri-drag-region></div>
        ${segmented('mode', [{ value: 'easy', label: t('mode.easy') }, { value: 'advanced', label: t('mode.advanced') }], store.settings.mode)}
        <div class="win-controls">
          <button data-win="minimize">${icon('minimize', 16)}</button>
          <button data-win="maximize">${icon('maximize', 14)}</button>
          <button class="wc-close" data-win="close">${icon('x', 16)}</button>
        </div>
      </header>
      <section class="view" id="view"></section>
    </main>`;

  $$('.nav-item', app).forEach((b) => b.addEventListener('click', () => go(b.dataset.route)));
  $$('[data-win]', app).forEach((b) => b.addEventListener('click', () => api.window(b.dataset.win)));
  $('#admin-chip').addEventListener('click', () => { if (!store.system.admin) elevate(); });
  bindSegmented(app, 'mode', (v) => updateSettings((s) => { s.mode = v; }));
  updateStatus();
  updateNavExtras();
}

export async function go(route, params) {
  if (!VIEWS[route]) route = 'overview';
  const token = ++navToken;
  nav.current = route;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.route === route));
  $('#view-title').textContent = t('nav.' + route);
  const mod = await VIEWS[route]();
  if (token !== navToken) return;
  if (unmount) { try { unmount(); } catch (e) { console.error(e); } unmount = null; }
  const view = $('#view');
  view.innerHTML = '';
  view.scrollTop = 0;
  view.classList.remove('view-enter');
  void view.offsetWidth;
  view.classList.add('view-enter');
  unmount = mod.mount(view, params || {}) || null;
}
nav.go = go;

// ---------------------------------------------------------------- status pill & nav extras

function updateStatus() {
  const el = $('#status-pill');
  if (!el) return;
  const r = store.running;
  let title = t('status.idle');
  let sub = store.summary?.lastScan ? `${t('overview.lastScan')}: ${fmtAgo(store.summary.lastScan)}` : t('app.tagline');
  let pct = null;
  let busy = false;
  if (r.scan && store.scanProgress) {
    busy = true;
    title = `${t('status.scan')} · ${fmtNum(store.scanProgress.files)} ${t('common.files')}`;
    sub = `${fmtBytes(store.scanProgress.bytes)} · CPU ${Math.round(store.scanProgress.cpu || 0)}%`;
  } else if (r.clean && store.cleanProgress) {
    busy = true;
    title = t('status.clean');
    pct = store.cleanProgress.done / Math.max(1, store.cleanProgress.total);
    sub = `${store.cleanProgress.done}/${store.cleanProgress.total}`;
  } else if (r.junk && store.junkProgress) {
    busy = true;
    title = t('status.junk');
    pct = store.junkProgress.done / Math.max(1, store.junkProgress.total);
    sub = `${store.junkProgress.done}/${store.junkProgress.total}`;
  } else if (r.dupes && store.dupesProgress) {
    busy = true;
    title = t('status.dupes');
    sub = `${fmtNum(store.dupesProgress.files)} ${t('common.files')}`;
  }
  el.innerHTML = `<div class="st-row"><span class="dot ${busy ? 'busy' : ''}"></span><span class="ellipsis">${esc(title)}</span></div>
    <div class="st-sub">${esc(sub)}</div>
    ${busy ? `<div class="bar ${pct === null ? 'indet' : ''}"><i style="width:${Math.round((pct || 0) * 100)}%"></i></div>` : ''}`;
}

function updateNavExtras() {
  const set = (id, html) => { const e = document.querySelector(`[data-extra="${id}"]`); if (e) e.innerHTML = html; };
  const junk = store.junk ? store.junk.filter((r) => r.id !== 'recycle_bin').reduce((a, r) => a + r.bytes, 0) : 0;
  set('clean', store.running.clean ? '<span class="pulse"></span>' : junk > 50 * 1048576 ? `<span class="nav-badge">${fmtBytes(junk, 1)}</span>` : '');
  set('lens', store.running.scan ? '<span class="pulse"></span>' : '');
  set('dupes', store.running.dupes ? '<span class="pulse"></span>' : '');
}

let statusRaf = 0;
function scheduleStatus() {
  if (statusRaf) return;
  statusRaf = requestAnimationFrame(() => { statusRaf = 0; updateStatus(); updateNavExtras(); });
}

// ---------------------------------------------------------------- backend events

async function wireEvents() {
  await listen('scan-progress', (p) => { store.running.scan = true; store.scanProgress = p; emit('scan-progress', p); scheduleStatus(); });
  await listen('scan-done', (p) => {
    store.running.scan = false;
    if (p && !p.cancelled) {
      store.scanSummary = p;
      store.lensIdx = [];
      toast(t('toast.scanDone', { sec: (p.durationMs / 1000).toFixed(1) }), 'ok');
      refreshHistory();
    } else toast(t('toast.cancelled'), 'info');
    emit('scan-done', p);
    scheduleStatus();
  });
  await listen('scan-loaded', (p) => { if (!store.scanSummary) { store.scanSummary = p; emit('scan-loaded', p); } });
  await listen('junk-progress', (p) => { store.running.junk = true; store.junkProgress = p; emit('junk-progress', p); scheduleStatus(); });
  await listen('junk-done', (p) => { store.running.junk = false; store.junk = p.results; emit('junk-done', p); scheduleStatus(); });
  await listen('clean-progress', (p) => { store.running.clean = true; store.cleanProgress = p; emit('clean-progress', p); scheduleStatus(); });
  await listen('clean-done', (p) => {
    store.running.clean = false;
    emit('clean-done', p);
    if (nav.current !== 'clean') toast(t('toast.freed', { bytes: fmtBytes(p.freed) }), 'ok');
    refreshHistory();
    scheduleStatus();
  });
  await listen('dupes-progress', (p) => { store.running.dupes = true; store.dupesProgress = p; emit('dupes-progress', p); scheduleStatus(); });
  await listen('dupes-done', (p) => { store.running.dupes = false; store.dupes = p; emit('dupes-done', p); scheduleStatus(); });
  await listen('action-done', (p) => {
    store.running.action = false;
    toast(p.ok ? t('toast.actionDone') : `${t('toast.actionFailed')}: ${p.output || ''}`.slice(0, 160), p.ok ? 'ok' : 'error', p.ok ? 3000 : 6000);
    emit('action-done', p);
    refreshHistory();
  });
  await listen('log', (e) => emit('log', e));
  await listen('scheduled-done', () => refreshHistory());
}

// ---------------------------------------------------------------- onboarding & away

async function onboarding() {
  let mode = 'easy';
  let lang = store.settings.language;
  const html = `<div class="onboard">
      <img class="ob-logo" src="img/logo.svg" alt="Lumina" draggable="false">
      <h2 class="modal-title" style="font-size:24px">${esc(t('onboard.welcome'))}</h2>
      <p class="muted" style="margin:0 auto;max-width:380px">${esc(t('onboard.body'))}</p>
      <div class="ob-modes">
        <div class="ob-mode on" data-m="easy"><div class="icon-tile sm">${icon('sparkle', 16)}</div><b>${esc(t('onboard.easyTitle'))}</b><span>${esc(t('onboard.easyBody'))}</span></div>
        <div class="ob-mode" data-m="advanced"><div class="icon-tile sm" style="--t1:var(--c-purple);--t2:var(--c-indigo)">${icon('settings', 16)}</div><b>${esc(t('onboard.advTitle'))}</b><span>${esc(t('onboard.advBody'))}</span></div>
      </div>
      <div class="row" style="justify-content:center;margin-top:8px">${segmented('lang', [{ value: 'sr', label: 'Srpski' }, { value: 'en', label: 'English' }], lang, 'sm')}</div>
      <p class="faint" style="font-size:12px;margin:12px 0 0">${esc(t('onboard.changeLater'))}</p>
    </div>`;
  await modal({
    html,
    buttons: [{ label: t('onboard.start'), value: true, kind: 'btn-primary btn-lg' }],
    onMount: (m) => {
      $$('.ob-mode', m).forEach((c) => c.addEventListener('click', () => {
        mode = c.dataset.m;
        $$('.ob-mode', m).forEach((x) => x.classList.toggle('on', x === c));
      }));
      bindSegmented(m, 'lang', (v) => { lang = v; });
      setTimeout(() => syncSegmented(m), 60);
    },
  });
  await updateSettings((s) => { s.mode = mode; s.language = lang; s.onboarded = true; });
}

function showAway(away) {
  if (!away?.length) return;
  const freed = away.filter((e) => e.kind === 'clean').reduce((a, e) => a + e.bytes, 0);
  const scans = away.some((e) => e.kind === 'scan');
  store.away = { freed, runs: away.filter((e) => e.kind === 'clean').length, scans };
  emit('away');
  api.markSeen().catch(() => {});
}

// ---------------------------------------------------------------- boot

async function boot() {
  const b = await api.bootstrap();
  store.boot = b;
  store.settings = b.settings;
  store.system = b.system;
  store.drives = b.drives;
  store.categories = b.categories;
  store.presets = b.presets;
  store.history = b.history;
  store.summary = b.summary;
  store.scanMeta = b.scanMeta;
  store.recycle = { bytes: b.recycleBytes, items: b.recycleItems };
  store.schedule = b.schedule;
  Object.assign(store.running, { scan: b.running.scan, junk: b.running.junk, dupes: b.running.dupes, action: b.running.action });
  if (b.scanLoaded) store.scanSummary = await api.scanSummary();
  applyLook();
  renderShell();
  await wireEvents();
  on('relayout', () => { renderShell(); go(nav.current); });
  on('running', scheduleStatus);
  on('history', scheduleStatus);
  window.addEventListener('focus', () => document.body.classList.add('focused'));
  window.addEventListener('blur', () => document.body.classList.remove('focused'));
  document.body.classList.add('focused');
  window.addEventListener('resize', () => syncSegmented(document));
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && /^[1-9]$/.test(e.key)) {
      const items = $$('.nav-item');
      const it = items[Number(e.key) - 1];
      if (it) { e.preventDefault(); go(it.dataset.route); }
    }
  });
  document.addEventListener('contextmenu', (e) => { if (isTauri && !e.target.closest('input, textarea, .log-list')) e.preventDefault(); });

  await go('overview');
  requestAnimationFrame(() => api.ready().catch(() => {}));
  if (!store.settings.onboarded) await onboarding();
  showAway(b.away);

  if (!b.running.junk) setTimeout(() => refreshJunk(), 600);
  setTimeout(() => checkForUpdate({ silent: true }), 3000);
  if (!store.scanSummary) {
    const res = await api.junkResults().catch(() => null);
    if (res) store.junk = res;
  }
}

boot().catch((e) => {
  console.error(e);
  document.getElementById('app').innerHTML = `<div class="card glass" style="margin:40px;grid-column:1/-1">${esc(String(e))}</div>`;
  api.ready().catch(() => {});
});
