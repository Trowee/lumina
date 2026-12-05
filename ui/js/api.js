// Thin wrapper over Tauri IPC. Falls back to a mock backend when opened in a
// plain browser (used for UI development and previews).
const T = window.__TAURI__;
let mock = null;

async function getMock() {
  if (!mock) mock = await import('./mock.js');
  return mock;
}

export const isTauri = !!(T && T.core);

export async function invoke(cmd, args = {}) {
  if (isTauri) return T.core.invoke(cmd, args);
  return (await getMock()).invoke(cmd, args);
}

export async function listen(ev, fn) {
  if (isTauri) return T.event.listen(ev, (e) => fn(e.payload));
  return (await getMock()).listen(ev, fn);
}

export async function pickFolder() {
  if (isTauri && T.dialog) {
    const r = await T.dialog.open({ directory: true, multiple: false });
    return Array.isArray(r) ? r[0] : r;
  }
  return 'C:\\Users\\Demo\\Projects';
}

export const api = {
  bootstrap: () => invoke('get_bootstrap'),
  ready: () => invoke('app_ready'),
  saveSettings: (settings) => invoke('save_settings', { settings }),
  resetSettings: () => invoke('reset_settings'),
  setCpuLimit: (pct) => invoke('set_cpu_limit', { pct }),
  drives: () => invoke('get_drives'),
  startScan: (roots) => invoke('start_scan', { roots }),
  cancel: (kind) => invoke('cancel_task', { kind }),
  scanSummary: () => invoke('get_scan_summary'),
  tree: (idx, depth, minFrac, maxChildren) => invoke('get_tree', { idx, depth, minFrac, maxChildren }),
  findInTree: (path) => invoke('find_in_tree', { path }),
  dirFiles: (idx, limit = 300) => invoke('list_dir_files', { idx, limit }),
  largeFiles: (kind) => invoke('get_large_files', { kind }),
  insights: () => invoke('get_insights'),
  junkScan: (ids) => invoke('junk_scan', { ids }),
  junkClean: (ids, preset) => invoke('junk_clean', { ids, preset }),
  junkResults: () => invoke('get_junk_results'),
  dupesStart: (roots, minKb) => invoke('dupes_start', { roots, minKb }),
  dupes: () => invoke('get_dupes'),
  dupeRoots: () => invoke('default_dupe_roots'),
  deleteItems: (paths, recycle, source) => invoke('delete_items', { paths, recycle, source }),
  reveal: (path) => invoke('reveal_path', { path }),
  open: (path) => invoke('open_path', { path }),
  recycleInfo: () => invoke('recycle_info'),
  action: (kind) => invoke('system_action', { kind }),
  logs: (source) => invoke('get_logs', { source }),
  logFiles: () => invoke('list_log_files'),
  openLogs: () => invoke('open_logs_folder'),
  clearSessionLogs: () => invoke('clear_session_logs'),
  exportLogs: () => invoke('export_logs'),
  history: () => invoke('get_history'),
  clearHistory: () => invoke('clear_history'),
  markSeen: () => invoke('mark_seen'),
  applySchedule: (schedule) => invoke('apply_schedule', { schedule }),
  runScheduledNow: () => invoke('run_scheduled_now'),
  elevate: () => invoke('restart_as_admin'),
  liveStats: () => invoke('live_stats'),
  window: (action) => invoke('window_action', { action }),
  checkUpdate: () => invoke('check_update'),
  installUpdate: () => invoke('install_update'),
};
