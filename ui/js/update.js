// Auto-update: silent check on start, a glass banner with one "Update" button,
// download progress, then the installer runs passively and Lumina restarts.
import { api, listen } from './api.js';
import { store, emit } from './store.js';
import { t } from './i18n.js';
import { icon } from './icons.js';
import { h, esc, fmtBytes, toast } from './util.js';

let banner = null;
let installing = false;

export async function checkForUpdate({ silent = true } = {}) {
  try {
    const info = await api.checkUpdate();
    store.update = info;
    emit('update', info);
    if (info.available) showBanner(info);
    else if (!silent) toast(t('update.latest', { v: info.current }), 'ok');
    return info;
  } catch (e) {
    if (!silent) toast(t('update.checkFail'), 'warn');
    return null;
  }
}

function showBanner(info) {
  if (banner?.isConnected || sessionStorage.getItem('lumina-update-dismissed') === info.version) return;
  banner = h(`<div class="update-banner glass-strong" role="status">
    <div class="ub-icon">${icon('sparkle', 18)}</div>
    <div class="ub-text grow">
      <div class="ub-title">${esc(t('update.available', { v: info.version }))}</div>
      <div class="ub-sub faint">${esc(t('update.sub'))}</div>
      <div class="ub-bar" hidden><span></span></div>
    </div>
    <button class="btn btn-primary btn-sm" data-ub="go">${icon('installer', 14)}${esc(t('update.install'))}</button>
    <button class="icon-btn" data-ub="x" title="${esc(t('update.later'))}">${icon('x', 14)}</button>
  </div>`);
  document.body.appendChild(banner);
  requestAnimationFrame(() => banner.classList.add('in'));
  banner.querySelector('[data-ub="go"]').addEventListener('click', () => installUpdate());
  banner.querySelector('[data-ub="x"]').addEventListener('click', () => {
    sessionStorage.setItem('lumina-update-dismissed', info.version);
    banner.classList.remove('in');
    setTimeout(() => banner?.remove(), 350);
  });
}

export async function installUpdate() {
  if (installing) return;
  installing = true;
  if (!banner?.isConnected) showBanner(store.update || { version: '' });
  const sub = banner.querySelector('.ub-sub');
  const bar = banner.querySelector('.ub-bar');
  const fill = bar.querySelector('span');
  banner.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  bar.hidden = false;
  sub.textContent = t('update.downloading');
  const off = await listen('update-progress', (p) => {
    if (p.stage === 'install') {
      sub.textContent = t('update.installing');
      fill.style.width = '100%';
      return;
    }
    const pct = p.total ? Math.min(100, (p.downloaded / p.total) * 100) : 0;
    fill.style.width = pct.toFixed(1) + '%';
    sub.textContent = p.total
      ? `${t('update.downloading')} ${fmtBytes(p.downloaded)} / ${fmtBytes(p.total)}`
      : `${t('update.downloading')} ${fmtBytes(p.downloaded)}`;
  });
  try {
    await api.installUpdate();
    sub.textContent = t('update.restarting');
  } catch (e) {
    installing = false;
    if (typeof off === 'function') off();
    bar.hidden = true;
    sub.textContent = t('update.fail');
    banner.querySelectorAll('button').forEach((b) => { b.disabled = false; });
    toast(`${t('update.fail')} ${String(e?.message || e)}`, 'error', 6000);
  }
}
