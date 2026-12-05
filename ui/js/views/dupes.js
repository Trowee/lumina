import { api, pickFolder } from '../api.js';
import { store, scope } from '../store.js';
import { t } from '../i18n.js';
import { icon, KIND_ICON } from '../icons.js';
import { esc, fmtBytes, fmtNum, fmtDate, fmtDuration, basename, dirname, confirmDialog, toast, kindColor } from '../util.js';
import { updateSettings, handleError } from '../core.js';

const MIN_KB = [64, 512, 1024, 10240, 102400];
const EXT_KIND = {
  video: /\.(mp4|mkv|mov|avi|wmv|webm|m4v|flv|mts|m2ts|3gp)$/i,
  image: /\.(jpe?g|png|gif|bmp|webp|heic|heif|tiff?|raw|cr2|nef|arw|dng|psd)$/i,
  audio: /\.(mp3|flac|wav|m4a|aac|ogg|wma|opus)$/i,
  archive: /\.(zip|rar|7z|tar|gz|bz2|xz|cab)$/i,
  diskimage: /\.(iso|img|vhdx?|vmdk|wim|esd)$/i,
  installer: /\.(msi|msix|appx|exe)$/i,
  document: /\.(pdf|docx?|xlsx?|pptx?|txt|odt|epub)$/i,
};
const kindOf = (p) => Object.keys(EXT_KIND).find((k) => EXT_KIND[k].test(p)) || 'other';

export function mount(root) {
  const sc = scope();
  let roots = store.dupeRoots || null;
  const del = new Set(); // paths marked for deletion
  let shownGroups = 80;

  async function ensureRoots() {
    if (!roots) {
      roots = await api.dupeRoots().catch(() => []);
      store.dupeRoots = roots;
    }
  }

  function setup() {
    const minKb = store.settings.scan.dupesMinSizeKb || 1024;
    return `<div class="card glass">
      <div class="card-head"><div class="icon-tile" style="--t1:var(--c-purple);--t2:var(--c-pink)">${icon('dupes', 19)}</div>
        <div class="grow"><div class="card-title">${esc(t('dupes.title'))}</div><div class="card-sub" style="margin:0">${esc(t('dupes.intro'))}</div></div></div>
      <div class="sr-label" style="font-weight:600;margin:6px 0 8px">${esc(t('dupes.folders'))}</div>
      <div class="row wrap" id="roots" style="gap:8px">
        ${roots.map((r, i) => `<span class="chip">${icon('folder', 14)}<span class="ellipsis" style="max-width:320px">${esc(r)}</span><button class="icon-btn x" data-rm="${i}" style="width:22px;height:22px">${icon('x', 12)}</button></span>`).join('')}
        <button class="chip" id="add-root">${icon('plus', 14)}${esc(t('dupes.addFolder'))}</button>
      </div>
      <div class="sep"></div>
      <div class="row" style="gap:14px">
        <span class="muted" style="font-weight:600">${esc(t('dupes.minSize'))}</span>
        <select class="select" id="min-kb">${MIN_KB.map((k) => `<option value="${k}" ${k === minKb ? 'selected' : ''}>${fmtBytes(k * 1024, 0)}</option>`).join('')}</select>
        <div class="grow"></div>
        <button class="btn btn-primary btn-lg" id="find" ${roots.length && !store.running.dupes ? '' : 'disabled'}>${icon('search', 17)}${esc(t('dupes.find'))}</button>
      </div>
    </div>`;
  }

  function bindSetup() {
    root.querySelectorAll('[data-rm]').forEach((b) => b.addEventListener('click', () => { roots.splice(Number(b.dataset.rm), 1); render(); }));
    root.querySelector('#add-root')?.addEventListener('click', async () => {
      const f = await pickFolder();
      if (f && !roots.some((r) => r.toLowerCase() === f.toLowerCase())) { roots.push(f); render(); }
    });
    root.querySelector('#min-kb')?.addEventListener('change', (e) => updateSettings((s) => { s.scan.dupesMinSizeKb = Number(e.target.value); }));
    root.querySelector('#find')?.addEventListener('click', start);
  }

  async function start() {
    const minKb = Number(root.querySelector('#min-kb')?.value || 1024);
    try {
      store.running.dupes = true;
      store.dupesProgress = { phase: 0, files: 0, candidates: 0, hashed: 0, hashedBytes: 0 };
      store.dupes = null;
      del.clear();
      render();
      await api.dupesStart(roots, minKb);
    } catch (e) {
      store.running.dupes = false;
      render();
      handleError(e);
    }
  }

  function progress() {
    const p = store.dupesProgress || { phase: 0 };
    const steps = [t('dupes.phase0'), t('dupes.phase1'), t('dupes.phase2')];
    return `<div class="card glass">
      <div class="steps">${steps.map((s, i) => `<div class="step ${p.phase === i ? 'active' : p.phase > i ? 'done' : ''}"><span class="sn">${p.phase > i ? icon('check', 13) : i + 1}</span>${esc(s)}</div>`).join('')}</div>
      <div class="bar indet" style="height:8px"><i></i></div>
      <div class="kpis">
        <div class="kpi"><div class="k">${esc(t('common.files'))}</div><div class="v" id="d-files">${fmtNum(p.files)}</div></div>
        <div class="kpi"><div class="k">${esc(t('dupes.compared'))}</div><div class="v" id="d-hashed">${fmtNum(p.hashed)}</div></div>
        <div class="kpi"><div class="k">BLAKE3</div><div class="v" id="d-bytes">${fmtBytes(p.hashedBytes)}</div></div>
      </div>
      <button class="btn btn-secondary" id="cancel">${icon('stop', 14)}${esc(t('common.cancel'))}</button>
    </div>`;
  }

  function updateProgress(p) {
    const q = (s) => root.querySelector(s);
    if (!q('#d-files')) { render(); return; }
    q('#d-files').textContent = fmtNum(p.files);
    q('#d-hashed').textContent = fmtNum(p.hashed);
    q('#d-bytes').textContent = fmtBytes(p.hashedBytes);
    root.querySelectorAll('.step').forEach((s, i) => {
      s.classList.toggle('active', p.phase === i);
      s.classList.toggle('done', p.phase > i);
      s.querySelector('.sn').innerHTML = p.phase > i ? icon('check', 13) : String(i + 1);
    });
  }

  function autoSelect(mode) {
    del.clear();
    for (const g of store.dupes.groups) {
      const sorted = [...g.files].sort((a, b) => (mode === 'newest' ? b.modified - a.modified : a.modified - b.modified));
      sorted.slice(1).forEach((f) => del.add(f.path));
    }
    renderGroups();
  }

  function delBytes() {
    let b = 0;
    for (const g of store.dupes?.groups || []) {
      const n = g.files.filter((f) => del.has(f.path)).length;
      b += n * g.size;
    }
    return b;
  }

  function results() {
    const d = store.dupes;
    if (!d.groups.length) {
      return `<div class="card glass empty"><div class="e-art" style="display:grid;place-items:center"><div class="icon-tile lg" style="width:96px;height:96px;border-radius:28px;--t1:var(--c-green);--t2:var(--c-teal)">${icon('check', 46)}</div></div>
        <h2>${esc(t('dupes.none'))}</h2><p>${fmtNum(d.scanned)} ${esc(t('common.files'))} · ${fmtDuration(d.durationMs)}</p></div>`;
    }
    return `<div class="card glass" style="margin-top:14px">
        <div class="card-head">
          <div class="grow"><div class="card-title">${esc(t('dupes.summary', { groups: fmtNum(d.groups.length), bytes: fmtBytes(d.wasted) }))}</div>
          <div class="card-sub" style="margin:0">${fmtNum(d.scanned)} ${esc(t('common.files'))} · ${fmtBytes(d.hashedBytes)} BLAKE3 · ${fmtDuration(d.durationMs)}</div></div>
          <button class="btn btn-secondary btn-sm" id="keep-new">${esc(t('dupes.keepNewest'))}</button>
          <button class="btn btn-secondary btn-sm" id="keep-old">${esc(t('dupes.keepOldest'))}</button>
          <button class="btn btn-ghost btn-sm" id="sel-none">${esc(t('common.none'))}</button>
        </div>
        <div id="groups"></div>
      </div>
      <div class="action-bar glass-strong" id="dbar">
        <div class="grow"><div class="ab-title" id="d-sel"></div><div class="ab-sub">${esc(store.settings.cleaning.useRecycleBin ? t('confirm.recycleBody') : t('confirm.permanentBody'))}</div></div>
        <button class="btn btn-danger btn-lg" id="d-del">${icon('trash', 16)}<span id="d-del-l"></span></button>
      </div>`;
  }

  function renderGroups() {
    const el = root.querySelector('#groups');
    if (!el) return;
    const groups = store.dupes.groups;
    el.innerHTML = groups.slice(0, shownGroups).map((g, gi) => {
      const kind = kindOf(g.files[0].path);
      const keepers = g.files.filter((f) => !del.has(f.path)).length;
      return `<div class="dupe-group glass" data-g="${gi}">
        <div class="dg-head">
          <div class="kind-dot" style="background:${kindColor(kind)};width:30px;height:30px;border-radius:9px">${icon(KIND_ICON[kind], 15)}</div>
          <div class="grow" style="min-width:0"><div class="ellipsis" style="font-weight:650">${esc(basename(g.files[0].path))}</div>
            <div class="faint" style="font-size:12px">${esc(t('dupes.copies', { n: g.files.length }))} · ${fmtBytes(g.size)} · <span title="BLAKE3">${esc(g.hash.slice(0, 12))}</span></div></div>
          <span class="badge badge-moderate">${fmtBytes(g.wasted)} ${esc(t('dupes.wasted'))}</span>
        </div>
        ${g.files.map((f) => `<div class="dg-file">
          <input type="checkbox" class="check" data-p="${esc(f.path)}" ${del.has(f.path) ? 'checked' : ''} ${!del.has(f.path) && keepers <= 1 ? 'disabled title="' + esc(t('dupes.keep')) + '"' : ''}>
          <div style="min-width:0"><div class="ellipsis" title="${esc(f.path)}">${esc(dirname(f.path))}</div>${!del.has(f.path) ? `<span class="badge badge-safe" style="margin-top:2px">${esc(t('dupes.keep'))}</span>` : ''}</div>
          <span class="muted">${esc(fmtDate(f.modified * 1000))}</span>
          <button class="icon-btn" data-reveal="${esc(f.path)}">${icon('reveal', 15)}</button>
        </div>`).join('')}
      </div>`;
    }).join('') + (groups.length > shownGroups ? `<div style="text-align:center;padding:12px"><button class="btn btn-secondary btn-sm" id="more">${esc(t('common.showMore'))} (${fmtNum(groups.length - shownGroups)})</button></div>` : '');
    el.querySelectorAll('[data-p]').forEach((c) => c.addEventListener('change', () => {
      if (c.checked) del.add(c.dataset.p); else del.delete(c.dataset.p);
      renderGroups();
    }));
    el.querySelectorAll('[data-reveal]').forEach((b) => b.addEventListener('click', () => api.reveal(b.dataset.reveal)));
    el.querySelector('#more')?.addEventListener('click', () => { shownGroups += 120; renderGroups(); });
    const b = delBytes();
    root.querySelector('#d-sel').textContent = t('large.selection', { n: fmtNum(del.size), bytes: fmtBytes(b) });
    root.querySelector('#d-del-l').textContent = t('dupes.deleteSel', { bytes: fmtBytes(b) });
    root.querySelector('#d-del').disabled = !del.size;
  }

  async function deleteSelected() {
    const paths = [...del];
    const recycle = store.settings.cleaning.useRecycleBin;
    const ok = !store.settings.cleaning.confirmBeforeDelete || await confirmDialog(
      t('confirm.deleteTitle', { n: fmtNum(paths.length), bytes: fmtBytes(delBytes()) }),
      recycle ? t('confirm.recycleBody') : t('confirm.permanentBody'),
      recycle ? t('common.recycle') : t('common.deletePermanent'));
    if (!ok) return;
    try {
      const rep = await api.deleteItems(paths, null, 'dupes');
      if (rep.ok) toast(t('toast.deleted', { n: rep.ok, bytes: fmtBytes(rep.freed) }), 'ok');
      if (rep.failed) toast(`${t('toast.failed', { n: rep.failed })}: ${rep.outcomes.find((o) => !o.ok)?.error || ''}`, 'error', 6000);
      if (!rep.dryRun) {
        const gone = new Set(rep.outcomes.filter((o) => o.ok).map((o) => o.path));
        const d = store.dupes;
        d.groups = d.groups.map((g) => {
          const files = g.files.filter((f) => !gone.has(f.path));
          return { ...g, files, wasted: g.size * Math.max(0, files.length - 1) };
        }).filter((g) => g.files.length > 1);
        d.wasted = d.groups.reduce((a, g) => a + g.wasted, 0);
        gone.forEach((p) => del.delete(p));
      }
      render();
    } catch (e) { handleError(e); }
  }

  async function render() {
    await ensureRoots();
    let html = setup();
    if (store.running.dupes) html += `<div style="margin-top:14px">${progress()}</div>`;
    else if (store.dupes && !store.dupes.cancelled) html += results();
    root.innerHTML = html;
    bindSetup();
    root.querySelector('#cancel')?.addEventListener('click', () => api.cancel('dupes'));
    if (!store.running.dupes && store.dupes?.groups?.length) {
      root.querySelector('#keep-new').addEventListener('click', () => autoSelect('newest'));
      root.querySelector('#keep-old').addEventListener('click', () => autoSelect('oldest'));
      root.querySelector('#sel-none').addEventListener('click', () => { del.clear(); renderGroups(); });
      root.querySelector('#d-del').addEventListener('click', deleteSelected);
      renderGroups();
    }
  }

  (async () => {
    if (!store.dupes && !store.running.dupes) store.dupes = await api.dupes().catch(() => null);
    render();
  })();
  sc.on('dupes-progress', updateProgress);
  sc.on('dupes-done', () => {
    del.clear();
    // Pre-select extra copies only when deletions are recoverable (Recycle Bin).
    if (store.dupes?.groups?.length && store.settings.cleaning.useRecycleBin) {
      for (const g of store.dupes.groups) {
        [...g.files].sort((a, b) => b.modified - a.modified).slice(1).forEach((f) => del.add(f.path));
      }
    }
    render();
  });
  return () => sc.dispose();
}
