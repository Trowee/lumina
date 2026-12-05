import { api } from '../api.js';
import { store, scope } from '../store.js';
import { t, tn } from '../i18n.js';
import { icon } from '../icons.js';
import { esc, fmtBytes, fmtNum, fmtDate, fmtTime, fmtDuration, debounce, toast, segmented, bindSegmented, confirmDialog } from '../util.js';
import { handleError, refreshHistory } from '../core.js';
import { catName } from './clean.js';

const LEVELS = ['all', 'info', 'warn', 'error', 'debug'];
const MAX_ROWS = 3000;

export function mount(root) {
  const sc = scope();
  let tab = store.logsTab || 'logs';
  let level = 'all';
  let query = '';
  let source = 'session';
  let entries = [];
  let autoscroll = true;

  function rowHtml(e) {
    return `<div class="log-row l-${e.level}"><span class="lv lv-${e.level}"></span><span class="lt">${esc(source === 'session' ? fmtTime(e.ts) : new Date(e.ts).toLocaleTimeString())}</span><span class="lc" title="${esc(e.cat)}">${esc(e.cat)}</span><span class="lm">${esc(e.msg)}</span></div>`;
  }
  const match = (e) => (level === 'all' || e.level === level) && (!query || e.msg.toLowerCase().includes(query) || e.cat.toLowerCase().includes(query));

  function renderList() {
    const el = root.querySelector('#log-list');
    if (!el) return;
    const list = entries.filter(match).slice(-MAX_ROWS);
    el.innerHTML = list.length ? list.map(rowHtml).join('') : `<div class="muted" style="padding:30px;text-align:center;font-family:var(--font)">${esc(t('logs.empty'))}</div>`;
    if (autoscroll) el.scrollTop = el.scrollHeight;
  }

  async function loadLogs() {
    try {
      entries = await api.logs(source);
      renderList();
    } catch (e) { handleError(e); }
  }

  async function logsTab() {
    const files = await api.logFiles().catch(() => []);
    root.querySelector('#tab-body').innerHTML = `
      <div class="row wrap" style="gap:10px;margin-bottom:12px">
        ${segmented('lvl', LEVELS.map((l) => ({ value: l, label: t('logs.levels.' + l) })), level, 'sm')}
        <div class="search grow">${icon('search', 15)}<input class="input" style="width:100%" id="lq" placeholder="${esc(t('common.search'))}" value="${esc(query)}"></div>
        <select class="select" id="src"><option value="session">${esc(t('logs.session'))}</option>${files.map((f) => `<option value="${esc(f.name)}" ${f.name === source ? 'selected' : ''}>${esc(f.name.replace(/^lumina-|\.log$/g, ''))} · ${fmtBytes(f.size)}</option>`).join('')}</select>
        <label class="row" style="gap:8px;font-size:12.5px;font-weight:550"><input type="checkbox" class="check" id="as" ${autoscroll ? 'checked' : ''}>${esc(t('logs.autoscroll'))}</label>
        <button class="btn btn-ghost btn-sm" id="l-clear" title="${esc(t('logs.clear'))}">${icon('trash', 14)}</button>
        <button class="btn btn-secondary btn-sm" id="l-export">${icon('export', 14)}${esc(t('logs.export'))}</button>
        <button class="btn btn-secondary btn-sm" id="l-open">${icon('folder', 14)}${esc(t('logs.openFolder'))}</button>
      </div>
      <div class="log-list glass" id="log-list"></div>`;
    const q = (s) => root.querySelector(s);
    bindSegmented(root, 'lvl', (v) => { level = v; renderList(); });
    q('#lq').addEventListener('input', debounce((e) => { query = e.target.value.trim().toLowerCase(); renderList(); }, 150));
    q('#src').value = source;
    q('#src').addEventListener('change', (e) => { source = e.target.value; loadLogs(); });
    q('#as').addEventListener('change', (e) => { autoscroll = e.target.checked; });
    q('#l-clear').addEventListener('click', async () => { await api.clearSessionLogs().catch(() => {}); if (source === 'session') { entries = []; renderList(); } });
    q('#l-export').addEventListener('click', async () => {
      try { await api.exportLogs(); toast(t('logs.exported'), 'ok'); } catch (e) { handleError(e); }
    });
    q('#l-open').addEventListener('click', () => api.openLogs());
    q('#log-list').addEventListener('scroll', (e) => {
      const el = e.target;
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
      if (atBottom !== autoscroll) { autoscroll = atBottom; q('#as').checked = atBottom; }
    });
    loadLogs();
  }

  function histLabel(e) {
    if (e.kind === 'clean' && e.preset) {
      if (e.preset === 'recycle_bin') return catName({ id: 'recycle_bin' });
      return tn('presets.' + e.preset, 0) !== 'presets.' + e.preset ? tn('presets.' + e.preset, 0) : e.preset;
    }
    if (e.kind === 'delete' && e.preset) return t('nav.' + e.preset) !== 'nav.' + e.preset ? t('nav.' + e.preset) : e.preset;
    return '';
  }

  async function historyTab() {
    const hist = await api.history().catch(() => []);
    const list = [...hist].sort((a, b) => b.ts - a.ts);
    const totals = store.summary || {};
    root.querySelector('#tab-body').innerHTML = `
      <div class="grid g3" style="margin-bottom:14px">
        <div class="glass card" style="padding:16px 18px"><div class="muted" style="font-size:12px;font-weight:600">${esc(t('overview.totalFreed'))}</div><div class="big-stat num" style="font-size:26px">${fmtBytes(totals.totalFreed || 0)}</div></div>
        <div class="glass card" style="padding:16px 18px"><div class="muted" style="font-size:12px;font-weight:600">${esc(t('overview.cleanups'))}</div><div class="big-stat num" style="font-size:26px">${fmtNum(totals.cleanups || 0)}</div></div>
        <div class="glass card" style="padding:16px 18px"><div class="muted" style="font-size:12px;font-weight:600">${esc(t('logs.count'))}</div><div class="big-stat num" style="font-size:26px">${fmtNum(totals.totalFiles || 0)}</div></div>
      </div>
      <div class="card glass" style="padding:8px">
        <div class="hist-row t-head" style="font-size:11.5px;font-weight:650;color:var(--text-3);text-transform:uppercase;letter-spacing:.05em">
          <span>${esc(t('logs.time'))}</span><span>${esc(t('logs.type'))}</span><span>${esc(t('logs.trigger'))}</span><span></span><span style="text-align:right">${esc(t('logs.freed'))}</span><span style="text-align:right">${esc(t('logs.duration'))}</span></div>
        ${list.length ? list.slice(0, 500).map((e) => `<div class="hist-row" ${e.details?.length ? `title="${esc(e.details.slice(0, 12).map(([id, b]) => `${catName({ id })}: ${fmtBytes(b)}`).join('\n'))}"` : ''}>
          <span class="num">${esc(fmtDate(e.ts))}</span>
          <span><span class="badge ${e.kind === 'clean' ? 'badge-safe' : e.kind === 'scan' ? 'badge-accent' : 'badge-moderate'}">${esc(t('logs.kinds.' + e.kind))}</span></span>
          <span class="muted">${esc(t('logs.triggers.' + e.trigger) !== 'logs.triggers.' + e.trigger ? t('logs.triggers.' + e.trigger) : e.trigger)}</span>
          <span class="ellipsis">${esc([histLabel(e), e.files ? `${fmtNum(e.files)} ${t('common.files')}` : ''].filter(Boolean).join(' · '))}${e.dryRun ? ` <span class="badge badge-neutral">${esc(t('logs.dry'))}</span>` : ''}</span>
          <b class="num" style="text-align:right">${e.kind === 'scan' ? fmtBytes(e.bytes) : e.bytes ? fmtBytes(e.bytes) : '—'}</b>
          <span class="muted num" style="text-align:right">${e.durationMs ? fmtDuration(e.durationMs) : ''}</span>
        </div>`).join('') : `<div class="muted" style="padding:30px;text-align:center">${esc(t('logs.empty'))}</div>`}
      </div>
      ${list.length ? `<div style="margin-top:12px;text-align:right"><button class="btn btn-ghost btn-sm" id="h-clear">${icon('trash', 14)}${esc(t('logs.clearHistory'))}</button></div>` : ''}`;
    root.querySelector('#h-clear')?.addEventListener('click', async () => {
      if (!(await confirmDialog(t('logs.clearHistory'), '', t('common.delete')))) return;
      await api.clearHistory().catch(handleError);
      await refreshHistory();
      historyTab();
    });
  }

  function render() {
    root.innerHTML = `<div class="row" style="margin-bottom:14px">${segmented('tab', [{ value: 'logs', label: t('logs.tabLogs'), icon: 'logs' }, { value: 'history', label: t('logs.tabHistory'), icon: 'clock' }], tab)}</div><div id="tab-body"></div>`;
    bindSegmented(root, 'tab', (v) => { tab = v; store.logsTab = v; (v === 'logs' ? logsTab : historyTab)(); });
    (tab === 'logs' ? logsTab : historyTab)();
  }

  let pending = [];
  let raf = 0;
  sc.on('log', (e) => {
    if (source !== 'session') return;
    entries.push(e);
    if (entries.length > 4000) entries.splice(0, entries.length - 4000);
    if (tab !== 'logs' || !match(e)) return;
    pending.push(e);
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const el = root.querySelector('#log-list');
      if (!el) { pending = []; return; }
      if (el.querySelector('.muted')) el.innerHTML = '';
      el.insertAdjacentHTML('beforeend', pending.map(rowHtml).join(''));
      pending = [];
      while (el.childElementCount > MAX_ROWS) el.firstElementChild.remove();
      if (autoscroll) el.scrollTop = el.scrollHeight;
    });
  });
  sc.on('history', () => { if (tab === 'history') historyTab(); });

  render();
  return () => { cancelAnimationFrame(raf); sc.dispose(); };
}
