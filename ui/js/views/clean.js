import { api } from '../api.js';
import { store, scope, emit, presetIds, junkBytesFor, on } from '../store.js';
import { t, tn } from '../i18n.js';
import { icon, GROUP_ICON, PRESET_ICON } from '../icons.js';
import { esc, fmtBytes, bytesParts, fmtNum, animateValue, modal, confirmDialog, safetyBadge, toast, basename } from '../util.js';
import { updateSettings, refreshJunk, handleError } from '../core.js';

const GROUPS = ['system', 'browsers', 'apps', 'gaming', 'dev', 'privacy', 'custom'];
const PRESET_COLORS = {
  quick: ['var(--c-cyan)', 'var(--c-blue)'], deep: ['var(--c-purple)', 'var(--c-indigo)'], gamer: ['var(--c-mint)', 'var(--c-green)'],
  developer: ['var(--c-yellow)', 'var(--c-orange)'], privacy: ['var(--c-pink)', 'var(--c-red)'], max: ['#a1a1aa', '#636366'],
};

export function catName(r) {
  if (r.name) return r.name;
  const m = store.categories.find((c) => c.id === r.id);
  if (m?.name) return m.name;
  return tn('cats.' + r.id, 0);
}

function waitJunkIdle() {
  if (!store.running.junk) return Promise.resolve();
  return new Promise((res) => { const off = on('junk-done', () => { off(); res(); }); });
}

async function showResult(rep) {
  const top = [...rep.categories].filter((c) => c.freed > 0).sort((a, b) => b.freed - a.freed).slice(0, 6);
  const html = `<div class="result">
    <svg class="r-check" viewBox="0 0 100 100"><circle cx="50" cy="50" r="45" fill="none" stroke-width="6" stroke-linecap="round" transform="rotate(-90 50 50)"/><path d="M30 52 l13 13 l27 -28" fill="none" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>
    <div class="muted" style="font-weight:600">${esc(rep.dryRun ? t('clean.resultDry') : t('clean.resultTitle'))}</div>
    <div class="r-amount num" id="r-amount">0</div>
    <div class="r-sub">${esc(t('clean.deleted', { n: fmtNum(rep.deleted) }))}${rep.skipped ? ' · ' + esc(t('clean.skipped', { n: fmtNum(rep.skipped) })) : ''}</div>
    ${rep.dryRun ? `<div class="badge badge-moderate" style="margin-top:10px">${esc(t('clean.dryRunNote'))}</div>` : ''}
    ${top.length ? `<div class="r-list">${top.map((c) => `<div class="rl"><span>${esc(catName(c))}</span><b class="num">${fmtBytes(c.freed)}</b></div>`).join('')}</div>` : ''}
  </div>`;
  await modal({
    html,
    buttons: [{ label: t('common.done'), value: true, kind: 'btn-primary' }],
    onMount: (m) => animateValue(m.querySelector('#r-amount'), rep.freed, (x) => fmtBytes(x), 1400, 0),
  });
}

export function mount(root, params) {
  const sc = scope();
  let preset = store.settings.cleaning.defaultPreset || 'quick';
  let selected = new Set(store.settings.enabledCategories || []);
  let expanded = new Set();
  let showDetails = false;
  const adv = store.settings.mode === 'advanced';

  function results() { return store.junk || []; }
  function resultFor(id) { return results().find((r) => r.id === id); }

  async function runClean(ids, presetId) {
    if (!ids.length) return;
    await waitJunkIdle();
    const bytes = junkBytesFor(ids) || 0;
    if (store.settings.cleaning.confirmBeforeDelete) {
      const ok = await confirmDialog(t('clean.confirmTitle', { bytes: fmtBytes(bytes) }), t('clean.confirmBody'), t('common.clean'), false);
      if (!ok) return;
    }
    store.running.clean = true;
    store.cleanProgress = { done: 0, total: ids.length };
    emit('running');
    render();
    try {
      await api.junkClean(ids, presetId || null);
    } catch (e) {
      store.running.clean = false;
      emit('running');
      handleError(e);
      render();
    }
  }

  // ------------------------------------------------------------ easy
  function renderEasy() {
    const ids = presetIds(preset);
    const bytes = junkBytesFor(ids);
    const cleaning = store.running.clean;
    const scanning = store.running.junk && !store.junk;
    const p = store.cleanProgress;
    root.innerHTML = `
      <p class="page-sub">${esc(t('clean.choosePreset'))}</p>
      <div class="preset-grid">
        ${store.presets.map((pr) => {
          const b = junkBytesFor(pr.categories);
          const [c1, c2] = PRESET_COLORS[pr.id] || PRESET_COLORS.quick;
          return `<div class="preset glass ${pr.id === preset ? 'active' : ''}" data-p="${pr.id}">
            <div class="p-check">${pr.id === preset ? icon('check', 13) : ''}</div>
            <div class="icon-tile" style="--t1:${c1};--t2:${c2}">${icon(PRESET_ICON[pr.id] || 'sparkle', 19)}</div>
            <div class="p-name">${esc(tn('presets.' + pr.id, 0))}</div>
            <div class="p-desc">${esc(tn('presets.' + pr.id, 1))}</div>
            <div class="p-foot"><span class="p-size num">${b === null ? '<span class="faint" style="font-size:14px">…</span>' : fmtBytes(b)}</span><span class="faint" style="font-size:12px">${pr.categories.length} ${esc(t('clean.categories'))}</span></div>
          </div>`;
        }).join('')}
      </div>
      <div id="details" class="${showDetails ? '' : 'hidden'}" style="margin-top:14px"></div>
      <div class="action-bar glass-strong">
        <div class="icon-tile lg" style="--t1:${(PRESET_COLORS[preset] || PRESET_COLORS.quick)[0]};--t2:${(PRESET_COLORS[preset] || PRESET_COLORS.quick)[1]}">${icon(PRESET_ICON[preset] || 'sparkle', 24)}</div>
        <div class="grow">
          <div class="ab-title">${esc(tn('presets.' + preset, 0))}</div>
          <div class="ab-sub">${cleaning ? `${esc(t('clean.cleaning'))} ${p ? `${p.done}/${p.total}` : ''}` : scanning ? esc(t('clean.scanning')) : esc(t('clean.selectedSummary', { n: ids.length, bytes: bytes === null ? '…' : fmtBytes(bytes) }))}</div>
          ${cleaning ? `<div class="bar" style="margin-top:8px;max-width:360px"><i style="width:${p ? Math.round((p.done / Math.max(1, p.total)) * 100) : 0}%"></i></div>` : ''}
        </div>
        <button class="btn btn-secondary" id="toggle-details">${icon(showDetails ? 'chevronDown' : 'filter', 15)}${esc(t('clean.showDetails'))}</button>
        <button class="btn btn-primary btn-xl" id="do-clean" ${cleaning || scanning || !bytes ? 'disabled' : ''}>${icon('sparkle', 19)}${esc(cleaning ? t('clean.cleaning') : bytes ? t('clean.cleanBtn', { bytes: fmtBytes(bytes) }) : t('clean.nothing'))}</button>
      </div>`;
    root.querySelectorAll('.preset').forEach((el) => el.addEventListener('click', () => { preset = el.dataset.p; render(); }));
    root.querySelector('#toggle-details').addEventListener('click', () => { showDetails = !showDetails; render(); });
    root.querySelector('#do-clean').addEventListener('click', () => runClean(presetIds(preset), preset));
    if (showDetails) {
      const rows = ids.map((id) => resultFor(id) || { id, bytes: 0, files: 0, safety: store.categories.find((c) => c.id === id)?.safety || 'safe' })
        .sort((a, b) => b.bytes - a.bytes);
      root.querySelector('#details').innerHTML = `<div class="group-card glass">${rows.map((r) => `
        <div class="cat-row" style="grid-template-columns:1fr auto auto 90px">
          <div><div class="c-name">${esc(catName(r))}</div><div class="c-desc">${esc(tn('cats.' + r.id, 1))}</div></div>
          ${safetyBadge(r.safety)}<span class="c-files">${r.files ? fmtNum(r.files) + ' ' + esc(t('common.files')) : ''}</span><span class="c-size">${fmtBytes(r.bytes)}</span>
        </div>`).join('')}</div>`;
    }
  }

  // ------------------------------------------------------------ advanced
  function renderAdvanced() {
    const cats = store.categories;
    const res = results();
    const selBytes = res.filter((r) => selected.has(r.id)).reduce((a, r) => a + r.bytes, 0);
    const cleaning = store.running.clean;
    const p = store.cleanProgress;
    const groups = GROUPS.map((g) => ({ g, cats: cats.filter((c) => c.group === g) })).filter((x) => x.cats.length);
    root.innerHTML = `
      <div class="row wrap" style="margin-bottom:14px">
        <select class="select" id="preset-pick"><option value="">${esc(t('clean.selectPreset'))}</option>${store.presets.map((pr) => `<option value="${pr.id}">${esc(tn('presets.' + pr.id, 0))}</option>`).join('')}</select>
        <button class="btn btn-secondary" id="sel-all">${esc(t('clean.selectAll'))}</button>
        <button class="btn btn-secondary" id="sel-none">${esc(t('clean.selectNone'))}</button>
        <div class="grow"></div>
        ${store.settings.cleaning.dryRun ? `<span class="badge badge-moderate">${icon('info', 12)}${esc(t('common.dryRun'))}</span>` : ''}
        <button class="btn btn-secondary" id="rescan" ${store.running.junk || cleaning ? 'disabled' : ''}>${icon('refresh', 15)}${esc(store.running.junk ? t('clean.scanning') : t('common.rescan'))}</button>
      </div>
      <div class="stack">
        ${groups.map(({ g, cats }) => {
          const gb = cats.reduce((a, c) => a + (resultFor(c.id)?.bytes || 0), 0);
          const nSel = cats.filter((c) => selected.has(c.id)).length;
          return `<div class="group-card glass">
            <div class="group-head">
              <input type="checkbox" class="check" data-group="${g}" ${nSel === cats.length ? 'checked' : ''} ${nSel > 0 && nSel < cats.length ? 'data-ind="1"' : ''}>
              <div class="icon-tile sm">${icon(GROUP_ICON[g] || 'apps', 15)}</div>
              <div class="g-name grow">${esc(t('groups.' + g))}</div>
              <span class="faint" style="font-size:12px">${nSel}/${cats.length}</span>
              <b class="num" style="min-width:80px;text-align:right">${fmtBytes(gb)}</b>
            </div>
            ${cats.map((c) => {
              const r = resultFor(c.id);
              const needAdmin = (c.admin || r?.denied) && !store.system.admin;
              const open = expanded.has(c.id) && r?.preview?.length;
              return `<div class="cat-row">
                <input type="checkbox" class="check" data-cat="${esc(c.id)}" ${selected.has(c.id) ? 'checked' : ''}>
                <div style="min-width:0"><div class="c-name">${esc(catName({ id: c.id, name: c.name }))}${needAdmin ? `<span class="faint" title="${esc(t('clean.adminPartial'))}">${icon('lock', 13)}</span>` : ''}</div>
                  <div class="c-desc ellipsis">${esc(c.name ? '' : tn('cats.' + c.id, 1))}</div></div>
                ${safetyBadge(c.safety)}
                <span class="c-files">${r ? fmtNum(r.files) + ' ' + esc(t('common.files')) : '…'}</span>
                <span class="c-size">${r ? fmtBytes(r.bytes) : '…'}</span>
                <button class="icon-btn" data-exp="${esc(c.id)}" ${r?.preview?.length ? '' : 'disabled style="opacity:.25"'}>${icon(open ? 'chevronDown' : 'chevronRight', 15)}</button>
                ${open ? `<div class="cat-preview"><div class="faint" style="font-size:11px;font-weight:650;text-transform:uppercase;letter-spacing:.05em;margin-bottom:4px">${esc(t('clean.biggest'))}</div>${r.preview.slice(0, 12).map((f) => `
                  <div class="pf"><span class="ellipsis mono" title="${esc(f.path)}">${esc(f.path)}</span><span class="num">${fmtBytes(f.size)}</span><button class="icon-btn" data-reveal="${esc(f.path)}">${icon('reveal', 13)}</button></div>`).join('')}</div>` : ''}
              </div>`;
            }).join('')}
          </div>`;
        }).join('')}
      </div>
      <div class="action-bar glass-strong">
        <div class="grow">
          <div class="ab-title">${esc(t('common.selected'))}</div>
          <div class="ab-sub">${cleaning ? `${esc(t('clean.cleaning'))} ${p ? `${p.done}/${p.total}` : ''}` : esc(t('clean.selectedSummary', { n: selected.size, bytes: fmtBytes(selBytes) }))}</div>
          ${cleaning ? `<div class="bar" style="margin-top:8px;max-width:360px"><i style="width:${p ? Math.round((p.done / Math.max(1, p.total)) * 100) : 0}%"></i></div>` : ''}
        </div>
        <button class="btn btn-primary btn-xl" id="do-clean" ${cleaning || !selBytes ? 'disabled' : ''}>${icon('sparkle', 19)}${esc(cleaning ? t('clean.cleaning') : t('clean.cleanBtn', { bytes: fmtBytes(selBytes) }))}</button>
      </div>`;

    root.querySelectorAll('[data-ind]').forEach((c) => { c.indeterminate = true; });
    const persist = () => updateSettings((s) => { s.enabledCategories = [...selected]; });
    root.querySelectorAll('[data-cat]').forEach((c) => c.addEventListener('change', () => {
      c.checked ? selected.add(c.dataset.cat) : selected.delete(c.dataset.cat);
      persist(); render();
    }));
    root.querySelectorAll('[data-group]').forEach((c) => c.addEventListener('change', () => {
      store.categories.filter((x) => x.group === c.dataset.group).forEach((x) => (c.checked ? selected.add(x.id) : selected.delete(x.id)));
      persist(); render();
    }));
    root.querySelectorAll('[data-exp]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.exp;
      expanded.has(id) ? expanded.delete(id) : expanded.add(id);
      render();
    }));
    root.querySelectorAll('[data-reveal]').forEach((b) => b.addEventListener('click', () => api.reveal(b.dataset.reveal)));
    root.querySelector('#preset-pick').addEventListener('change', (e) => {
      if (!e.target.value) return;
      selected = new Set(presetIds(e.target.value));
      persist(); render();
    });
    root.querySelector('#sel-all').addEventListener('click', () => { selected = new Set(store.categories.map((c) => c.id)); persist(); render(); });
    root.querySelector('#sel-none').addEventListener('click', () => { selected = new Set(); persist(); render(); });
    root.querySelector('#rescan').addEventListener('click', () => { refreshJunk(); render(); });
    root.querySelector('#do-clean').addEventListener('click', () => runClean([...selected], null));
  }

  function render() {
    const scrollTop = root.scrollTop;
    adv ? renderAdvanced() : renderEasy();
    root.scrollTop = scrollTop;
  }

  render();
  sc.on('junk-progress', () => { if (!adv) return; });
  sc.on('junk-done', render);
  sc.on('clean-progress', render);
  sc.on('clean-done', async (rep) => {
    render();
    await showResult(rep);
    refreshJunk();
  });
  sc.on('running', render);

  if (!store.junk && !store.running.junk) refreshJunk();
  if (params.run) {
    (async () => {
      await waitJunkIdle();
      if (!store.junk) return;
      const ids = presetIds(preset);
      if ((junkBytesFor(ids) || 0) > 0) runClean(ids, preset);
      else toast(t('clean.nothing'), 'info');
    })();
  }
  return () => sc.dispose();
}
