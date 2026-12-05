import { api } from '../api.js';
import { store, scope } from '../store.js';
import { t, tn } from '../i18n.js';
import { icon } from '../icons.js';
import { esc, fmtDate, fmtAgo, toast, toggle, segmented, bindSegmented, debounce } from '../util.js';
import { ring, animateRings, setRing } from '../charts.js';
import { updateSettings, handleError } from '../core.js';

const CPU_PRESETS = [{ id: 'quiet', v: 10, ic: 'leaf' }, { id: 'balanced', v: 35, ic: 'gauge' }, { id: 'full', v: 100, ic: 'bolt' }];

function setRow(label, hint, ctrl, attrs = '') {
  return `<div class="set-row" ${attrs}><div class="sr-text"><div class="sr-label">${esc(label)}</div>${hint ? `<div class="sr-hint">${esc(hint)}</div>` : ''}</div><div class="sr-ctrl">${ctrl}</div></div>`;
}

export function mount(root) {
  const sc = scope();
  const adv = store.settings.mode === 'advanced';
  let poll = 0;

  function cpuCard() {
    const p = store.settings.performance;
    const cores = store.system.cores;
    const threadOpts = [0, ...[1, 2, 4, 6, 8, 12, 16, 24, 32, 48, 64].filter((n) => n < cores), cores].filter((v, i, a) => a.indexOf(v) === i);
    return `<div class="card glass">
      <div class="card-head"><div class="icon-tile" style="--t1:var(--c-green);--t2:var(--c-teal)">${icon('cpu', 19)}</div>
        <div class="grow"><div class="card-title">${esc(t('auto.background'))}</div><div class="card-sub" style="margin:0">${esc(t('auto.backgroundSub'))}</div></div></div>
      <div class="cpu-hero">
        <div>
          <div class="muted" style="font-weight:600;margin-bottom:6px">${esc(t('auto.cpuLimit'))}</div>
          <div class="cpu-value num"><span id="cpu-v">${p.cpuLimit}</span><span class="unit">%</span></div>
          <input type="range" class="range" id="cpu" min="5" max="100" step="5" value="${p.cpuLimit}" style="--p:${p.cpuLimit}%;margin:18px 0 14px">
          <div class="row" style="gap:8px">${CPU_PRESETS.map((c) => `<button class="chip ${p.cpuLimit === c.v ? 'active' : ''}" data-cpu="${c.v}">${icon(c.ic, 14)}${esc(t('auto.' + c.id))} · ${c.v}%</button>`).join('')}</div>
          <p class="faint" style="font-size:12.5px;margin:12px 0 0" id="cpu-hint">${esc(t('auto.cpuLimitHint', { pct: p.cpuLimit }))}</p>
        </div>
        <div class="ring-wrap" style="width:170px;height:170px;position:relative;display:grid;place-items:center">
          <div id="live-ring" style="position:absolute;inset:0">${ring({ value: 0, size: 170, stroke: 14, colors: ['var(--c-green)', 'var(--c-teal)'] })}</div>
          <div style="text-align:center;position:relative">
            <div class="faint" style="font-size:11px;font-weight:650;text-transform:uppercase;letter-spacing:.06em">${icon('gauge', 12)} ${esc(t('auto.live'))}</div>
            <div class="num" style="font-size:30px;font-weight:750;letter-spacing:-.03em" id="live-cpu">0%</div>
            <div class="faint num" style="font-size:12px" id="live-mem">— MB</div>
          </div>
        </div>
      </div>
      ${adv ? `<div class="sep"></div>
      <div class="set-group" style="margin:0 -18px -6px">
        ${setRow(t('auto.threads'), '', `<select class="select" id="threads">${threadOpts.map((n) => `<option value="${n}" ${n === p.threads ? 'selected' : ''}>${n === 0 ? esc(t('auto.threadsAuto', { n: cores })) : n}</option>`).join('')}</select>`)}
        ${setRow(t('auto.priority'), '', segmented('prio', [{ value: 'idle', label: t('auto.prIdle') }, { value: 'below', label: t('auto.prBelow') }, { value: 'normal', label: t('auto.prNormal') }], p.priority, 'sm'))}
        ${setRow(t('auto.eco'), t('auto.ecoHint'), toggle(p.ecoQos, 'data-k="eco"'))}
        ${setRow(t('auto.bgio'), t('auto.bgioHint'), toggle(p.backgroundIo, 'data-k="bgio"'))}
      </div>` : ''}
    </div>`;
  }

  function scheduleCard() {
    const s = store.settings.schedule;
    const st = store.schedule || {};
    const days = t('auto.daysShort');
    const on = s.enabled;
    return `<div class="card glass">
      <div class="card-head"><div class="icon-tile" style="--t1:var(--c-indigo);--t2:var(--c-purple)">${icon('moon', 19)}</div>
        <div class="grow"><div class="card-title">${esc(t('auto.schedule'))}</div><div class="card-sub" style="margin:0">${esc(t('auto.scheduleSub'))}</div></div>
        ${toggle(on, 'data-k="sch-on"')}</div>
      <div id="sch-body" style="${on ? '' : 'opacity:.45;pointer-events:none'}">
        <div class="set-group" style="margin:0 -18px">
          ${setRow(t('auto.time'), '', `<input type="time" class="input" id="sch-time" value="${esc(s.time)}" style="width:120px">`)}
          ${setRow(t('auto.days'), '', `<div class="day-pick">${days.map((d, i) => `<button class="${s.days.includes(i) ? 'on' : ''}" data-day="${i}">${esc(d)}</button>`).join('')}</div>`)}
          ${setRow(t('auto.action'), '', segmented('sch-act', [{ value: 'clean', label: t('auto.aClean') }, { value: 'scan', label: t('auto.aScan') }, { value: 'both', label: t('auto.aBoth') }], s.action, 'sm'))}
          ${s.action !== 'scan' ? setRow(t('auto.preset'), '', `<select class="select" id="sch-preset">${store.presets.map((p) => `<option value="${p.id}" ${p.id === s.preset ? 'selected' : ''}>${esc(tn('presets.' + p.id, 0))}</option>`).join('')}</select>`) : ''}
          ${setRow(t('auto.nightCpu'), '', `<input type="range" class="range" id="sch-cpu" min="5" max="100" step="5" value="${s.cpuLimit}" style="--p:${s.cpuLimit}%;width:180px"><b class="num" id="sch-cpu-v" style="width:42px;text-align:right">${s.cpuLimit}%</b>`)}
          ${setRow(t('auto.useTask'), t('auto.useTaskHint'), toggle(s.useTaskScheduler, 'data-k="sch-task"'))}
          ${adv || s.useTaskScheduler ? setRow(t('auto.wake'), '', toggle(s.wakeToRun, `data-k="sch-wake" ${s.useTaskScheduler ? '' : 'style="opacity:.4;pointer-events:none"'}`)) : ''}
          ${setRow(t('auto.ac'), '', toggle(s.onlyOnAc, 'data-k="sch-ac"'))}
        </div>
        <div class="sep"></div>
        <div class="row">
          <div class="grow">
            <div style="font-weight:600">${icon('calendar', 15)} ${esc(t('auto.next'))}: <span class="num">${st.nextRun ? `${esc(fmtDate(st.nextRun * 1000))} · ${esc(fmtAgo(st.nextRun * 1000))}` : '—'}</span></div>
            ${st.registered ? `<div class="sr-hint" style="color:var(--c-green);margin-top:3px">${icon('check', 12)} ${esc(t('auto.registered'))}</div>` : ''}
            ${st.error ? `<div class="sr-hint" style="color:var(--c-red);margin-top:3px">${esc(t('toast.scheduleErr', { err: st.error }))}</div>` : ''}
          </div>
          <button class="btn btn-secondary" id="run-now">${icon('play', 14)}${esc(t('auto.runNow'))}</button>
        </div>
      </div>
    </div>`;
  }

  function startupCard() {
    const s = store.settings;
    return `<div class="card glass">
      <div class="card-head"><div class="icon-tile" style="--t1:var(--c-orange);--t2:var(--c-yellow)">${icon('bolt', 19)}</div><div class="card-title">${esc(t('auto.startup'))}</div></div>
      <div class="set-group" style="margin:0 -18px -6px">
        ${setRow(t('auto.autostart'), '', toggle(s.startWithWindows, 'data-k="autostart"'))}
        ${setRow(t('auto.tray'), '', toggle(s.minimizeToTray, 'data-k="tray"'))}
      </div>
    </div>`;
  }

  // ------------------------------------------------------------ schedule persistence
  const pushSchedule = debounce(async () => {
    try {
      const sched = structuredClone(store.settings.schedule);
      const status = await api.applySchedule(sched);
      store.schedule = status;
      if (status.error) toast(t('toast.scheduleErr', { err: status.error }), 'error', 6000);
      else toast(t('auto.saved'), 'ok', 1600);
      const card = root.querySelector('#sch-card');
      if (card) { card.innerHTML = scheduleCard(); bindSchedule(); }
    } catch (e) { handleError(e); }
  }, 450);

  function editSchedule(fn, rerender = false) {
    fn(store.settings.schedule);
    if (rerender) { root.querySelector('#sch-card').innerHTML = scheduleCard(); bindSchedule(); }
    pushSchedule();
  }

  function bindSchedule() {
    const q = (s) => root.querySelector(s);
    const tg = (k) => q(`[data-k="${k}"] input`);
    tg('sch-on')?.addEventListener('change', (e) => editSchedule((s) => { s.enabled = e.target.checked; }, true));
    q('#sch-time')?.addEventListener('change', (e) => editSchedule((s) => { s.time = e.target.value || '03:00'; }));
    root.querySelectorAll('[data-day]').forEach((b) => b.addEventListener('click', () => {
      const d = Number(b.dataset.day);
      editSchedule((s) => {
        const set = new Set(s.days);
        if (set.has(d)) { if (set.size > 1) set.delete(d); } else set.add(d);
        s.days = [...set].sort();
      });
      b.classList.toggle('on', store.settings.schedule.days.includes(d));
    }));
    bindSegmented(q('#sch-card'), 'sch-act', (v) => editSchedule((s) => { s.action = v; }, true));
    q('#sch-preset')?.addEventListener('change', (e) => editSchedule((s) => { s.preset = e.target.value; }));
    const r = q('#sch-cpu');
    r?.addEventListener('input', () => { r.style.setProperty('--p', `${r.value}%`); q('#sch-cpu-v').textContent = `${r.value}%`; });
    r?.addEventListener('change', () => editSchedule((s) => { s.cpuLimit = Number(r.value); }));
    tg('sch-task')?.addEventListener('change', (e) => editSchedule((s) => { s.useTaskScheduler = e.target.checked; }, true));
    tg('sch-wake')?.addEventListener('change', (e) => editSchedule((s) => { s.wakeToRun = e.target.checked; }));
    tg('sch-ac')?.addEventListener('change', (e) => editSchedule((s) => { s.onlyOnAc = e.target.checked; }));
    q('#run-now')?.addEventListener('click', async () => {
      try { await api.runScheduledNow(); toast(t('common.working'), 'info'); } catch (e) { handleError(e); }
    });
  }

  function render() {
    root.innerHTML = `<div class="stack">
      <div id="cpu-card">${cpuCard()}</div>
      <div id="sch-card">${scheduleCard()}</div>
      ${startupCard()}
    </div>`;
    animateRings(root);
    const q = (s) => root.querySelector(s);
    const tg = (k) => q(`[data-k="${k}"] input`);
    const range = q('#cpu');
    const setCpu = (v, persist) => {
      range.value = v;
      range.style.setProperty('--p', `${v}%`);
      q('#cpu-v').textContent = v;
      q('#cpu-hint').textContent = t('auto.cpuLimitHint', { pct: v });
      root.querySelectorAll('[data-cpu]').forEach((c) => c.classList.toggle('active', Number(c.dataset.cpu) === Number(v)));
      api.setCpuLimit(Number(v));
      if (persist) updateSettings((s) => { s.performance.cpuLimit = Number(v); });
    };
    range.addEventListener('input', () => setCpu(range.value, false));
    range.addEventListener('change', () => setCpu(range.value, true));
    root.querySelectorAll('[data-cpu]').forEach((c) => c.addEventListener('click', () => setCpu(c.dataset.cpu, true)));
    q('#threads')?.addEventListener('change', (e) => updateSettings((s) => { s.performance.threads = Number(e.target.value); }));
    bindSegmented(q('#cpu-card'), 'prio', (v) => updateSettings((s) => { s.performance.priority = v; }));
    tg('eco')?.addEventListener('change', (e) => updateSettings((s) => { s.performance.ecoQos = e.target.checked; }));
    tg('bgio')?.addEventListener('change', (e) => updateSettings((s) => { s.performance.backgroundIo = e.target.checked; }));
    tg('autostart')?.addEventListener('change', (e) => updateSettings((s) => { s.startWithWindows = e.target.checked; }));
    tg('tray')?.addEventListener('change', (e) => updateSettings((s) => { s.minimizeToTray = e.target.checked; }));
    bindSchedule();
  }

  async function tick() {
    try {
      const s = await api.liveStats();
      const el = root.querySelector('#live-cpu');
      if (!el) return;
      el.textContent = `${Math.round(s.cpu)}%`;
      root.querySelector('#live-mem').textContent = `${Math.round(s.memMb)} MB`;
      setRing(root.querySelector('#live-ring'), Math.min(1, s.cpu / 100));
    } catch { /* ignore */ }
  }

  render();
  tick();
  poll = setInterval(tick, 1000);
  sc.on('settings', () => {});
  return () => { clearInterval(poll); sc.dispose(); };
}
