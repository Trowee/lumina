import { api } from '../api.js';
import { store, scope, presetIds, junkBytesFor } from '../store.js';
import { t, tn } from '../i18n.js';
import { icon } from '../icons.js';
import { esc, fmtBytes, bytesParts, fmtNum, fmtAgo, fmtPct, animateValue, confirmDialog, toast } from '../util.js';
import { ring, animateRings, setRing } from '../charts.js';
import { nav, refreshJunk, handleError } from '../core.js';

function greeting() {
  const hr = new Date().getHours();
  return hr >= 5 && hr < 12 ? t('greet.morning') : hr >= 12 && hr < 18 ? t('greet.day') : t('greet.evening');
}

function grade(score) {
  if (score >= 85) return ['excellent', 'var(--c-green)', 'var(--c-green)'];
  if (score >= 65) return ['good', 'var(--accent)', 'var(--accent)'];
  if (score >= 40) return ['fair', 'var(--c-orange)', 'var(--c-orange)'];
  return ['poor', 'var(--c-red)', 'var(--c-red)'];
}

const KIND_IC = { clean: ['sparkle', 'var(--c-green)', 'var(--c-mint)'], scan: ['lens', 'var(--accent-3)', 'var(--accent)'], delete: ['trash', 'var(--c-orange)', 'var(--c-pink)'], dupes: ['dupes', 'var(--c-purple)', 'var(--c-indigo)'] };

function activityTitle(e) {
  const kind = t('logs.kinds.' + e.kind);
  if (e.kind === 'clean' && e.preset && t('presets.' + e.preset) !== 'presets.' + e.preset) return `${kind} · ${tn('presets.' + e.preset, 0)}`;
  if (e.kind === 'clean' && e.preset === 'recycle_bin') return `${kind} · ${tn('cats.recycle_bin', 0)}`;
  return kind;
}

export function mount(root) {
  const sc = scope();
  const s = store.settings;
  const preset = s.cleaning.defaultPreset;
  const sys = store.drives.find((d) => d.system) || store.drives[0];

  root.innerHTML = `
    <p class="page-sub">${esc(greeting())} — ${esc(t('greet.sub', { pc: store.system.computer || 'PC' }))}</p>
    <div id="away-slot"></div>
    <div class="hero">
      <div class="card glass hero-health">
        <div class="ring-wrap" id="health-ring">${ring({ value: 0, size: 168, stroke: 17 })}
          <div class="ring-center"><div><div class="ring-value num" id="health-score">–</div><div class="ring-label" id="health-grade">&nbsp;</div></div></div>
        </div>
        <div class="grow">
          <h3 class="card-title">${esc(t('overview.health'))}</h3>
          <div class="metric-bars" id="metric-bars">
            ${['space', 'junk', 'care'].map((k) => `<div class="mb"><span class="muted">${esc(t('overview.' + k))}</span><div class="bar"><i data-m="${k}"></i></div><span class="num" data-mv="${k}">–</span></div>`).join('')}
          </div>
          <div class="row wrap">
            <button class="btn btn-primary btn-lg" id="smart-clean">${icon('sparkle', 18)}${esc(t('overview.smartClean'))}</button>
            <button class="btn btn-secondary btn-lg" id="analyze">${icon('lens', 18)}${esc(t('overview.analyzeDisk'))}</button>
          </div>
        </div>
      </div>
      <div class="card glass">
        <div class="card-head"><div class="icon-tile sm" style="--t1:var(--c-cyan);--t2:var(--c-blue)">${icon('drive', 16)}</div>
          <div class="grow"><h3 class="card-title">${esc(t('overview.systemDrive'))}</h3><div class="card-sub" style="margin:0">${esc(sys ? `${sys.label || 'Local Disk'} (${sys.root.replace('\\', '')})` : '')}</div></div></div>
        <div class="row" style="gap:18px">
          <div class="ring-wrap" id="drive-ring">${ring({ value: sys ? 1 - sys.free / sys.total : 0, size: 112, stroke: 13, colors: [sys && sys.free / sys.total < 0.1 ? 'var(--c-orange)' : 'var(--accent)'] })}
            <div class="ring-center"><div><div class="num" style="font-size:22px;font-weight:700;letter-spacing:-.03em">${sys ? fmtPct(1 - sys.free / sys.total) : '–'}</div><div class="ring-label">${esc(t('common.used'))}</div></div></div>
          </div>
          <div class="grow">
            <div class="big-stat num" style="font-size:30px">${sys ? bytesParts(sys.free).num : '–'}<span class="unit">${sys ? bytesParts(sys.free).unit : ''}</span></div>
            <div class="muted">${esc(t('common.free'))} ${esc(t('common.of'))} ${sys ? fmtBytes(sys.total) : ''}</div>
          </div>
        </div>
      </div>
      <div class="card glass">
        <div class="card-head"><div class="icon-tile sm" style="--t1:var(--c-mint);--t2:var(--c-green)">${icon('sparkle', 16)}</div>
          <div class="grow"><h3 class="card-title">${esc(t('overview.reclaimable'))}</h3><div class="card-sub" style="margin:0">${esc(tn('presets.' + preset, 0))}</div></div></div>
        <div class="big-stat num" id="reclaim"><span id="reclaim-num">–</span><span class="unit" id="reclaim-unit"></span></div>
        <div class="muted" id="reclaim-sub" style="margin-top:2px">${esc(t('overview.reclaimHint'))}</div>
        <div class="sep"></div>
        <div class="row"><span class="muted">${icon('trash', 16)}</span><span class="grow">${esc(t('overview.recycle'))}</span><b class="num" id="recycle-size">${fmtBytes(store.recycle?.bytes || 0)}</b>
          <button class="btn btn-secondary btn-sm" id="empty-bin">${esc(t('overview.emptyBin'))}</button></div>
      </div>
    </div>

    <div class="grid g4" style="margin-top:14px" id="tiles"></div>

    <div class="grid g2" style="margin-top:14px;align-items:start">
      <div class="card glass"><div class="card-head"><h3 class="card-title grow">${esc(t('overview.drives'))}</h3></div><div id="drives"></div></div>
      <div class="card glass"><div class="card-head"><h3 class="card-title grow">${esc(t('overview.activity'))}</h3><span class="faint" style="font-size:12px">${esc(t('overview.freedChart'))}</span></div>
        <div class="mini-chart" id="chart"></div><div id="activity"></div></div>
    </div>`;

  animateRings(root);

  root.querySelector('#smart-clean').addEventListener('click', () => nav.go('clean', { run: true }));
  root.querySelector('#analyze').addEventListener('click', () => nav.go('lens', { start: true }));

  const binBtn = root.querySelector('#empty-bin');
  function renderBin() {
    const b = store.recycle?.bytes || 0;
    root.querySelector('#recycle-size').textContent = fmtBytes(b);
    binBtn.disabled = !b || store.running.action;
    binBtn.title = b ? '' : t('overview.binEmpty');
  }
  binBtn.addEventListener('click', async () => {
    const b = store.recycle?.bytes || 0;
    if (!b) return toast(t('overview.binEmpty'), 'info');
    if (!(await confirmDialog(t('confirm.emptyBin', { bytes: fmtBytes(b) }), t('confirm.permanentBody'), t('overview.emptyBin')))) return;
    try {
      store.running.action = true;
      renderBin();
      await api.action('empty_recycle_bin');
    } catch (e) { store.running.action = false; renderBin(); handleError(e); }
  });

  function renderAway() {
    const slot = root.querySelector('#away-slot');
    const a = store.away;
    if (!a) { slot.innerHTML = ''; return; }
    slot.innerHTML = `<div class="away"><div class="icon-tile">${icon('moon', 20)}</div>
      <div class="grow"><b>${esc(t('overview.away'))}</b><div class="muted">${esc(a.freed > 0 ? t('overview.awayBody', { bytes: fmtBytes(a.freed), n: a.runs }) : '')} ${a.scans ? esc(t('overview.awayScan')) : ''}</div></div>
      <button class="icon-btn" id="away-x">${icon('x', 16)}</button></div>`;
    slot.querySelector('#away-x').addEventListener('click', () => { store.away = null; renderAway(); });
  }

  function renderReclaim() {
    const v = junkBytesFor(presetIds(preset));
    const numEl = root.querySelector('#reclaim-num');
    const unitEl = root.querySelector('#reclaim-unit');
    if (v === null) { numEl.textContent = t('overview.estimating'); numEl.style.fontSize = '20px'; unitEl.textContent = ''; return; }
    numEl.style.fontSize = '';
    const parts = bytesParts(v);
    unitEl.textContent = parts.unit;
    animateValue(numEl, v, (x) => bytesParts(x).num, 900, 0);
  }

  function renderTiles() {
    const sm = store.summary || {};
    const tiles = [
      ['totalFreed', fmtBytes(sm.totalFreed || 0), 'heart', 'var(--c-pink)', 'var(--c-red)'],
      ['cleanups', fmtNum(sm.cleanups || 0), 'sparkle', 'var(--c-mint)', 'var(--c-green)'],
      ['lastClean', sm.lastClean ? fmtAgo(sm.lastClean) : t('common.never'), 'clock', 'var(--c-yellow)', 'var(--c-orange)'],
      ['lastScan', sm.lastScan ? fmtAgo(sm.lastScan) : t('common.never'), 'lens', 'var(--c-purple)', 'var(--c-indigo)'],
    ];
    root.querySelector('#tiles').innerHTML = tiles.map(([k, v, ic, a, b]) => `<div class="card glass stat-tile">
      <div class="icon-tile" style="--t1:${a};--t2:${b}">${icon(ic, 18)}</div>
      <div class="grow"><div class="v ellipsis">${esc(v)}</div><div class="l">${esc(t('overview.' + k))}</div></div></div>`).join('');
  }

  function renderDrives() {
    root.querySelector('#drives').innerHTML = store.drives.map((d) => {
      const used = 1 - d.free / Math.max(1, d.total);
      return `<div class="drive-row">
        <div class="icon-tile" style="--t1:${d.system ? 'var(--c-cyan)' : 'var(--c-teal)'};--t2:${d.system ? 'var(--c-blue)' : 'var(--c-indigo)'}">${icon(d.kind === 'removable' ? 'export' : 'drive', 18)}</div>
        <div class="grow"><div class="row"><b>${esc(d.label || 'Local Disk')}</b><span class="faint">${esc(d.root)}</span>${d.system ? `<span class="badge badge-accent">Windows</span>` : ''}</div>
          <div class="bar"><i class="${used > 0.9 ? 'warn' : ''}" data-w="${Math.round(used * 100)}"></i></div></div>
        <div style="text-align:right"><b class="num">${fmtBytes(d.free)}</b><div class="faint" style="font-size:11.5px">${esc(t('common.free'))} ${esc(t('common.of'))} ${fmtBytes(d.total)}</div></div>
      </div>`;
    }).join('');
    requestAnimationFrame(() => root.querySelectorAll('#drives .bar > i').forEach((i) => { i.style.width = i.dataset.w + '%'; }));
  }

  function renderActivity() {
    const hist = store.history || [];
    // freed per day, last 14 days
    const days = [];
    const now = new Date(); now.setHours(0, 0, 0, 0);
    for (let i = 13; i >= 0; i--) days.push({ start: now.getTime() - i * 86400000, bytes: 0 });
    hist.forEach((e) => {
      if (e.dryRun || !['clean', 'delete', 'dupes'].includes(e.kind)) return;
      const d = days.find((x) => e.ts >= x.start && e.ts < x.start + 86400000);
      if (d) d.bytes += e.bytes;
    });
    const max = Math.max(1, ...days.map((d) => d.bytes));
    root.querySelector('#chart').innerHTML = days.map((d, i) => `<div class="mc ${d.bytes ? '' : 'zero'}" title="${fmtBytes(d.bytes)}" style="height:${d.bytes ? Math.max(8, (d.bytes / max) * 100) : 4}%;animation-delay:${i * 30}ms"></div>`).join('');
    const items = [...hist].sort((a, b) => b.ts - a.ts).slice(0, 5);
    root.querySelector('#activity').innerHTML = items.length ? items.map((e) => {
      const [ic, a, b] = KIND_IC[e.kind] || KIND_IC.clean;
      return `<div class="activity-item"><div class="icon-tile sm" style="--t1:${a};--t2:${b}">${icon(ic, 15)}</div>
        <div class="grow"><div class="ellipsis" style="font-weight:600">${esc(activityTitle(e))}${e.dryRun ? ` <span class="badge badge-neutral">${esc(t('logs.dry'))}</span>` : ''}</div>
        <div class="faint" style="font-size:12px">${esc(fmtAgo(e.ts))} · ${esc(t('logs.triggers.' + e.trigger))}</div></div>
        <b class="num">${e.kind === 'scan' ? fmtNum(e.files) + ' ' + esc(t('common.files')) : fmtBytes(e.bytes)}</b></div>`;
    }).join('') : `<p class="muted" style="margin:8px 0 0">${esc(t('overview.noActivity'))}</p>`;
  }

  async function loadHealth() {
    try {
      const r = await api.insights();
      const h = r.health;
      const [g, c1, c2] = grade(h.score);
      const ringEl = root.querySelector('#health-ring');
      if (!ringEl) return;
      ringEl.querySelector('.ring-arc')?.setAttribute('stroke', c2);
      setRing(ringEl, h.score / 100);
      animateValue(root.querySelector('#health-score'), h.score, (x) => fmtNum(x), 1200);
      root.querySelector('#health-grade').textContent = t('overview.grade.' + g);
      const parts = { space: [h.space, 60], junk: [h.junk, 25], care: [h.care, 15] };
      Object.entries(parts).forEach(([k, [v, max]]) => {
        const bar = root.querySelector(`[data-m="${k}"]`);
        if (bar) bar.style.width = `${(v / max) * 100}%`;
        const lab = root.querySelector(`[data-mv="${k}"]`);
        if (lab) lab.textContent = fmtPct(v / max);
      });
      store.drives = r.drives;
    } catch (e) { console.error(e); }
  }

  renderAway();
  renderReclaim();
  renderTiles();
  renderDrives();
  renderActivity();
  renderBin();
  loadHealth();

  sc.on('junk-done', () => { renderReclaim(); loadHealth(); });
  sc.on('clean-done', () => { refreshJunk(); });
  sc.on('history', () => { renderTiles(); renderActivity(); renderBin(); });
  sc.on('action-done', async () => {
    try { const r = await api.recycleInfo(); store.recycle = { bytes: r.bytes, items: r.items }; } catch {}
    renderBin();
  });
  sc.on('scan-done', loadHealth);
  sc.on('away', renderAway);
  return () => sc.dispose();
}
