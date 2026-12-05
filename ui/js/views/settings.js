import { api, pickFolder } from '../api.js';
import { store, scope } from '../store.js';
import { t, tn } from '../i18n.js';
import { icon } from '../icons.js';
import { esc, fmtBytes, toast, toggle, segmented, bindSegmented, confirmDialog } from '../util.js';
import { updateSettings, handleError, elevate, refreshJunk } from '../core.js';
import { checkForUpdate, installUpdate } from '../update.js';

const ACCENTS = [
  ['blue', 'var(--c-blue)'], ['indigo', 'var(--c-indigo)'], ['purple', 'var(--c-purple)'], ['pink', 'var(--c-pink)'],
  ['orange', 'var(--c-orange)'], ['green', 'var(--c-green)'], ['teal', 'var(--c-teal)'], ['graphite', 'var(--c-gray)'],
];
const TEMP_AGES = [0, 2, 24, 48, 168, 720];
const TOP_FILES = [500, 1000, 2000, 5000];
const STALE = [180, 365, 730, 1095];
const RETENTION = [7, 14, 30, 90, 365];
const TOOLS = [
  { kind: 'restore_point', label: 'settings.restorePoint', ic: 'shield', admin: true },
  { kind: 'storage_settings', label: 'settings.storageSense', ic: 'drive' },
  { kind: 'disk_cleanup', label: 'settings.diskCleanup', ic: 'broom' },
  { kind: 'dism_cleanup', label: 'settings.dism', ic: 'apps', admin: true, confirm: 'confirm.dism' },
  { kind: 'flush_dns', label: 'settings.flushDns', ic: 'globe' },
  { kind: 'hibernate_off', label: 'settings.hibernateOff', ic: 'moon', admin: true, confirm: 'confirm.hibernate' },
];

function row(label, hint, ctrl, attrs = '') {
  return `<div class="set-row" ${attrs}><div class="sr-text"><div class="sr-label">${esc(label)}</div>${hint ? `<div class="sr-hint">${esc(hint)}</div>` : ''}</div><div class="sr-ctrl">${ctrl}</div></div>`;
}
function group(title, ic, body, extra = '') {
  return `<div><div class="row" style="margin:0 4px 8px;gap:8px"><span class="muted">${icon(ic, 15)}</span><b style="font-size:13px;letter-spacing:.01em">${esc(title)}</b><div class="grow"></div>${extra}</div>
    <div class="set-group glass">${body}</div></div>`;
}
function select(id, opts, value) {
  return `<select class="select" id="${id}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(value) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
}

export function mount(root) {
  const sc = scope();

  function render() {
    const s = store.settings;
    const adv = s.mode === 'advanced';
    const sys = store.system;
    const ageLabel = (h) => (h === 0 ? '0' : h < 24 ? `${h} ${t('settings.hours')}` : h === 24 ? `1 ${t('settings.day')}` : `${h / 24} ${t('settings.days')}`);

    const appearance = group(t('settings.appearance'), 'sparkle', [
      row(t('settings.theme'), '', segmented('theme', [{ value: 'system', label: t('settings.themes.system'), icon: 'pc' }, { value: 'light', label: t('settings.themes.light'), icon: 'sun' }, { value: 'dark', label: t('settings.themes.dark'), icon: 'moon' }], s.theme, 'sm')),
      row(t('settings.accent'), '', `<div class="swatches">${ACCENTS.map(([id, c]) => `<button class="swatch ${s.accent === id ? 'on' : ''}" data-accent="${id}" style="background:${c};--swc:${c}" title="${id}"></button>`).join('')}</div>`),
      row(t('settings.material'), '', segmented('material', ['acrylic', 'mica', 'none'].map((m) => ({ value: m, label: t('settings.materials.' + m) })), s.material, 'sm')),
      row(t('settings.controls'), '', segmented('wc', [{ value: 'mac', label: 'macOS' }, { value: 'windows', label: 'Windows' }], s.windowControls, 'sm')),
      row(t('settings.language'), '', segmented('lang', [{ value: 'sr', label: 'Srpski' }, { value: 'en', label: 'English' }], s.language, 'sm')),
      row(t('settings.motion'), '', toggle(s.reduceMotion, 'data-k="motion"')),
    ].join(''));

    const cleaning = group(t('settings.cleaning'), 'broom', [
      row(t('settings.defaultPreset'), '', select('def-preset', store.presets.map((p) => [p.id, tn('presets.' + p.id, 0)]), s.cleaning.defaultPreset)),
      row(t('settings.recycle'), t('settings.recycleHint'), toggle(s.cleaning.useRecycleBin, 'data-k="recycle"')),
      row(t('settings.confirm'), '', toggle(s.cleaning.confirmBeforeDelete, 'data-k="confirm"')),
      adv ? row(t('settings.tempAge'), '', select('temp-age', TEMP_AGES.map((h) => [h, ageLabel(h)]), s.cleaning.tempMinAgeHours)) : '',
      adv ? row(t('settings.dryRun'), '', toggle(s.cleaning.dryRun, 'data-k="dry"')) : '',
    ].join(''));

    const analysis = group(t('settings.analysis'), 'lens', [
      row(t('settings.skipCloud'), '', toggle(s.scan.skipCloudPlaceholders, 'data-k="cloud"')),
      adv ? row(t('settings.topFiles'), '', select('top-files', TOP_FILES.map((n) => [n, String(n)]), s.scan.topFiles)) : '',
      adv ? row(t('settings.stale'), '', select('stale', STALE.map((d) => [d, `${d} ${t('settings.days')}`]), s.scan.staleDays)) : '',
    ].join(''));

    const exclusions = adv ? group(t('settings.exclusions'), 'lock', `<div style="padding:12px 18px">
      <div class="sr-hint" style="margin-bottom:6px">${esc(t('settings.exclusionsHint'))}</div>
      <div class="list-edit">${s.exclusions.map((e, i) => `<div class="le-row">${icon('folder', 14)}<span class="grow ellipsis">${esc(e)}</span><button class="icon-btn danger" data-rm-ex="${i}">${icon('x', 14)}</button></div>`).join('')}</div>
      <button class="btn btn-secondary btn-sm" id="add-ex" style="margin-top:10px">${icon('plus', 14)}${esc(t('settings.addFolder'))}</button></div>`) : '';

    const rules = adv ? group(t('settings.rules'), 'filter', `<div style="padding:12px 18px">
      <div class="sr-hint" style="margin-bottom:6px">${esc(t('settings.rulesHint'))}</div>
      <div class="list-edit">${s.customRules.map((r, i) => `<div class="le-row">
        ${toggle(r.enabled, `data-rule-on="${i}"`)}
        <div class="grow" style="min-width:0"><b>${esc(r.name)}</b><div class="faint ellipsis">${esc(r.path)}\\${esc(r.pattern || '*')}${r.recursive ? ' · ↳' : ''}${r.minAgeDays ? ` · > ${r.minAgeDays} ${esc(t('settings.days'))}` : ''}</div></div>
        <button class="icon-btn danger" data-rm-rule="${i}">${icon('trash', 14)}</button></div>`).join('')}</div>
      <div class="rule-form">
        <input class="input" id="r-name" placeholder="${esc(t('settings.ruleName'))}">
        <div class="row" style="gap:6px"><input class="input grow" id="r-path" placeholder="${esc(t('settings.rulePath'))}"><button class="btn btn-secondary btn-sm" id="r-pick">${icon('folder', 14)}</button></div>
        <div class="rf2">
          <input class="input grow" id="r-pattern" placeholder="${esc(t('settings.rulePattern'))}">
          <input class="input" id="r-age" type="number" min="0" style="width:150px" placeholder="${esc(t('settings.ruleAge'))}" title="${esc(t('settings.ruleAge'))}">
          <label class="row" style="gap:6px;font-size:12.5px;white-space:nowrap"><input type="checkbox" class="check" id="r-rec" checked>${esc(t('settings.ruleRecursive'))}</label>
          <button class="btn btn-primary btn-sm" id="r-add">${icon('plus', 14)}${esc(t('settings.addRule'))}</button>
        </div>
      </div></div>`) : '';

    const logs = group(t('settings.logs'), 'logs', [
      row(t('settings.logLevel'), '', select('log-level', ['error', 'warn', 'info', 'debug'].map((l) => [l, t('logs.levels.' + l)]), s.logLevel)),
      row(t('settings.retention'), '', select('retention', RETENTION.map((d) => [d, `${d} ${t('settings.days')}`]), s.logRetentionDays)),
    ].join(''));

    const tools = group(t('settings.tools'), 'bolt', `<div style="padding:14px 18px;display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px">
      ${TOOLS.map((x) => `<button class="btn btn-secondary" data-tool="${x.kind}" style="justify-content:flex-start">${icon(x.ic, 15)}<span class="grow" style="text-align:left">${esc(t(x.label))}</span>${x.admin && !sys.admin ? `<span class="faint" title="${esc(t('settings.adminOnly'))}">${icon('lock', 13)}</span>` : ''}</button>`).join('')}
      <button class="btn btn-secondary" data-tool="empty_recycle_bin" style="justify-content:flex-start">${icon('trash', 15)}<span class="grow" style="text-align:left">${esc(t('insights.i.recycle_bin.2'))}${store.recycle?.bytes ? ` · ${fmtBytes(store.recycle.bytes)}` : ''}</span></button>
    </div>`);

    const about = group(t('settings.about'), 'info', [
      row('Lumina', t('app.tagline'), `<span class="badge badge-accent">${esc(t('settings.version'))} ${esc(sys.version)}</span>`),
      row(t('settings.credits'), t('settings.creditsSub'), `<span class="badge">${icon('heart', 13)} Trowee</span>`),
      row(t('update.row'), t('update.rowSub'), store.update?.available
        ? `<button class="btn btn-primary btn-sm" id="upd-go">${icon('installer', 14)}${esc(t('update.now', { v: store.update.version }))}</button>`
        : `<button class="btn btn-secondary btn-sm" id="upd-check">${icon('refresh', 14)}${esc(t('update.check'))}</button>`),
      row(t('settings.dataDir'), sys.dataDir, `<button class="btn btn-secondary btn-sm" id="open-data">${icon('folder', 14)}${esc(t('common.open'))}</button>`),
      row(sys.admin ? t('common.admin') : t('common.runAsAdmin'), sys.computer, sys.admin ? icon('check', 16) : `<button class="btn btn-secondary btn-sm" id="elevate">${icon('shield', 14)}${esc(t('common.runAsAdmin'))}</button>`),
      row(t('settings.reset'), '', `<button class="btn btn-danger btn-sm" id="reset">${icon('refresh', 14)}${esc(t('settings.reset'))}</button>`),
    ].join(''));

    root.innerHTML = `<div class="stack" style="max-width:860px;margin:0 auto">${appearance}${cleaning}${analysis}${exclusions}${rules}${logs}${tools}${about}</div>`;
    bind();
  }

  function bind() {
    const q = (s) => root.querySelector(s);
    const tg = (k, fn) => q(`[data-k="${k}"] input`)?.addEventListener('change', (e) => updateSettings((s) => fn(s, e.target.checked)));
    const sel = (id, fn) => q('#' + id)?.addEventListener('change', (e) => updateSettings((s) => fn(s, e.target.value)));

    bindSegmented(root, 'theme', (v) => updateSettings((s) => { s.theme = v; }));
    bindSegmented(root, 'material', (v) => updateSettings((s) => { s.material = v; }));
    bindSegmented(root, 'wc', (v) => updateSettings((s) => { s.windowControls = v; }));
    bindSegmented(root, 'lang', (v) => updateSettings((s) => { s.language = v; }));
    root.querySelectorAll('[data-accent]').forEach((b) => b.addEventListener('click', () => {
      root.querySelectorAll('[data-accent]').forEach((x) => x.classList.toggle('on', x === b));
      updateSettings((s) => { s.accent = b.dataset.accent; });
    }));
    tg('motion', (s, v) => { s.reduceMotion = v; });
    tg('recycle', (s, v) => { s.cleaning.useRecycleBin = v; });
    tg('confirm', (s, v) => { s.cleaning.confirmBeforeDelete = v; });
    tg('dry', (s, v) => { s.cleaning.dryRun = v; });
    tg('cloud', (s, v) => { s.scan.skipCloudPlaceholders = v; });
    sel('def-preset', (s, v) => { s.cleaning.defaultPreset = v; });
    sel('temp-age', (s, v) => { s.cleaning.tempMinAgeHours = Number(v); });
    sel('top-files', (s, v) => { s.scan.topFiles = Number(v); });
    sel('stale', (s, v) => { s.scan.staleDays = Number(v); });
    sel('log-level', (s, v) => { s.logLevel = v; });
    sel('retention', (s, v) => { s.logRetentionDays = Number(v); });

    // exclusions
    root.querySelectorAll('[data-rm-ex]').forEach((b) => b.addEventListener('click', async () => {
      await updateSettings((s) => { s.exclusions.splice(Number(b.dataset.rmEx), 1); });
      render();
    }));
    q('#add-ex')?.addEventListener('click', async () => {
      const f = await pickFolder();
      if (!f || store.settings.exclusions.some((e) => e.toLowerCase() === f.toLowerCase())) return;
      await updateSettings((s) => { s.exclusions.push(f); });
      render();
    });

    // custom rules
    const rulesChanged = async () => {
      try {
        const b = await api.bootstrap();
        store.categories = b.categories;
        refreshJunk();
      } catch (e) { console.error(e); }
      render();
    };
    root.querySelectorAll('[data-rule-on]').forEach((l) => l.querySelector('input').addEventListener('change', async (e) => {
      await updateSettings((s) => { s.customRules[Number(l.dataset.ruleOn)].enabled = e.target.checked; });
      rulesChanged();
    }));
    root.querySelectorAll('[data-rm-rule]').forEach((b) => b.addEventListener('click', async () => {
      await updateSettings((s) => { s.customRules.splice(Number(b.dataset.rmRule), 1); });
      rulesChanged();
    }));
    q('#r-pick')?.addEventListener('click', async () => { const f = await pickFolder(); if (f) q('#r-path').value = f; });
    q('#r-add')?.addEventListener('click', async () => {
      const name = q('#r-name').value.trim();
      const path = q('#r-path').value.trim();
      if (!name || !path) { toast(`${t('settings.ruleName')} / ${t('settings.rulePath')}`, 'warn'); return; }
      const rule = {
        id: 'r' + Date.now().toString(36), name, path,
        pattern: q('#r-pattern').value.trim() || '*',
        minAgeDays: Math.max(0, Number(q('#r-age').value) || 0),
        recursive: q('#r-rec').checked, enabled: true,
      };
      await updateSettings((s) => { s.customRules.push(rule); });
      rulesChanged();
    });

    // tools
    root.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', async () => {
      const kind = b.dataset.tool;
      const def = TOOLS.find((x) => x.kind === kind);
      if (def?.admin && !store.system.admin) {
        if (await confirmDialog(t('toast.needsAdmin'), t('insights.i.denied.1'), t('common.runAsAdmin'), false)) elevate();
        return;
      }
      if (kind === 'empty_recycle_bin' && !(await confirmDialog(t('confirm.emptyBin', { bytes: fmtBytes(store.recycle?.bytes || 0) }), t('confirm.permanentBody')))) return;
      if (def?.confirm && !(await confirmDialog(t(def.confirm), '', t('common.yes'), false))) return;
      try {
        store.running.action = true;
        await api.action(kind);
        toast(t('common.working'), 'info', 1800);
      } catch (e) { store.running.action = false; handleError(e); }
    }));

    q('#open-data')?.addEventListener('click', () => api.open(store.system.dataDir));
    q('#upd-go')?.addEventListener('click', () => installUpdate());
    q('#upd-check')?.addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      const info = await checkForUpdate({ silent: false });
      if (info?.available) render(); else if (e.currentTarget) e.currentTarget.disabled = false;
    });
    q('#elevate')?.addEventListener('click', () => elevate());
    q('#reset')?.addEventListener('click', async () => {
      if (!(await confirmDialog(t('confirm.reset'), '', t('settings.reset')))) return;
      try {
        const fresh = await api.resetSettings();
        await updateSettings((n) => { Object.assign(n, fresh, { onboarded: true }); });
        toast(t('settings.saved'), 'ok');
        render();
      } catch (e) { handleError(e); }
    });
  }

  render();
  sc.on('relayout', () => {});
  sc.on('action-done', () => { if (store.recycle) api.recycleInfo().then((r) => { store.recycle = { bytes: r.bytes, items: r.items }; }).catch(() => {}); });
  return () => sc.dispose();
}
