import { api } from '../api.js';
import { store, scope } from '../store.js';
import { t } from '../i18n.js';
import { icon, KIND_ICON } from '../icons.js';
import { esc, fmtBytes, fmtNum, fmtDate, basename, dirname, debounce, confirmDialog, toast, kindColor } from '../util.js';
import { nav, handleError } from '../core.js';
import { classify } from '../safety.js';
import { runInsightAction } from './insights.js';

export const KIND_NAMES_UI = ['video', 'image', 'audio', 'document', 'archive', 'diskimage', 'installer', 'app', 'dev', 'game', 'temp', 'other'];

const MIN_SIZES = [0, 50, 100, 500, 1024, 4096]; // MB
const LEVELS = ['all', 'safe', 'review', 'keep'];
const LEVEL_LOOK = {
  safe: { badge: 'badge-safe', color: 'var(--c-green)', ic: 'check' },
  review: { badge: 'badge-moderate', color: 'var(--c-orange)', ic: 'info' },
  keep: { badge: 'badge-expert', color: 'var(--c-red)', ic: 'lock' },
};

export function mount(root, params) {
  const sc = scope();
  if (params.kind) store.largeKind = params.kind;
  let files = [];
  let query = '';
  let sort = { key: 'size', dir: -1 };
  let minMb = 0;
  let olderOnly = !!params.stale;
  let level = params.level || store.largeLevel || 'all';
  const sel = new Set();
  let shown = 300;

  function renderEmpty() {
    root.innerHTML = `<div class="card glass empty">
      <div class="e-art" style="display:grid;place-items:center"><div class="icon-tile lg" style="width:96px;height:96px;border-radius:28px">${icon('large', 46)}</div></div>
      <h2>${esc(t('large.title'))}</h2><p>${esc(t('large.noScan'))}</p>
      <button class="btn btn-primary btn-xl" id="go-scan">${icon('lens', 19)}${esc(t('common.analyze'))}</button></div>`;
    root.querySelector('#go-scan').addEventListener('click', () => nav.go('lens', { start: true }));
  }

  function chips() {
    const kinds = store.scanSummary?.kinds || [];
    const byKind = Object.fromEntries(kinds.map((k) => [k.kind, k]));
    const all = `<button class="chip ${store.largeKind === 'all' ? 'active' : ''}" data-kind="all">${icon('filter', 14)}${esc(t('common.all'))}</button>`;
    return all + KIND_NAMES_UI.filter((k) => byKind[k]?.bytes > 0).map((k) =>
      `<button class="chip ${store.largeKind === k ? 'active' : ''}" data-kind="${k}"><span style="color:${kindColor(k)};display:inline-flex">${icon(KIND_ICON[k], 14)}</span>${esc(t('kinds.' + k))}<span class="count">${fmtBytes(byKind[k].bytes, 1)}</span></button>`).join('');
  }

  /** Safety summary cards: also act as the level filter. */
  function levelBar() {
    const base = baseFiltered();
    const sum = { all: { n: base.length, b: 0 }, safe: { n: 0, b: 0 }, review: { n: 0, b: 0 }, keep: { n: 0, b: 0 } };
    base.forEach((f) => { sum[f.safety.level].n++; sum[f.safety.level].b += f.size; sum.all.b += f.size; });
    return LEVELS.map((l) => {
      const look = LEVEL_LOOK[l];
      return `<button class="lvl-card glass ${level === l ? 'active' : ''}" data-level="${l}" style="--lc:${look?.color || 'var(--accent)'}">
        <span class="lvl-dot">${icon(look?.ic || 'filter', 13)}</span>
        <span style="min-width:0;text-align:left"><span class="lvl-name ellipsis">${esc(t('del.levels.' + l))}</span>
        <span class="lvl-val num">${fmtBytes(sum[l].b)} <span class="faint">· ${fmtNum(sum[l].n)}</span></span></span></button>`;
    }).join('');
  }

  function shell() {
    root.innerHTML = `
      <div class="row wrap" style="gap:8px;margin-bottom:12px" id="chips">${chips()}</div>
      <div class="lvl-bar" id="lvl-bar">${levelBar()}</div>
      <div class="row" style="gap:10px;margin:12px 0 14px">
        <div class="search grow">${icon('search', 15)}<input class="input" style="width:100%" id="q" placeholder="${esc(t('common.search'))}" value="${esc(query)}"></div>
        <select class="select" id="min">${MIN_SIZES.map((m) => `<option value="${m}" ${m === minMb ? 'selected' : ''}>${m ? `${esc(t('large.minSize'))} ${fmtBytes(m * 1048576, 0)}` : `${esc(t('large.minSize'))} —`}</option>`).join('')}</select>
        <button class="chip ${olderOnly ? 'active' : ''}" id="older">${icon('clock', 14)}${esc(t('large.older'))}</button>
        <button class="btn btn-secondary btn-sm" id="sel-safe">${icon('check', 14)}${esc(t('del.selectSafe'))}</button>
      </div>
      <div class="card glass" style="padding:8px">
        <div class="t-row t-head">
          <input type="checkbox" class="check" id="all-check">
          <span></span>
          <span class="sortable" data-sort="name">${esc(t('large.name'))}<span data-ar="name"></span></span>
          <span class="sortable" data-sort="size" style="justify-content:flex-end;display:flex">${esc(t('large.size'))}<span data-ar="size"></span></span>
          <span class="sortable" data-sort="modified">${esc(t('large.modified'))}<span data-ar="modified"></span></span>
          <span></span>
        </div>
        <div id="rows"></div>
      </div>
      <p class="faint" style="font-size:12px;margin:10px 4px 0">${icon('shield', 13)} ${esc(t('del.hint'))}</p>
      <div class="action-bar glass-strong" id="selbar" style="display:none">
        <div class="grow"><b id="sel-text"></b></div>
        <button class="btn btn-ghost" id="sel-clear">${esc(t('common.none'))}</button>
        <button class="btn btn-danger" id="sel-del">${icon('trash', 15)}<span id="sel-del-l"></span></button>
      </div>`;
    root.querySelectorAll('#chips .chip').forEach((c) => c.addEventListener('click', () => {
      store.largeKind = c.dataset.kind;
      root.querySelectorAll('#chips .chip').forEach((x) => x.classList.toggle('active', x === c));
      load();
    }));
    bindLevels();
    root.querySelector('#q').addEventListener('input', debounce((e) => { query = e.target.value.trim().toLowerCase(); shown = 300; refresh(); }, 150));
    root.querySelector('#min').addEventListener('change', (e) => { minMb = Number(e.target.value); refresh(); });
    root.querySelector('#older').addEventListener('click', (e) => { olderOnly = !olderOnly; e.currentTarget.classList.toggle('active', olderOnly); refresh(); });
    root.querySelector('#sel-safe').addEventListener('click', () => {
      filtered().filter((f) => f.safety.level === 'safe').forEach((f) => sel.add(f.path));
      renderRows();
    });
    root.querySelectorAll('[data-sort]').forEach((s) => s.addEventListener('click', () => {
      const k = s.dataset.sort;
      sort = sort.key === k ? { key: k, dir: -sort.dir } : { key: k, dir: k === 'name' ? 1 : -1 };
      renderRows();
    }));
    root.querySelector('#all-check').addEventListener('change', (e) => {
      const list = filtered().filter((f) => f.safety.level !== 'keep');
      if (e.target.checked) list.forEach((f) => sel.add(f.path)); else sel.clear();
      renderRows();
    });
    root.querySelector('#sel-clear').addEventListener('click', () => { sel.clear(); renderRows(); });
    root.querySelector('#sel-del').addEventListener('click', delSelected);
  }

  function bindLevels() {
    root.querySelectorAll('[data-level]').forEach((b) => b.addEventListener('click', () => {
      level = b.dataset.level;
      store.largeLevel = level;
      root.querySelectorAll('[data-level]').forEach((x) => x.classList.toggle('active', x === b));
      shown = 300;
      renderRows();
    }));
  }

  /** Re-render level totals + rows after a filter change. */
  function refresh() {
    const bar = root.querySelector('#lvl-bar');
    if (bar) { bar.innerHTML = levelBar(); bindLevels(); }
    renderRows();
  }

  /** Filters except the safety level (used for the level totals). */
  function baseFiltered() {
    const yearAgo = Date.now() / 1000 - 365 * 86400;
    let list = files.filter((f) => f.size >= minMb * 1048576 && (!olderOnly || (f.modified && f.modified < yearAgo)));
    if (query) list = list.filter((f) => f.path.toLowerCase().includes(query));
    return list;
  }

  function filtered() {
    const list = baseFiltered().filter((f) => level === 'all' || f.safety.level === level);
    const k = sort.key;
    list.sort((a, b) => {
      if (k === 'name') return sort.dir * basename(a.path).localeCompare(basename(b.path));
      return sort.dir * ((a[k] || 0) - (b[k] || 0));
    });
    return list;
  }

  function renderRows() {
    const el = root.querySelector('#rows');
    if (!el) return;
    root.querySelectorAll('[data-ar]').forEach((a) => { a.innerHTML = a.dataset.ar === sort.key ? icon('chevronDown', 12, sort.dir < 0 ? '' : 'flip') : ''; });
    const list = filtered();
    if (!list.length) {
      el.innerHTML = `<div class="muted" style="padding:40px;text-align:center">${esc(t('large.empty'))}</div>`;
    } else {
      const max = Math.max(1, ...list.slice(0, shown).map((f) => f.size));
      el.innerHTML = list.slice(0, shown).map((f, n) => {
        const kind = KIND_NAMES_UI[f.kind] || 'other';
        const s = f.safety;
        const look = LEVEL_LOOK[s.level];
        const locked = s.level === 'keep';
        const on = sel.has(f.path);
        return `<div class="t-row big ${on ? 'sel' : ''} lvl-${s.level}" data-n="${n}">
          <input type="checkbox" class="check" ${on ? 'checked' : ''} ${locked ? 'disabled' : ''}>
          <div class="kind-dot kl-ic" style="--kc:${kindColor(kind)};width:34px;height:34px;border-radius:10px">${icon(KIND_ICON[kind], 17)}</div>
          <div style="min-width:0">
            <div class="row" style="gap:8px;min-width:0"><span class="ellipsis" style="font-weight:600">${esc(basename(f.path))}</span>
              <span class="badge ${look.badge}" style="flex:none">${icon(look.ic, 11)} ${esc(t('del.short.' + s.level))}</span></div>
            <div class="why">${esc(t('del.r.' + s.reason))}${s.action ? ` <button class="link-btn" data-fix="${n}">${esc(t('del.fix.' + s.action))} ›</button>` : ''}</div>
            <div class="ellipsis faint" style="font-size:11.5px">${esc(dirname(f.path))}</div>
          </div>
          <div class="t-size">${fmtBytes(f.size)}<div class="bar"><i style="width:${(f.size / max) * 100}%;background:${kindColor(kind)}"></i></div></div>
          <div class="muted" style="font-size:12.5px">${f.modified ? esc(fmtDate(f.modified * 1000, false)) : '—'}</div>
          <button class="icon-btn" data-reveal title="${esc(t('common.reveal'))}">${icon('reveal', 15)}</button>
        </div>`;
      }).join('') + (list.length > shown ? `<div style="text-align:center;padding:12px"><button class="btn btn-secondary btn-sm" id="more">${esc(t('common.showMore'))} (${fmtNum(list.length - shown)})</button></div>` : '');
      el.querySelectorAll('.t-row').forEach((r) => {
        const f = list[Number(r.dataset.n)];
        r.querySelector('.check').addEventListener('change', (e) => { if (e.target.checked) sel.add(f.path); else sel.delete(f.path); r.classList.toggle('sel', e.target.checked); updateSel(); });
        r.querySelector('[data-reveal]').addEventListener('click', () => api.reveal(f.path));
        r.querySelector('[data-fix]')?.addEventListener('click', () => runInsightAction({ action: f.safety.action, bytes: f.size }));
        r.addEventListener('dblclick', (e) => { if (!e.target.closest('button, input')) api.open(f.path); });
      });
      el.querySelector('#more')?.addEventListener('click', () => { shown += 500; renderRows(); });
    }
    const all = root.querySelector('#all-check');
    const selectable = list.filter((f) => f.safety.level !== 'keep');
    all.checked = selectable.length > 0 && selectable.every((f) => sel.has(f.path));
    all.indeterminate = !all.checked && selectable.some((f) => sel.has(f.path));
    updateSel();
  }

  function selBytes() {
    const m = new Map(files.map((f) => [f.path, f.size]));
    let b = 0;
    sel.forEach((p) => { b += m.get(p) || 0; });
    return b;
  }

  function updateSel() {
    const bar = root.querySelector('#selbar');
    if (!bar) return;
    bar.style.display = sel.size ? '' : 'none';
    root.querySelector('#sel-text').textContent = t('large.selection', { n: fmtNum(sel.size), bytes: fmtBytes(selBytes()) });
    root.querySelector('#sel-del-l').textContent = store.settings.cleaning.useRecycleBin ? t('common.recycle') : t('common.deletePermanent');
  }

  async function delSelected() {
    const paths = [...sel];
    const recycle = store.settings.cleaning.useRecycleBin;
    const review = files.filter((f) => sel.has(f.path) && f.safety.level === 'review').length;
    const ok = !store.settings.cleaning.confirmBeforeDelete || await confirmDialog(
      t('confirm.deleteTitle', { n: fmtNum(paths.length), bytes: fmtBytes(selBytes()) }),
      `${recycle ? t('confirm.recycleBody') : t('confirm.permanentBody')}${review ? `\n\n${t('del.levels.review')}: ${review}` : ''}`,
      recycle ? t('common.recycle') : t('common.deletePermanent'));
    if (!ok) return;
    try {
      const rep = await api.deleteItems(paths, null, 'large');
      if (rep.ok) toast(t('toast.deleted', { n: rep.ok, bytes: fmtBytes(rep.freed) }), 'ok');
      if (rep.failed) toast(`${t('toast.failed', { n: rep.failed })}: ${rep.outcomes.find((o) => !o.ok)?.error || ''}`, 'error', 6000);
      if (!rep.dryRun) {
        const gone = new Set(rep.outcomes.filter((o) => o.ok).map((o) => o.path));
        files = files.filter((f) => !gone.has(f.path));
        gone.forEach((p) => sel.delete(p));
      }
      store.scanSummary = await api.scanSummary();
      shell(); renderRows();
    } catch (e) { handleError(e); }
  }

  async function load() {
    try {
      const raw = await api.largeFiles(store.largeKind);
      files = raw.map((f) => ({ ...f, safety: classify(f.path, f.kind, f.modified) }));
      sel.clear();
      shown = 300;
      refresh();
    } catch (e) {
      if (String(e).includes('no_scan')) renderEmpty(); else handleError(e);
    }
  }

  function init() {
    if (!store.scanSummary) { renderEmpty(); return; }
    shell();
    load();
  }

  init();
  sc.on('scan-done', init);
  sc.on('scan-loaded', init);
  return () => sc.dispose();
}
