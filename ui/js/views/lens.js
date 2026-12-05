import { api, pickFolder } from '../api.js';
import { store, scope } from '../store.js';
import { t } from '../i18n.js';
import { icon, KIND_ICON } from '../icons.js';
import { esc, fmtBytes, bytesParts, fmtNum, fmtPct, fmtDate, fmtAgo, fmtDuration, animateValue, confirmDialog, toast, kindColor } from '../util.js';
import { spinnerRing, Sunburst } from '../charts.js';
import { startScan, updateSettings, handleError } from '../core.js';
import { KIND_NAMES_UI } from './large.js';

function joinPath(base, name) {
  if (!base) return name;
  return base.endsWith('\\') ? base + name : `${base}\\${name}`;
}

function defaultRoots() {
  const sys = store.drives.find((d) => d.system) || store.drives[0];
  return sys ? [sys.root] : ['C:\\'];
}

export function mount(root, params) {
  const sc = scope();
  // Highlight what is actually shown: the running scan, else the cached result, else the system drive.
  if (store.running.scan && store.scanRoots) store.lensRoots = store.scanRoots;
  else if (store.scanSummary?.roots?.length) store.lensRoots = store.scanSummary.roots;
  else if (!store.lensRoots) store.lensRoots = defaultRoots();
  if (Array.isArray(params.idx)) store.lensIdx = params.idx;
  let pendingRoots = null; // drive picked while another scan was still running
  let sun = null;
  let showFiles = true;
  let current = null; // last tree response (list)
  let lastFrame = 0;
  let speedSample = { t: performance.now(), files: 0, rate: 0 };

  function rootsLabel(roots) {
    if (!roots?.length) return '';
    if (roots.length > 1) return t('lens.allDrives');
    return roots[0];
  }

  function toolbar() {
    const fixed = store.drives.filter((d) => d.kind === 'fixed' || d.kind === 'removable');
    const r = store.lensRoots;
    const isAll = r.length > 1;
    return `<div class="lens-toolbar">
      ${fixed.map((d) => {
        const used = 1 - d.free / Math.max(1, d.total);
        const on = !isAll && r[0]?.toUpperCase() === d.root.toUpperCase();
        return `<button class="drive-chip ${on ? 'active' : ''}" data-root="${esc(d.root)}">
          <div class="icon-tile sm" style="--t1:var(--c-cyan);--t2:var(--c-blue)">${icon('drive', 15)}</div>
          <div style="text-align:left"><div class="dc-name">${esc(d.root.replace('\\', ''))} ${esc(d.label || '')}</div>
          <div class="dc-sub">${fmtBytes(d.free)} ${esc(t('common.free'))}</div><div class="bar mini"><i style="width:${Math.round(used * 100)}%"></i></div></div></button>`;
      }).join('')}
      ${fixed.length > 1 ? `<button class="drive-chip ${isAll ? 'active' : ''}" data-all="1"><div class="icon-tile sm" style="--t1:var(--c-purple);--t2:var(--c-indigo)">${icon('pc', 15)}</div><div class="dc-name">${esc(t('lens.allDrives'))}</div></button>` : ''}
      <button class="drive-chip ${!isAll && r[0] && !fixed.some((d) => d.root.toUpperCase() === r[0].toUpperCase()) ? 'active' : ''}" data-folder="1">
        <div class="icon-tile sm" style="--t1:var(--c-yellow);--t2:var(--c-orange)">${icon('folder', 15)}</div>
        <div style="text-align:left"><div class="dc-name">${esc(t('lens.pickFolder'))}</div>${!isAll && r[0] && !fixed.some((d) => d.root.toUpperCase() === r[0].toUpperCase()) ? `<div class="dc-sub ellipsis" style="max-width:160px">${esc(r[0])}</div>` : ''}</div></button>
      <div class="grow"></div>
      <button class="btn btn-primary btn-lg" id="scan-btn" ${store.running.scan ? 'disabled' : ''}>${icon('lens', 17)}${esc(store.scanSummary ? t('lens.again') : t('lens.start'))}</button>
    </div>`;
  }

  const sameRoots = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x.toUpperCase() === b[i].toUpperCase());

  /** Picking a drive/folder analyzes it right away; a running scan of something else is replaced. */
  function choose(roots) {
    store.lensRoots = roots;
    if (store.running.scan) {
      if (sameRoots(store.scanRoots, roots)) return;
      pendingRoots = roots;
      api.cancel('scan');
      render();
      return;
    }
    if (store.scanSummary && sameRoots(store.scanSummary.roots, roots)) { render(); return; }
    startScan(roots);
  }

  function bindToolbar() {
    root.querySelectorAll('[data-root]').forEach((b) => b.addEventListener('click', () => choose([b.dataset.root])));
    root.querySelector('[data-all]')?.addEventListener('click', () => choose(store.drives.filter((d) => d.kind === 'fixed').map((d) => d.root)));
    root.querySelector('[data-folder]')?.addEventListener('click', async () => {
      const f = await pickFolder();
      if (f) choose([f]);
    });
    root.querySelector('#scan-btn')?.addEventListener('click', () => startScan(store.lensRoots));
  }

  // ------------------------------------------------------------ empty
  function renderEmpty() {
    root.innerHTML = `${toolbar()}
      <div class="card glass empty">
        <svg class="e-art" viewBox="0 0 140 140">
          <defs><linearGradient id="eg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent-3)"/><stop offset="1" stop-color="var(--accent)"/></linearGradient></defs>
          <circle cx="70" cy="70" r="62" fill="none" stroke="var(--fill-2)" stroke-width="12"/>
          <circle cx="70" cy="70" r="62" fill="none" stroke="url(#eg)" stroke-width="12" stroke-linecap="round" stroke-dasharray="150 400" transform="rotate(-90 70 70)"/>
          <circle cx="70" cy="70" r="44" fill="none" stroke="var(--fill-2)" stroke-width="12"/>
          <circle cx="70" cy="70" r="44" fill="none" stroke="var(--c-purple)" stroke-width="12" stroke-linecap="round" stroke-dasharray="70 400" stroke-dashoffset="-40" transform="rotate(-90 70 70)" opacity=".85"/>
          <circle cx="70" cy="70" r="26" fill="none" stroke="var(--c-pink)" stroke-width="12" stroke-linecap="round" stroke-dasharray="50 400" stroke-dashoffset="-80" transform="rotate(-90 70 70)" opacity=".8"/>
        </svg>
        <h2>${esc(t('lens.emptyTitle'))}</h2>
        <p>${esc(t('lens.emptyBody'))}</p>
        <button class="btn btn-primary btn-xl" id="empty-scan">${icon('lens', 19)}${esc(t('lens.start'))} ${esc(rootsLabel(store.lensRoots))}</button>
      </div>`;
    bindToolbar();
    root.querySelector('#empty-scan').addEventListener('click', () => startScan(store.lensRoots));
  }

  // ------------------------------------------------------------ scanning
  function renderScanning() {
    const roots = store.scanRoots || store.lensRoots;
    const lim = store.settings.performance.cpuLimit;
    root.innerHTML = `${toolbar()}
      <div class="card glass scan-stage">
        <div class="spinner-ring">${spinnerRing(260, 14)}
          <div class="center"><div><div class="big-stat num" id="sp-bytes">0</div><div class="muted" style="font-weight:600">${esc(t('lens.found'))}</div></div></div>
        </div>
        <div style="min-width:0">
          <h2 style="margin:0;font-size:22px;letter-spacing:-.02em">${esc(t('lens.scanningTitle', { root: rootsLabel(roots) }))}</h2>
          <div class="kpis">
            <div class="kpi"><div class="k">${esc(t('common.files'))}</div><div class="v" id="k-files">0</div></div>
            <div class="kpi"><div class="k">${esc(t('common.folders'))}</div><div class="v" id="k-dirs">0</div></div>
            <div class="kpi"><div class="k">${esc(t('lens.speed'))}</div><div class="v" id="k-speed">0</div></div>
          </div>
          <div class="current-path" id="k-cur">&nbsp;</div>
          <div class="sep"></div>
          <div class="row" style="gap:14px">
            ${icon('cpu', 18)}<span style="font-weight:600;white-space:nowrap">${esc(t('lens.limitLive'))}</span>
            <input type="range" class="range grow" id="cpu-live" min="5" max="100" step="5" value="${lim}" style="--p:${lim}%">
            <b class="num" id="cpu-live-v" style="width:46px;text-align:right">${lim}%</b>
          </div>
          <div class="row" style="margin-top:10px;font-size:12.5px" >
            <span class="muted">${esc(t('lens.cpu'))}: <b class="num" id="k-cpu">0%</b></span>
            <span class="muted">${esc(t('lens.mem'))}: <b class="num" id="k-mem">0 MB</b></span>
            <span class="muted">${esc(t('lens.elapsed'))}: <b class="num" id="k-time">0 s</b></span>
          </div>
          <p class="faint" style="font-size:12px;margin:14px 0">${esc(t('lens.bgNote'))}</p>
          <button class="btn btn-secondary" id="cancel-scan">${icon('stop', 14)}${esc(t('common.cancel'))}</button>
        </div>
      </div>`;
    bindToolbar();
    const range = root.querySelector('#cpu-live');
    range.addEventListener('input', () => {
      range.style.setProperty('--p', `${range.value}%`);
      root.querySelector('#cpu-live-v').textContent = `${range.value}%`;
      api.setCpuLimit(Number(range.value));
    });
    range.addEventListener('change', () => updateSettings((s) => { s.performance.cpuLimit = Number(range.value); }));
    root.querySelector('#cancel-scan').addEventListener('click', () => api.cancel('scan'));
    speedSample = { t: performance.now(), files: 0, rate: 0 };
    if (store.scanProgress) updateProgress(store.scanProgress);
  }

  function updateProgress(p) {
    const now = performance.now();
    if (now - lastFrame < 120) return;
    lastFrame = now;
    const q = (id) => root.querySelector(id);
    if (!q('#k-files')) return;
    const dt = (now - speedSample.t) / 1000;
    if (dt > 0.5) {
      const rate = (p.files - speedSample.files) / dt;
      speedSample = { t: now, files: p.files, rate: speedSample.rate ? speedSample.rate * 0.6 + rate * 0.4 : rate };
    }
    q('#sp-bytes').textContent = fmtBytes(p.bytes);
    q('#k-files').textContent = fmtNum(p.files);
    q('#k-dirs').textContent = fmtNum(p.dirs);
    q('#k-speed').textContent = `${fmtNum(Math.max(0, speedSample.rate))}${t('common.perSec')}`;
    q('#k-cur').textContent = p.current || '\u00a0';
    q('#k-cpu').textContent = `${Math.round(p.cpu)}%`;
    q('#k-mem').textContent = `${Math.round(p.memMb)} MB`;
    q('#k-time').textContent = fmtDuration(p.elapsedMs);
  }

  // ------------------------------------------------------------ results
  function renderResult() {
    const s = store.scanSummary;
    root.innerHTML = `${toolbar()}
      <div class="summary-chips">
        <span class="sc"><b class="num">${fmtBytes(s.bytes)}</b>${esc(t('common.total'))}</span>
        <span class="sc"><b class="num">${fmtNum(s.files)}</b>${esc(t('common.files'))}</span>
        <span class="sc"><b class="num">${fmtNum(s.dirs)}</b>${esc(t('common.folders'))}</span>
        <span class="sc"><b class="num">${fmtDuration(s.durationMs)}</b>${esc(t('lens.duration'))}</span>
        ${s.denied ? `<span class="sc"><b class="num">${fmtNum(s.denied)}</b>${esc(t('lens.inaccessible'))}</span>` : ''}
        ${s.cloudBytes ? `<span class="sc"><b class="num">${fmtBytes(s.cloudBytes)}</b>${esc(t('lens.cloudOnly'))}</span>` : ''}
        <span class="sc" title="${esc(fmtDate(s.started))}">${icon('clock', 13)} ${esc(fmtAgo(s.started))}</span>
      </div>
      <div class="lens-split">
        <div class="card glass sunburst-card">
          <div class="sunburst" id="sunburst"><div class="sb-center"><div class="n" id="sb-name"></div><div class="s num" id="sb-size"></div><div class="f" id="sb-files"></div></div></div>
          <div class="legend" id="legend"></div>
        </div>
        <div class="card glass list-card">
          <div class="list-head">
            <button class="icon-btn" id="up" title="${esc(t('common.back'))}">${icon('chevronLeft', 16)}</button>
            <div class="crumbs grow" id="crumbs"></div>
            <button class="chip ${showFiles ? 'active' : ''}" id="files-toggle">${icon('file', 14)}${esc(t('lens.showFiles'))}</button>
            <button class="icon-btn" id="reveal-cur" title="${esc(t('common.reveal'))}">${icon('reveal', 16)}</button>
          </div>
          <div id="rows"></div>
        </div>
      </div>`;
    bindToolbar();
    sun?.destroy();
    sun = new Sunburst(root.querySelector('#sunburst'), {
      onClick: (seg) => navigate(store.lensIdx.concat(seg.path)),
      onCenter: () => { if (store.lensIdx.length) navigate(store.lensIdx.slice(0, -1)); },
    });
    root.querySelector('#up').addEventListener('click', () => { if (store.lensIdx.length) navigate(store.lensIdx.slice(0, -1)); });
    root.querySelector('#files-toggle').addEventListener('click', (e) => {
      showFiles = !showFiles;
      e.currentTarget.classList.toggle('active', showFiles);
      renderRows();
    });
    root.querySelector('#reveal-cur').addEventListener('click', () => { if (current?.path) api.open(current.path); });
    navigate(store.lensIdx || []);
  }

  let navSeq = 0;
  async function navigate(idx) {
    const seq = ++navSeq;
    try {
      const [list, burst] = await Promise.all([api.tree(idx, 1, 0, 3000), api.tree(idx, 4, 0.0035, 160)]);
      if (seq !== navSeq) return;
      store.lensIdx = idx;
      current = list;
      current.idx = idx;
      current.files = null;
      sun.setData(burst.node, { filesLabel: t('lens.ownFiles', { n: fmtNum(burst.node.ownFiles) }), otherLabel: t('lens.other', { n: burst.node.restCount }), depth: 4 });
      const name = idx.length === 0 && list.virtualRoot ? t('lens.computer') : list.crumbs[list.crumbs.length - 1];
      root.querySelector('#sb-name').textContent = name;
      animateValue(root.querySelector('#sb-size'), list.node.size, (x) => fmtBytes(x), 500);
      root.querySelector('#sb-files').textContent = `${fmtNum(list.node.files)} ${t('common.files')}`;
      root.querySelector('#legend').innerHTML = sun.legend().map((l) => `<span class="lg"><i style="background:${l.color}"></i><span class="ellipsis">${esc(l.name)}</span></span>`).join('');
      renderCrumbs();
      renderRows();
      // A folder without subfolders is all files: always list them.
      if (current.path && (showFiles || !list.node.children.length)) loadFiles(seq);
    } catch (e) {
      if (String(e).includes('not_found') && idx.length) navigate([]);
      else handleError(e);
    }
  }

  async function loadFiles(seq) {
    try {
      const r = await api.dirFiles(current.idx, 300);
      if (seq !== navSeq) return;
      current.files = r;
      if (!current.node.children.length && r.files.length) {
        // Leaf folder: let the sunburst show its biggest files instead of one grey ring.
        sun.setData({
          size: current.node.size, ownSize: 0, restSize: r.restSize,
          children: r.files.slice(0, 60).map((f, i) => ({ i, name: f.name, size: f.size, file: true, children: [] })),
        }, { otherLabel: t('lens.other', { n: fmtNum(r.restCount + Math.max(0, r.files.length - 60)) }), depth: 1.5 });
        root.querySelector('#legend').innerHTML = sun.legend().map((l) => `<span class="lg"><i style="background:${l.color}"></i><span class="ellipsis">${esc(l.name)}</span></span>`).join('');
      }
      renderRows();
    } catch (e) { console.error(e); }
  }

  function renderCrumbs() {
    const el = root.querySelector('#crumbs');
    const c = current.crumbs;
    el.innerHTML = c.map((n, i) => `${i ? icon('chevronRight', 12) : ''}<button class="crumb" data-depth="${i}">${esc(i === 0 && current.virtualRoot ? t('lens.computer') : n)}</button>`).join('');
    el.querySelectorAll('.crumb').forEach((b) => b.addEventListener('click', () => navigate(store.lensIdx.slice(0, Number(b.dataset.depth)))));
  }

  function renderRows() {
    const el = root.querySelector('#rows');
    if (!el || !current) return;
    const n = current.node;
    const total = Math.max(1, n.size);
    const maxChild = Math.max(1, ...n.children.map((c) => c.size), ...(current.files?.files || []).map((f) => f.size));
    const dirRows = n.children.map((c) => {
      const path = current.virtualRoot && store.lensIdx.length === 0 ? c.name : joinPath(current.path, c.name);
      const locked = c.flags & 1;
      const dev = c.flags & 4;
      return `<div class="item-row clickable" data-i="${c.i}">
        <div class="i-ic">${icon(locked ? 'lock' : 'folder', 16)}</div>
        <div style="min-width:0"><div class="i-name ellipsis">${esc(c.name)}${dev ? ` <span class="badge badge-accent">dev</span>` : ''}</div>
          <div class="i-sub">${locked ? esc(t('lens.inaccessible')) : `${fmtNum(c.files)} ${esc(t('common.files'))}`}</div></div>
        <div><div class="bar"><i style="width:${(c.size / maxChild) * 100}%"></i></div></div>
        <div class="i-size">${fmtBytes(c.size)}<div class="i-pct">${fmtPct(c.size / total, 1)}</div></div>
        <div class="i-actions"><button class="icon-btn" data-reveal="${esc(path)}" title="${esc(t('common.reveal'))}">${icon('reveal', 15)}</button>
          ${store.lensIdx.length || !current.virtualRoot ? `<button class="icon-btn danger" data-del="${esc(path)}" data-size="${c.size}" title="${esc(t('lens.moveToBin'))}">${icon('trash', 15)}</button>` : ''}</div>
      </div>`;
    }).join('');
    let fileRows = '';
    if ((showFiles || !n.children.length) && current.files?.files?.length) {
      fileRows = `<div class="row-sep">${esc(t('lens.filesHere'))}</div>` + current.files.files.map((f) => {
        const kind = KIND_NAMES_UI[f.kind] || 'other';
        const path = joinPath(current.path, f.name);
        return `<div class="item-row">
          <div class="i-ic file" style="color:${kindColor(kind)}">${icon(KIND_ICON[kind], 16)}</div>
          <div style="min-width:0"><div class="i-name ellipsis">${esc(f.name)}</div><div class="i-sub">${esc(t('kinds.' + kind))}${f.cloud ? ' · ' + esc(t('lens.cloudOnly')) : ''}</div></div>
          <div><div class="bar"><i style="width:${(f.size / maxChild) * 100}%;background:${kindColor(kind)}"></i></div></div>
          <div class="i-size">${fmtBytes(f.size)}<div class="i-pct">${fmtPct(f.size / total, 1)}</div></div>
          <div class="i-actions"><button class="icon-btn" data-reveal="${esc(path)}">${icon('reveal', 15)}</button><button class="icon-btn danger" data-del="${esc(path)}" data-size="${f.size}">${icon('trash', 15)}</button></div>
        </div>`;
      }).join('') + (current.files.restCount ? `<div class="item-row"><div></div><div class="muted">${esc(t('lens.other', { n: fmtNum(current.files.restCount) }))}</div><div></div><div class="i-size">${fmtBytes(current.files.restSize)}</div><div></div></div>` : '');
    }
    const emptyMsg = !dirRows && !fileRows && current.files
      ? `<div class="muted" style="padding:28px;text-align:center">${esc(n.flags & 1 ? t('lens.inaccessible') : t('lens.emptyFolder'))}</div>` : '';
    el.innerHTML = dirRows + fileRows + emptyMsg;
    el.querySelectorAll('.item-row.clickable').forEach((r) => r.addEventListener('click', (e) => {
      if (e.target.closest('.i-actions')) return;
      navigate(store.lensIdx.concat(Number(r.dataset.i)));
    }));
    el.querySelectorAll('[data-reveal]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); api.reveal(b.dataset.reveal); }));
    el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const recycle = store.settings.cleaning.useRecycleBin;
      const ok = !store.settings.cleaning.confirmBeforeDelete || await confirmDialog(
        t('confirm.deleteTitle', { n: 1, bytes: fmtBytes(Number(b.dataset.size)) }),
        `${b.dataset.del}\n\n${recycle ? t('confirm.recycleBody') : t('confirm.permanentBody')}`,
        recycle ? t('common.recycle') : t('common.deletePermanent'));
      if (!ok) return;
      try {
        const rep = await api.deleteItems([b.dataset.del], null, 'lens');
        if (rep.ok) toast(t('toast.deleted', { n: rep.ok, bytes: fmtBytes(rep.freed) }), 'ok');
        if (rep.failed) toast(`${t('toast.failed', { n: rep.failed })}: ${rep.outcomes.find((o) => !o.ok)?.error || ''}`, 'error');
        store.scanSummary = await api.scanSummary();
        navigate(store.lensIdx);
      } catch (err) { handleError(err); }
    }));
  }

  function render() {
    if (store.running.scan) { sun?.destroy(); sun = null; renderScanning(); }
    else if (store.scanSummary) renderResult();
    else { sun?.destroy(); sun = null; renderEmpty(); }
  }

  render();
  sc.on('scan-start', render);
  sc.on('scan-progress', (p) => { if (!root.querySelector('#k-files')) render(); updateProgress(p); });
  sc.on('scan-done', () => {
    store.lensIdx = [];
    if (pendingRoots) {
      const next = pendingRoots;
      pendingRoots = null;
      setTimeout(() => startScan(next), 150); // let the backend release the cancelled task
      return;
    }
    if (store.scanSummary?.roots?.length) store.lensRoots = store.scanSummary.roots;
    render();
  });
  sc.on('scan-loaded', () => { if (!store.running.scan) render(); });
  sc.on('theme', () => sun?.draw());

  (async () => {
    if (params.start && !store.running.scan) startScan(store.lensRoots);
    if (params.path && store.scanSummary) {
      const idx = await api.findInTree(params.path).catch(() => null);
      if (idx) navigate(idx);
    }
  })();

  return () => { sc.dispose(); sun?.destroy(); };
}
