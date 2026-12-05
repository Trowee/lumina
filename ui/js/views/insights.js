import { api } from '../api.js';
import { store, scope } from '../store.js';
import { t, tn } from '../i18n.js';
import { icon, KIND_ICON } from '../icons.js';
import { esc, fmtBytes, fmtNum, fmtPct, fmtAgo, basename, dirname, modal, confirmDialog, toast, kindColor } from '../util.js';
import { nav, elevate, handleError, errText } from '../core.js';

const LOOK = {
  low_space: ['drive', 'var(--c-red)', 'var(--c-orange)'],
  junk: ['broom', 'var(--accent-3)', 'var(--accent)'],
  recycle_bin: ['trash', 'var(--c-teal)', 'var(--c-cyan)'],
  hiberfil: ['moon', 'var(--c-indigo)', 'var(--c-purple)'],
  pagefile: ['gauge', 'var(--c-indigo)', 'var(--c-blue)'],
  windows_old: ['pc', 'var(--c-orange)', 'var(--c-yellow)'],
  winsxs: ['apps', 'var(--c-purple)', 'var(--c-indigo)'],
  memory_dmp: ['warn', 'var(--c-red)', 'var(--c-pink)'],
  downloads: ['export', 'var(--c-cyan)', 'var(--c-blue)'],
  videos: ['video', 'var(--c-pink)', 'var(--c-red)'],
  disk_images: ['diskimage', 'var(--c-indigo)', 'var(--c-blue)'],
  archives: ['archive', 'var(--c-brown)', 'var(--c-orange)'],
  games: ['game', 'var(--c-green)', 'var(--c-teal)'],
  dev: ['dev', 'var(--c-mint)', 'var(--c-teal)'],
  huge_files: ['large', 'var(--c-orange)', 'var(--c-red)'],
  stale: ['clock', 'var(--c-yellow)', 'var(--c-orange)'],
  cloud: ['cloud', 'var(--c-blue)', 'var(--c-cyan)'],
  denied: ['lock', 'var(--c-orange)', 'var(--c-yellow)'],
  dupes: ['dupes', 'var(--c-purple)', 'var(--c-pink)'],
  no_scan: ['lens', 'var(--accent-3)', 'var(--accent)'],
};

function params(i) {
  return {
    bytes: fmtBytes(i.bytes), count: fmtNum(i.count), path: i.path || '',
    pct: (i.count / 10).toLocaleString(undefined, { maximumFractionDigits: 1 }), count2: fmtBytes(i.count),
  };
}

export function insightHtml(i, n) {
  const [ic, c1, c2] = LOOK[i.id] || ['info', 'var(--c-gray)', 'var(--c-gray)'];
  const key = `insights.i.${i.id}`;
  const p = params(i);
  const label = i.action ? tn(key, 2, p) : '';
  const locked = i.admin && !store.system.admin;
  return `<div class="insight glass" data-n="${n}">
    <div class="icon-tile" style="--t1:${c1};--t2:${c2}">${icon(ic, 18)}</div>
    <div style="min-width:0"><div class="in-title">${esc(tn(key, 0, p))}</div><div class="in-body">${esc(tn(key, 1, p))}</div></div>
    ${label ? `<button class="btn ${i.severity === 'warn' ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="${n}">${locked ? icon('shield', 14) : ''}${esc(label)}</button>` : '<span></span>'}
  </div>`;
}

/** Shared handler for insight actions (also used by Overview). */
export async function runInsightAction(i, after) {
  const a = i.action || '';
  const sysAction = async (kind, confirmText) => {
    if (confirmText && !(await confirmDialog(confirmText, '', t('common.yes'), false))) return;
    try {
      store.running.action = true;
      await api.action(kind);
      toast(t('common.working'), 'info', 1800);
    } catch (e) {
      store.running.action = false;
      if (String(e).includes('needs_admin')) {
        const ok = await confirmDialog(t('toast.needsAdmin'), t('insights.i.denied.1'), t('common.runAsAdmin'), false);
        if (ok) elevate();
      } else handleError(e);
    }
  };
  if (a === 'clean') nav.go('clean');
  else if (a === 'empty_recycle_bin') sysAction('empty_recycle_bin', t('confirm.emptyBin', { bytes: fmtBytes(i.bytes) }));
  else if (a === 'hibernate_off') sysAction('hibernate_off', t('confirm.hibernate'));
  else if (a === 'dism_cleanup') sysAction('dism_cleanup', t('confirm.dism'));
  else if (a === 'disk_cleanup') sysAction('disk_cleanup');
  else if (a === 'pagefile_settings') pagefileGuide();
  else if (a.startsWith('lens:')) nav.go('lens', { path: a.slice(5) });
  else if (a.startsWith('large:')) nav.go('large', { kind: a.slice(6) });
  else if (a === 'dev') devModal(after);
  else if (a === 'elevate') elevate();
  else if (a === 'dupes') nav.go('dupes');
  else if (a === 'scan') nav.go('lens', { start: true });
}

/** Step-by-step guide, then opens Windows' Performance Options (Virtual memory). */
export async function pagefileGuide() {
  const steps = t('del.pfSteps');
  const ok = await modal({
    title: t('del.pfTitle'),
    html: `<ol style="margin:0 0 12px;padding-left:20px;line-height:1.55">${steps.map((s) => `<li style="margin-bottom:6px">${esc(s)}</li>`).join('')}</ol>
      <div class="row" style="gap:8px;color:var(--c-orange);font-size:12.5px">${icon('warn', 15)}<span>${esc(t('del.pfNote'))}</span></div>`,
    buttons: [{ label: t('common.cancel'), value: false }, { label: t('del.pfOpen'), value: true, kind: 'btn-primary' }],
  });
  if (ok) api.action('pagefile_settings').catch(handleError);
}

async function devModal(after) {
  const dirs = [...(store.scanSummary?.devDirs || [])].sort((a, b) => b.size - a.size);
  if (!dirs.length) return;
  const sel = new Set(dirs.filter((d) => d.newest && d.newest * 1000 < Date.now() - 90 * 86400000).map((d) => d.path));
  const html = `<p class="muted" style="margin:0 0 12px">${esc(t('insights.devBody'))}</p>
    <div style="max-height:46vh;overflow:auto;margin:0 -6px">${dirs.map((d) => `<div class="dg-file" style="grid-template-columns:22px minmax(0,1fr) 110px 90px">
      <input type="checkbox" class="check" data-p="${esc(d.path)}" ${sel.has(d.path) ? 'checked' : ''}>
      <div style="min-width:0"><div class="ellipsis" style="font-weight:600">${esc(basename(dirname(d.path)))} <span class="badge badge-accent">${esc(t('dev.' + d.kind))}</span></div><div class="ellipsis faint" style="font-size:11.5px">${esc(d.path)}</div></div>
      <span class="muted" style="font-size:12px">${d.newest ? esc(fmtAgo(d.newest * 1000)) : ''}</span>
      <b class="num" style="text-align:right">${fmtBytes(d.size)}</b></div>`).join('')}</div>
    <div class="row" style="margin-top:12px"><b id="dev-sum" class="grow"></b></div>`;
  const sum = (m) => { let b = 0; dirs.forEach((d) => { if (sel.has(d.path)) b += d.size; }); m.querySelector('#dev-sum').textContent = t('large.selection', { n: sel.size, bytes: fmtBytes(b) }); return b; };
  const ok = await modal({
    title: t('insights.devTitle'), html, wide: true,
    buttons: [{ label: t('common.cancel'), value: false }, { label: t('common.recycle'), value: true, kind: 'btn-danger' }],
    onMount: (m) => {
      sum(m);
      m.querySelectorAll('[data-p]').forEach((c) => c.addEventListener('change', () => { if (c.checked) sel.add(c.dataset.p); else sel.delete(c.dataset.p); sum(m); }));
    },
  });
  if (!ok || !sel.size) return;
  try {
    const rep = await api.deleteItems([...sel], true, 'dev');
    if (rep.ok) toast(t('toast.deleted', { n: rep.ok, bytes: fmtBytes(rep.freed) }), 'ok');
    if (rep.failed) toast(`${t('toast.failed', { n: rep.failed })}: ${rep.outcomes.find((o) => !o.ok)?.error || ''}`, 'error', 6000);
    store.scanSummary = await api.scanSummary();
    after?.();
  } catch (e) { handleError(e); }
}

export function mount(root) {
  const sc = scope();
  let data = null;

  function kindsCard(s) {
    const kinds = (s.kinds || []).filter((k) => k.bytes > 0).sort((a, b) => b.bytes - a.bytes);
    const total = Math.max(1, kinds.reduce((a, k) => a + k.bytes, 0));
    return `<div class="card glass">
      <div class="card-head"><div class="grow"><div class="card-title">${esc(t('insights.whatTakes'))}</div>
        <div class="card-sub" style="margin:0">${esc(t('insights.analyzed', { bytes: fmtBytes(s.bytes) }))} · ${fmtNum(s.files)} ${esc(t('common.files'))} · ${esc(fmtAgo(s.started))}</div></div>
        <button class="btn btn-secondary btn-sm" id="rescan">${icon('refresh', 14)}${esc(t('common.rescan'))}</button></div>
      <div class="kind-bar">${kinds.map((k) => `<i style="flex-grow:${k.bytes / total};background:${kindColor(k.kind)}" title="${esc(t('kinds.' + k.kind))} · ${fmtBytes(k.bytes)}"></i>`).join('')}</div>
      <div class="kind-legend">${kinds.map((k) => `<button class="kl" data-kind="${k.kind}" style="border:none;text-align:left">
        <span class="kl-ic" style="background:${kindColor(k.kind)}">${icon(KIND_ICON[k.kind], 15)}</span>
        <span style="min-width:0"><div class="kl-n ellipsis">${esc(t('kinds.' + k.kind))} · ${fmtPct(k.bytes / total)}</div><div class="kl-v num">${fmtBytes(k.bytes)}</div></span></button>`).join('')}</div>
    </div>`;
  }

  function consumersCard(s) {
    const list = (s.consumers || []).slice(0, 14);
    const max = Math.max(1, ...list.map((c) => c.size));
    return `<div class="card glass">
      <div class="card-title">${icon('folder', 16)}${esc(t('insights.consumers'))}</div>
      <div class="card-sub">${esc(t('lens.title'))}</div>
      ${list.map((c, n) => `<div class="consumer" data-c="${n}">
        <div style="min-width:0"><div class="cn-name ellipsis">${esc(basename(c.path) || c.path)}</div><div class="cn-path ellipsis">${esc(c.path)}</div>
          <div class="bar" style="height:4px;margin-top:6px"><i style="width:${(c.size / max) * 100}%"></i></div></div>
        <b class="num" style="text-align:right">${fmtBytes(c.size)}</b></div>`).join('') || `<p class="muted">${esc(t('large.empty'))}</p>`}
    </div>`;
  }

  function render() {
    const s = store.scanSummary;
    const ins = data?.insights || [];
    const recs = `<div class="card glass">
      <div class="card-title">${icon('sparkle', 16)}${esc(t('insights.recommendations'))}</div>
      <div class="card-sub">${esc(t('insights.title'))}</div>
      <div id="ins">${data ? ins.map((i, n) => insightHtml(i, n)).join('') : `<div class="bar indet"><i></i></div>`}</div>
    </div>`;
    root.innerHTML = s
      ? `<div class="stack">${kindsCard(s)}<div class="grid g2" style="align-items:start">${recs}${consumersCard(s)}</div></div>`
      : `<div class="stack">${recs}</div>`;
    root.querySelector('#rescan')?.addEventListener('click', () => nav.go('lens', { start: true }));
    root.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => nav.go('large', { kind: b.dataset.kind })));
    root.querySelectorAll('[data-c]').forEach((r) => r.addEventListener('click', () => {
      const c = s.consumers[Number(r.dataset.c)];
      nav.go('lens', { idx: c.idx });
    }));
    root.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => runInsightAction(ins[Number(b.dataset.act)], load)));
  }

  async function load() {
    try {
      data = await api.insights();
    } catch (e) { toast(errText(e), 'error'); data = { insights: [] }; }
    render();
  }

  render();
  load();
  sc.on('scan-done', load);
  sc.on('scan-loaded', load);
  sc.on('junk-done', load);
  sc.on('action-done', load);
  return () => sc.dispose();
}
