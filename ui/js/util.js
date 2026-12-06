import { t, locale } from './i18n.js';
import { icon } from './icons.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function h(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
export function fmtBytes(b, digits) {
  b = Number(b) || 0;
  if (b < 1024) return `${b} B`;
  let i = 0;
  let v = b;
  while (v >= 1024 && i < UNITS.length - 1) { v /= 1024; i++; }
  const d = digits ?? (v >= 100 ? 0 : v >= 10 ? 1 : 2);
  return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: d, minimumFractionDigits: Math.min(d, 1) }).format(v)} ${UNITS[i]}`;
}

/** Split for big displays: { num: '24,6', unit: 'GB' } */
export function bytesParts(b) {
  const s = fmtBytes(b);
  const i = s.lastIndexOf(' ');
  return { num: s.slice(0, i), unit: s.slice(i + 1) };
}

export function fmtNum(n) {
  return new Intl.NumberFormat(locale()).format(Math.round(Number(n) || 0));
}

export function fmtPct(x, digits = 0) {
  return new Intl.NumberFormat(locale(), { style: 'percent', maximumFractionDigits: digits }).format(x || 0);
}

export function fmtDate(ms, withTime = true) {
  if (!ms) return '—';
  const opts = withTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' };
  return new Intl.DateTimeFormat(locale(), opts).format(new Date(ms));
}

export function fmtTime(ms) {
  return new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));
}

export function fmtAgo(ms) {
  if (!ms) return t('common.never');
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' });
  const diff = (ms - Date.now()) / 1000;
  const a = Math.abs(diff);
  if (a < 60) return rtf.format(Math.round(diff), 'second');
  if (a < 3600) return rtf.format(Math.round(diff / 60), 'minute');
  if (a < 86400) return rtf.format(Math.round(diff / 3600), 'hour');
  if (a < 86400 * 30) return rtf.format(Math.round(diff / 86400), 'day');
  if (a < 86400 * 365) return rtf.format(Math.round(diff / (86400 * 30)), 'month');
  return rtf.format(Math.round(diff / (86400 * 365)), 'year');
}

export function fmtDuration(ms) {
  ms = Number(ms) || 0;
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(s)} s`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return `${m} min ${r} s`;
}

export function basename(p) {
  const s = String(p || '').replace(/\\+$/, '');
  const i = s.lastIndexOf('\\');
  return i >= 0 ? s.slice(i + 1) : s;
}
export function dirname(p) {
  const s = String(p || '');
  const i = s.lastIndexOf('\\');
  return i > 0 ? s.slice(0, i) : s;
}

export function debounce(fn, ms = 200) {
  let id;
  return (...a) => { clearTimeout(id); id = setTimeout(() => fn(...a), ms); };
}

export const reduceMotion = () => document.documentElement.classList.contains('reduce-motion');

/** Count-up animation of a number inside an element. */
export function animateValue(el, to, format = fmtNum, duration = 900, from) {
  if (!el) return;
  const start = from ?? (Number(el.dataset.v) || 0);
  el.dataset.v = to;
  if (reduceMotion() || start === to) { el.textContent = format(to); return; }
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / duration);
    const e = 1 - Math.pow(1 - p, 3);
    el.textContent = format(start + (to - start) * e);
    if (p < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------------------------------------------------------------- toasts
export function toast(msg, kind = 'info', ms = 3200) {
  const root = document.getElementById('toasts');
  const ic = { info: 'info', ok: 'check', warn: 'warn', error: 'warn' }[kind] || 'info';
  const el = h(`<div class="toast toast-${kind}">${icon(ic, 18)}<span>${esc(msg)}</span></div>`);
  root.appendChild(el);
  requestAnimationFrame(() => el.classList.add('in'));
  setTimeout(() => { el.classList.remove('in'); setTimeout(() => el.remove(), 400); }, ms);
}

// ---------------------------------------------------------------- modal sheets
export function modal({ title, body = '', html = '', buttons = [], wide = false, onMount }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root');
    const el = h(`<div class="modal-wrap">
      <div class="modal-scrim"></div>
      <div class="modal glass-strong ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true">
        ${title ? `<h2 class="modal-title">${esc(title)}</h2>` : ''}
        ${body ? `<p class="modal-body">${esc(body)}</p>` : ''}
        <div class="modal-content">${html}</div>
        <div class="modal-actions"></div>
      </div></div>`);
    const actions = el.querySelector('.modal-actions');
    const close = (v) => {
      el.classList.remove('in');
      document.removeEventListener('keydown', onKey);
      setTimeout(() => el.remove(), 250);
      resolve(v);
    };
    buttons.forEach((b) => {
      const btn = h(`<button class="btn ${b.kind || 'btn-secondary'}">${esc(b.label)}</button>`);
      btn.addEventListener('click', () => close(b.value));
      actions.appendChild(btn);
    });
    if (!buttons.length) actions.remove();
    el.querySelector('.modal-scrim').addEventListener('click', () => close(null));
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', onKey);
    root.appendChild(el);
    if (onMount) onMount(el.querySelector('.modal'), close);
    requestAnimationFrame(() => el.classList.add('in'));
  });
}

export function confirmDialog(title, body, okLabel, danger = true) {
  return modal({
    title, body,
    buttons: [
      { label: t('common.cancel'), value: false },
      { label: okLabel || t('common.delete'), value: true, kind: danger ? 'btn-danger' : 'btn-primary' },
    ],
  });
}

// ---------------------------------------------------------------- small widgets
export function toggle(checked, attrs = '') {
  return `<label class="switch" ${attrs}><input type="checkbox" ${checked ? 'checked' : ''}><span class="switch-track"><span class="switch-thumb"></span></span></label>`;
}

export function segmented(name, options, value, cls = '') {
  return `<div class="segmented ${cls}" data-seg="${name}">${options
    .map((o) => `<button class="seg-btn ${o.value === value ? 'active' : ''}" data-value="${esc(o.value)}">${o.icon ? icon(o.icon, 15) : ''}<span>${esc(o.label)}</span></button>`)
    .join('')}<span class="seg-thumb"></span></div>`;
}

/** Position the sliding thumb of a segmented control. */
export function syncSegmented(root) {
  $$('.segmented', root).forEach((seg) => {
    const active = seg.querySelector('.seg-btn.active');
    const thumb = seg.querySelector('.seg-thumb');
    if (!active || !thumb) return;
    thumb.style.width = `${active.offsetWidth}px`;
    thumb.style.transform = `translateX(${active.offsetLeft - 3}px)`;
  });
}

export function bindSegmented(root, name, onChange) {
  const seg = root.querySelector(`.segmented[data-seg="${name}"]`);
  if (!seg) return;
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn');
    if (!b || b.classList.contains('active')) return;
    seg.querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    syncSegmented(seg.parentElement || root);
    onChange(b.dataset.value);
  });
  requestAnimationFrame(() => syncSegmented(root));
}

export function safetyBadge(s) {
  return `<span class="badge badge-${s}">${t('safety.' + s)}</span>`;
}

export function kindColor(kind) {
  // Muted toward gray so data colors read as information, not decoration.
  const c = {
    video: 'var(--c-pink)', image: 'var(--c-orange)', audio: 'var(--c-red)', document: 'var(--c-blue)', archive: 'var(--c-brown)',
    diskimage: 'var(--c-indigo)', installer: 'var(--c-teal)', app: 'var(--c-purple)', dev: 'var(--c-mint)', game: 'var(--c-green)',
    temp: 'var(--c-yellow)', other: 'var(--c-gray)',
  }[kind] || 'var(--c-gray)';
  return `color-mix(in oklab, ${c} 72%, var(--c-gray))`;
}
