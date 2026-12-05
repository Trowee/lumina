// Mock backend used only when the UI is opened in a normal browser (design
// previews / UI development). Mirrors the shapes returned by the Rust commands.
const qs = new URLSearchParams(location.search);
const GB = 1024 ** 3;
const MB = 1024 ** 2;
const now = Date.now();
const nowS = Math.floor(now / 1000);

function rng(seed) {
  let s = 0;
  for (const c of String(seed)) s = (s * 31 + c.charCodeAt(0)) | 0;
  return () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 0) % 100000) / 100000; };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- events
const handlers = new Map();
export async function listen(ev, fn) {
  if (!handlers.has(ev)) handlers.set(ev, new Set());
  handlers.get(ev).add(fn);
  return () => handlers.get(ev).delete(fn);
}
function emit(ev, payload) { handlers.get(ev)?.forEach((f) => f(payload)); }
function log(level, cat, msg) {
  const e = { ts: Date.now(), level, cat, msg };
  logs.push(e);
  emit('log', e);
}

// ---------------------------------------------------------------- static data
const CATS = [
  ['user_temp', 'system', 'safe', false], ['windows_temp', 'system', 'safe', true], ['recycle_bin', 'system', 'moderate', false],
  ['thumbnails', 'system', 'safe', false], ['crash_dumps', 'system', 'safe', false], ['error_reports', 'system', 'safe', false],
  ['windows_update', 'system', 'moderate', true], ['delivery_optimization', 'system', 'safe', true], ['windows_logs', 'system', 'safe', true],
  ['inet_cache', 'system', 'safe', false], ['store_app_temp', 'system', 'safe', false], ['onedrive_logs', 'system', 'safe', false],
  ['prefetch', 'system', 'expert', true], ['chrome', 'browsers', 'safe', false], ['edge', 'browsers', 'safe', false],
  ['brave', 'browsers', 'safe', false], ['vivaldi', 'browsers', 'safe', false], ['opera', 'browsers', 'safe', false],
  ['firefox', 'browsers', 'safe', false], ['discord', 'apps', 'safe', false], ['spotify', 'apps', 'safe', false],
  ['teams', 'apps', 'safe', false], ['slack', 'apps', 'safe', false], ['messengers', 'apps', 'safe', false],
  ['adobe_media_cache', 'apps', 'moderate', false], ['directx_shader', 'gaming', 'safe', false], ['nvidia_shader', 'gaming', 'safe', false],
  ['amd_shader', 'gaming', 'safe', false], ['intel_shader', 'gaming', 'safe', false], ['steam_cache', 'gaming', 'safe', false],
  ['steam_shader', 'gaming', 'moderate', false], ['epic_cache', 'gaming', 'safe', false], ['npm_cache', 'dev', 'moderate', false],
  ['yarn_cache', 'dev', 'moderate', false], ['pip_cache', 'dev', 'safe', false], ['nuget_cache', 'dev', 'moderate', false],
  ['gradle_cache', 'dev', 'moderate', false], ['cargo_cache', 'dev', 'moderate', false], ['go_cache', 'dev', 'safe', false],
  ['vscode_cache', 'dev', 'safe', false], ['jetbrains_cache', 'dev', 'moderate', false], ['recent_items', 'privacy', 'moderate', false],
];
const QUICK = ['user_temp', 'windows_temp', 'crash_dumps', 'error_reports', 'inet_cache', 'store_app_temp', 'onedrive_logs', 'delivery_optimization', 'directx_shader'];
const PRESETS = {
  quick: QUICK,
  deep: [...QUICK, 'thumbnails', 'windows_update', 'windows_logs', 'recycle_bin', 'chrome', 'edge', 'brave', 'vivaldi', 'opera', 'firefox', 'discord', 'spotify', 'teams', 'slack', 'messengers', 'nvidia_shader', 'amd_shader', 'intel_shader', 'steam_cache', 'epic_cache', 'vscode_cache', 'pip_cache', 'go_cache'],
  gamer: ['user_temp', 'windows_temp', 'crash_dumps', 'error_reports', 'directx_shader', 'nvidia_shader', 'amd_shader', 'intel_shader', 'steam_cache', 'epic_cache', 'discord'],
  developer: ['user_temp', 'windows_temp', 'crash_dumps', 'npm_cache', 'yarn_cache', 'pip_cache', 'nuget_cache', 'gradle_cache', 'cargo_cache', 'go_cache', 'vscode_cache', 'jetbrains_cache'],
  privacy: ['user_temp', 'thumbnails', 'inet_cache', 'recent_items', 'chrome', 'edge', 'brave', 'vivaldi', 'opera', 'firefox'],
  max: CATS.map((c) => c[0]),
};
const CAT_PATHS = {
  user_temp: 'C:\\Users\\Demo\\AppData\\Local\\Temp', windows_temp: 'C:\\Windows\\Temp', chrome: 'C:\\Users\\Demo\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cache',
  edge: 'C:\\Users\\Demo\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cache', windows_update: 'C:\\Windows\\SoftwareDistribution\\Download',
  nvidia_shader: 'C:\\Users\\Demo\\AppData\\Local\\NVIDIA\\DXCache', npm_cache: 'C:\\Users\\Demo\\AppData\\Local\\npm-cache\\_cacache',
};

function defaultSettings() {
  return {
    mode: qs.get('mode') || 'easy', language: qs.get('lang') || 'sr', theme: qs.get('theme') || 'system', accent: qs.get('accent') || 'blue',
    material: 'acrylic', windowControls: qs.get('wc') || 'mac', reduceMotion: false,
    performance: { cpuLimit: 100, threads: 0, priority: 'below', ecoQos: false, backgroundIo: false },
    cleaning: { useRecycleBin: true, tempMinAgeHours: 24, dryRun: false, confirmBeforeDelete: true, defaultPreset: 'quick' },
    schedule: { enabled: false, time: '03:00', days: [0, 1, 2, 3, 4, 5, 6], action: 'both', preset: 'quick', useTaskScheduler: true, wakeToRun: false, onlyOnAc: true, cpuLimit: 25, lastRunDay: '' },
    scan: { topFiles: 1000, skipCloudPlaceholders: true, staleDays: 365, dupesMinSizeKb: 1024 },
    minimizeToTray: true, startWithWindows: false, logLevel: 'info', logRetentionDays: 30,
    enabledCategories: [...QUICK], exclusions: [], customRules: [], onboarded: !qs.has('onboard'), lastSeenTs: 0,
  };
}
let settings = defaultSettings();

const drives = [
  { root: 'C:\\', label: 'Windows', fs: 'NTFS', kind: 'fixed', total: 476 * GB, free: 31.4 * GB, system: true },
  { root: 'D:\\', label: 'Data', fs: 'NTFS', kind: 'fixed', total: 931 * GB, free: 402 * GB, system: false },
  { root: 'E:\\', label: 'Projects', fs: 'NTFS', kind: 'fixed', total: 1863 * GB, free: 1210 * GB, system: false },
];

const history = [];
{
  const r = rng('hist');
  for (let d = 13; d >= 0; d--) {
    if (r() < 0.45) continue;
    history.push({ ts: now - d * 86400000 - 5 * 3600000, kind: 'clean', trigger: r() < 0.6 ? 'scheduled' : 'manual', preset: r() < 0.7 ? 'quick' : 'deep', bytes: Math.round((0.2 + r() * 3.5) * GB), files: Math.round(800 + r() * 9000), durationMs: Math.round(900 + r() * 6000), dryRun: false, details: [['user_temp', 1.2 * GB], ['chrome', 640 * MB]] });
    if (r() < 0.4) history.push({ ts: now - d * 86400000 - 4 * 3600000, kind: 'scan', trigger: 'scheduled', preset: null, bytes: 412 * GB, files: 1830000, durationMs: 9400, dryRun: false, details: [] });
  }
}
function summary() {
  const cleans = history.filter((h) => h.kind === 'clean');
  return {
    totalFreed: cleans.reduce((a, h) => a + h.bytes, 0), totalFiles: cleans.reduce((a, h) => a + h.files, 0), cleanups: cleans.length,
    lastClean: cleans.length ? Math.max(...cleans.map((h) => h.ts)) : null, lastScan: lastScanTs,
  };
}
let lastScanTs = now - 7 * 3600000;
let recycle = { bytes: 3.7 * GB, items: 412 };
const logs = [];
[['info', 'app', 'Lumina 1.0.0 started (16 logical cores, admin: false)'], ['info', 'scan', 'Loaded cached scan of C:\\ (412 GB, 1,830,224 files)'], ['debug', 'throttle', 'cpu limit 100% → duty 1.00'], ['info', 'junk', 'Junk scan: 42 categories, 6.8 GB in 1.2 s'], ['warn', 'junk', 'C:\\Windows\\Temp: access denied (needs admin)']].forEach(([l, c, m], i) => logs.push({ ts: now - (60 - i) * 1000, level: l, cat: c, msg: m }));

// ---------------------------------------------------------------- synthetic file tree
const KINDS = ['video', 'image', 'audio', 'document', 'archive', 'diskimage', 'installer', 'app', 'dev', 'game', 'temp', 'other'];
const EXT = { video: ['mp4', 'mkv', 'mov'], image: ['jpg', 'png', 'heic'], audio: ['mp3', 'flac'], document: ['pdf', 'docx', 'xlsx'], archive: ['zip', '7z', 'rar'], diskimage: ['iso', 'vhdx'], installer: ['msi', 'exe'], app: ['dll', 'exe'], dev: ['rlib', 'pdb', 'js'], game: ['pak', 'bundle'], temp: ['tmp', 'log'], other: ['dat', 'bin'] };
const WORDS = ['Projekat', 'Leto', 'Snimak', 'Backup', 'Final', 'Render', 'Export', 'Prezentacija', 'Odmor', 'Rodjendan', 'Setup', 'Data', 'Cache', 'Assets', 'Archive', 'Izvestaj', 'Slike', 'Klip', 'Montaza', 'Raw'];

function N(name, size, children = [], opts = {}) { return { name, ownSize: size, children, gen: opts.gen, kind: opts.kind || 'other', flags: opts.flags || 0 }; }
const TREE = N('C:\\', 0, [
  N('Users', 0, [N('Demo', 0, [
    N('AppData', 0, [
      N('Local', 0, [N('Temp', 4.1 * GB, [], { kind: 'temp', gen: 1 }), N('Google', 6.3 * GB, [], { gen: 2 }), N('Microsoft', 9.8 * GB, [], { gen: 2 }), N('Packages', 7.2 * GB, [], { gen: 2 }), N('npm-cache', 3.4 * GB, [], { kind: 'dev', gen: 2 }), N('NVIDIA', 2.1 * GB, [], { gen: 1 }), N('Discord', 1.2 * GB, [], { gen: 1 })]),
      N('Roaming', 0, [N('Spotify', 2.4 * GB, [], { gen: 1, kind: 'audio' }), N('Code', 1.9 * GB, [], { gen: 2 }), N('Adobe', 5.6 * GB, [], { gen: 2 })]),
      N('LocalLow', 1.1 * GB, [], { gen: 2 }),
    ]),
    N('Videos', 0, [N('OBS', 38 * GB, [], { kind: 'video', gen: 1 }), N('Montaza 2026', 24 * GB, [], { kind: 'video', gen: 2 }), N('Telefon', 11 * GB, [], { kind: 'video', gen: 1 })]),
    N('Downloads', 22.6 * GB, [], { kind: 'installer', gen: 1 }),
    N('Pictures', 0, [N('Camera Roll', 14 * GB, [], { kind: 'image', gen: 2 }), N('Screenshots', 3.2 * GB, [], { kind: 'image', gen: 1 })]),
    N('Documents', 0, [N('Posao', 6.4 * GB, [], { kind: 'document', gen: 2 }), N('Fakultet', 2.9 * GB, [], { kind: 'document', gen: 2 })]),
    N('Projects', 0, [N('web-shop', 0, [N('node_modules', 1.8 * GB, [], { kind: 'dev', gen: 2, flags: 4 }), N('src', 0.12 * GB, [], { kind: 'dev', gen: 2 })]), N('rust-engine', 0, [N('target', 14.2 * GB, [], { kind: 'dev', gen: 2, flags: 4 }), N('src', 0.05 * GB, [], { kind: 'dev', gen: 1 })]), N('mobile-app', 0, [N('node_modules', 1.1 * GB, [], { kind: 'dev', gen: 2, flags: 4 })])]),
    N('OneDrive', 8.5 * GB, [], { kind: 'document', gen: 2 }),
    N('Music', 12.3 * GB, [], { kind: 'audio', gen: 2 }),
  ])]),
  N('Windows', 0, [N('WinSxS', 11.8 * GB, [], { gen: 2, kind: 'app' }), N('System32', 7.4 * GB, [], { gen: 2, kind: 'app' }), N('SoftwareDistribution', 4.6 * GB, [], { gen: 1 }), N('Installer', 6.1 * GB, [], { gen: 1, kind: 'installer' }), N('Temp', 0.9 * GB, [], { gen: 1, kind: 'temp', flags: 1 })]),
  N('Program Files', 0, [N('Adobe', 9.4 * GB, [], { gen: 2, kind: 'app' }), N('NVIDIA Corporation', 2.8 * GB, [], { gen: 1, kind: 'app' }), N('Microsoft Office', 4.2 * GB, [], { gen: 2, kind: 'app' }), N('Docker', 3.6 * GB, [], { gen: 2, kind: 'app' }), N('WindowsApps', 18.5 * GB, [], { gen: 2, kind: 'app', flags: 1 })]),
  N('Program Files (x86)', 0, [N('Steam', 0, [N('steamapps', 0, [N('common', 0, [N('Cyberpunk 2077', 71 * GB, [], { gen: 2, kind: 'game' }), N('Baldurs Gate 3', 122 * GB, [], { gen: 2, kind: 'game' }), N('Counter-Strike 2', 34 * GB, [], { gen: 2, kind: 'game' })]), N('shadercache', 3.1 * GB, [], { gen: 1 })])])]),
  N('ProgramData', 7.9 * GB, [], { gen: 2 }),
  N('$Recycle.Bin', 3.7 * GB, [], { gen: 1, flags: 1 }),
], {});
TREE.ownSize = 16 * GB + 12.7 * GB; // pagefile + hiberfil

function expand(n, path) {
  if (n.gen && !n.expanded) {
    n.expanded = true;
    const r = rng(path);
    const total = n.ownSize;
    if (n.gen > 1 && total > 200 * MB) {
      const k = 3 + Math.floor(r() * 6);
      let left = total * (0.75 + r() * 0.2);
      for (let i = 0; i < k; i++) {
        const part = i === k - 1 ? left : left * (0.25 + r() * 0.45);
        left -= part;
        n.children.push(N(`${WORDS[Math.floor(r() * WORDS.length)]} ${i + 1}`, part, [], { gen: part > 1 * GB ? 2 : 1, kind: n.kind, flags: n.flags & 1 }));
      }
      n.ownSize = total - n.children.reduce((a, c) => a + c.ownSize, 0);
    }
  }
}
function finalize(n, path) {
  expand(n, path);
  n.children.forEach((c) => finalize(c, `${path}\\${c.name}`));
  n.children.sort((a, b) => b.size - a.size || 0);
  n.size = n.ownSize + n.children.reduce((a, c) => a + c.size, 0);
  n.children.sort((a, b) => b.size - a.size);
  n.ownFiles = Math.max(n.ownSize > 0 ? 1 : 0, Math.round(n.ownSize / (n.kind === 'video' ? 900 * MB : n.kind === 'temp' ? 2 * MB : 6 * MB)));
  n.files = n.ownFiles + n.children.reduce((a, c) => a + c.files, 0);
  n.dirs = n.children.length + n.children.reduce((a, c) => a + c.dirs, 0);
  n.newest = nowS - Math.floor(rng(path)() * 400 * 86400);
}
finalize(TREE, 'C:');

function nodeAt(idx) {
  let n = TREE;
  const names = [];
  for (const i of idx) {
    n = n.children[i];
    if (!n) throw new Error('not_found');
    names.push(n.name);
  }
  return { n, names };
}
function exportNode(n, i, depth, minFrac, maxChildren, total) {
  const out = { i, name: n.name, size: n.size, files: n.files, dirs: n.dirs, ownSize: n.ownSize, ownFiles: n.ownFiles, newest: n.newest, flags: n.flags, hasChildren: n.children.length > 0, children: [], restSize: 0, restCount: 0 };
  if (depth <= 0) return out;
  n.children.forEach((c, ci) => {
    if (out.children.length < maxChildren && c.size >= minFrac * total) out.children.push(exportNode(c, ci, depth - 1, minFrac, maxChildren, total));
    else { out.restSize += c.size; out.restCount++; }
  });
  return out;
}
function fileName(kind, r) {
  const ext = EXT[kind][Math.floor(r() * EXT[kind].length)];
  return `${WORDS[Math.floor(r() * WORDS.length)]}_${Math.floor(r() * 9000 + 1000)}.${ext}`;
}

const LARGE = [];
{
  const r = rng('large');
  const walk = (n, path) => {
    const p = path ? `${path}\\${n.name}` : 'C:';
    if (n.ownSize > 50 * MB) {
      const cnt = Math.min(8, Math.max(1, Math.round(n.ownSize / (2 * GB))));
      for (let i = 0; i < cnt; i++) {
        const kind = n.kind === 'other' && r() < 0.5 ? KINDS[Math.floor(r() * KINDS.length)] : n.kind;
        LARGE.push({ path: `${p}\\${fileName(kind, r)}`, size: Math.round((n.ownSize / cnt) * (0.4 + r() * 0.6)), modified: nowS - Math.floor(r() * 900 * 86400), kind: KINDS.indexOf(kind) });
      }
    }
    n.children.forEach((c) => walk(c, p));
  };
  TREE.children.forEach((c) => walk(c, 'C:'));
  LARGE.push({ path: 'C:\\hiberfil.sys', size: 12.7 * GB, modified: nowS - 3600, kind: 11 }, { path: 'C:\\pagefile.sys', size: 16 * GB, modified: nowS - 3600, kind: 11 });
  LARGE.sort((a, b) => b.size - a.size);
}

function scanSummary() {
  const kinds = KINDS.map((k, i) => {
    const f = LARGE.filter((x) => x.kind === i);
    return { kind: k, bytes: f.reduce((a, x) => a + x.size, 0) * 1.15, count: f.length * 37 };
  });
  const consumers = [];
  const walk = (n, idx, path) => {
    if (n.size > 4 * GB && (!n.children.length || n.children[0].size < n.size * 0.6)) consumers.push({ path, idx, size: n.size, files: n.files, newest: n.newest * 1000 });
    else n.children.forEach((c, i) => walk(c, [...idx, i], `${path}\\${c.name}`));
  };
  TREE.children.forEach((c, i) => walk(c, [i], `C:\\${c.name}`));
  consumers.sort((a, b) => b.size - a.size);
  return {
    started: lastScanTs, durationMs: 8412, cancelled: false, roots: ['C:\\'], virtualRoot: false,
    files: TREE.files, dirs: TREE.dirs, bytes: TREE.size, denied: 37, admin: false, kinds,
    staleBytes: 61 * GB, staleCount: 18422, cloudBytes: 14.2 * GB, cloudCount: 2331,
    devDirs: [
      { path: 'C:\\Users\\Demo\\Projects\\rust-engine\\target', kind: 'rust_target', size: 14.2 * GB, newest: nowS - 200 * 86400 },
      { path: 'C:\\Users\\Demo\\Projects\\web-shop\\node_modules', kind: 'node_modules', size: 1.8 * GB, newest: nowS - 12 * 86400 },
      { path: 'C:\\Users\\Demo\\Projects\\mobile-app\\node_modules', kind: 'node_modules', size: 1.1 * GB, newest: nowS - 140 * 86400 },
    ],
    special: [{ path: 'C:\\hiberfil.sys', kind: 'hiberfil', size: 12.7 * GB }, { path: 'C:\\pagefile.sys', kind: 'pagefile', size: 16 * GB }],
    consumers: consumers.slice(0, 20),
  };
}
let scanLoaded = !qs.has('noscan');

// ---------------------------------------------------------------- junk
let junk = null;
function junkResult(id) {
  const r = rng('junk' + id);
  const [, group, safety, admin] = CATS.find((c) => c[0] === id) || [id, 'custom', 'safe', false];
  const present = r() < 0.75 || id === 'user_temp' || id === 'chrome';
  const bytes = id === 'recycle_bin' ? recycle.bytes : present ? Math.round((r() ** 2) * (id === 'user_temp' ? 4 * GB : id === 'windows_update' ? 3 * GB : 1.2 * GB)) : 0;
  const files = bytes ? Math.round(bytes / (300 * 1024) + r() * 50) : 0;
  const root = CAT_PATHS[id] || `C:\\Users\\Demo\\AppData\\Local\\${id}`;
  const preview = bytes ? Array.from({ length: 6 }, (_, i) => ({ path: `${root}\\${fileName(i % 2 ? 'temp' : 'other', r)}`, size: Math.round(bytes / (3 + i * 2)), modified: nowS - Math.floor(r() * 60 * 86400) })) : [];
  return { id, group, safety, admin, name: null, bytes, files, roots: [root], denied: admin, preview };
}

// ---------------------------------------------------------------- dupes
let dupes = null;
function makeDupes() {
  const r = rng('dupes');
  const groups = [];
  const dirs = ['C:\\Users\\Demo\\Pictures\\Camera Roll', 'C:\\Users\\Demo\\Downloads', 'C:\\Users\\Demo\\OneDrive\\Slike', 'D:\\Backup\\Telefon', 'C:\\Users\\Demo\\Videos\\Telefon', 'C:\\Users\\Demo\\Desktop'];
  for (let g = 0; g < 26; g++) {
    const kind = ['image', 'video', 'document', 'archive', 'installer'][Math.floor(r() * 5)];
    const name = fileName(kind, r);
    const size = Math.round((kind === 'video' ? 600 : kind === 'image' ? 6 : 40) * MB * (0.3 + r()));
    const n = 2 + Math.floor(r() * 2.4);
    const files = Array.from({ length: n }, (_, i) => ({ path: `${dirs[(g + i * 2) % dirs.length]}\\${name}`, modified: nowS - Math.floor(r() * 700 * 86400) }));
    groups.push({ size, hash: Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join(''), files, wasted: size * (n - 1) });
  }
  groups.sort((a, b) => b.wasted - a.wasted);
  return { groups, wasted: groups.reduce((a, g) => a + g.wasted, 0), scanned: 48211, hashedBytes: 9.4 * GB, durationMs: 6231, cancelled: false };
}

// ---------------------------------------------------------------- running tasks
const running = { scan: false, junk: false, dupes: false, action: false };
let cancelFlags = {};
let cpuLimit = 100;

async function runScan(roots) {
  running.scan = true;
  cancelFlags.scan = false;
  const t0 = Date.now();
  const total = TREE.files;
  const r = rng('scanprog' + t0);
  log('info', 'scan', `Scan started: ${roots.join(', ')} (16 threads, cpu limit ${cpuLimit}%)`);
  for (let i = 1; i <= 30; i++) {
    await sleep(140 * (100 / Math.max(25, cpuLimit)));
    if (cancelFlags.scan) { running.scan = false; log('warn', 'scan', 'Scan cancelled'); emit('scan-done', { cancelled: true }); return; }
    const f = i / 30;
    emit('scan-progress', { files: Math.round(total * f), dirs: Math.round(TREE.dirs * f), bytes: Math.round(TREE.size * f), current: `C:\\Users\\Demo\\AppData\\Local\\Packages\\Microsoft.${WORDS[Math.floor(r() * WORDS.length)]}_8wekyb3d8bbwe\\LocalCache`, elapsedMs: Date.now() - t0, cpu: Math.min(cpuLimit, 70 + r() * 30) * 0.98, memMb: 38 + f * 40, limit: cpuLimit, threads: 16 });
  }
  running.scan = false;
  lastScanTs = t0;
  scanLoaded = true;
  const s = { ...scanSummary(), started: t0, durationMs: Date.now() - t0 };
  history.push({ ts: Date.now(), kind: 'scan', trigger: 'manual', preset: null, bytes: s.bytes, files: s.files, durationMs: s.durationMs, dryRun: false, details: [] });
  log('info', 'scan', `Scan finished: ${s.files} files in ${s.durationMs} ms`);
  emit('scan-done', s);
}

async function runJunk(ids) {
  running.junk = true;
  const res = [];
  for (let i = 0; i < ids.length; i++) {
    await sleep(25);
    const r = junkResult(ids[i]);
    res.push(r);
    emit('junk-progress', { id: r.id, done: i + 1, total: ids.length, bytes: r.bytes, files: r.files });
  }
  junk = res;
  running.junk = false;
  const bytes = res.reduce((a, r) => a + r.bytes, 0);
  log('info', 'junk', `Junk scan: ${ids.length} categories, ${(bytes / GB).toFixed(2)} GB`);
  emit('junk-done', { results: res, bytes, durationMs: ids.length * 25 });
}

async function runClean(ids, preset) {
  const t0 = Date.now();
  const cats = [];
  for (let i = 0; i < ids.length; i++) {
    await sleep(90);
    const j = junk?.find((x) => x.id === ids[i]);
    const freed = j ? Math.round(j.bytes * 0.94) : 0;
    cats.push({ id: ids[i], freed, deleted: j ? Math.round(j.files * 0.94) : 0, skipped: j ? Math.round(j.files * 0.06) : 0, dirsRemoved: 3 });
    if (j) { j.bytes -= freed; j.files = Math.round(j.files * 0.06); j.preview = j.preview.slice(0, 1); }
    if (ids[i] === 'recycle_bin') recycle = { bytes: 0, items: 0 };
    emit('clean-progress', { id: ids[i], done: i + 1, total: ids.length, freed });
  }
  const rep = { freed: cats.reduce((a, c) => a + c.freed, 0), deleted: cats.reduce((a, c) => a + c.deleted, 0), skipped: cats.reduce((a, c) => a + c.skipped, 0), durationMs: Date.now() - t0, dryRun: settings.cleaning.dryRun, cancelled: false, trigger: 'manual', preset: preset || null, categories: cats };
  history.push({ ts: Date.now(), kind: 'clean', trigger: 'manual', preset: preset || 'custom', bytes: rep.freed, files: rep.deleted, durationMs: rep.durationMs, dryRun: rep.dryRun, details: cats.map((c) => [c.id, c.freed]) });
  log('info', 'clean', `Cleaned ${(rep.freed / GB).toFixed(2)} GB (${rep.deleted} files, ${rep.skipped} skipped)`);
  emit('clean-done', rep);
}

async function runDupes() {
  running.dupes = true;
  cancelFlags.dupes = false;
  for (let i = 0; i <= 24; i++) {
    await sleep(150);
    if (cancelFlags.dupes) { running.dupes = false; dupes = { ...makeDupes(), groups: [], cancelled: true }; emit('dupes-done', dupes); return; }
    emit('dupes-progress', { phase: i < 8 ? 0 : i < 15 ? 1 : 2, files: Math.min(48211, i * 4000), candidates: 1200, hashed: i * 50, hashedBytes: i * 0.4 * GB, cpu: 60 });
  }
  running.dupes = false;
  dupes = makeDupes();
  emit('dupes-done', dupes);
}

function insights() {
  const sum = junk ? junk.filter((r) => r.id !== 'recycle_bin').reduce((a, r) => a + r.bytes, 0) : null;
  const list = [
    { id: 'low_space', severity: 'warn', bytes: drives[0].free, count: Math.round(drives[0].free / drives[0].total * 1000), path: 'C:\\', action: null, admin: false },
  ];
  if (sum > 100 * MB) list.push({ id: 'junk', severity: 'tip', bytes: sum, count: 0, path: null, action: 'clean', admin: false });
  if (recycle.bytes > 0) list.push({ id: 'recycle_bin', severity: 'tip', bytes: recycle.bytes, count: recycle.items, path: null, action: 'empty_recycle_bin', admin: false });
  if (!scanLoaded) list.push({ id: 'no_scan', severity: 'info', bytes: 0, count: 0, path: null, action: 'scan', admin: false });
  else {
    list.push(
      { id: 'hiberfil', severity: 'tip', bytes: 12.7 * GB, count: 0, path: 'C:\\hiberfil.sys', action: 'hibernate_off', admin: true },
      { id: 'pagefile', severity: 'tip', bytes: 16 * GB, count: 0, path: 'C:\\pagefile.sys', action: 'pagefile_settings', admin: false },
      { id: 'dev', severity: 'tip', bytes: 17.1 * GB, count: 3, path: null, action: 'dev', admin: false },
      { id: 'downloads', severity: 'tip', bytes: 22.6 * GB, count: 9.3 * GB, path: 'C:\\Users\\Demo\\Downloads', action: 'lens:C:\\Users\\Demo\\Downloads', admin: false },
      { id: 'videos', severity: 'info', bytes: 73 * GB, count: 184, path: null, action: 'large:video', admin: false },
      { id: 'games', severity: 'info', bytes: 227 * GB, count: 3, path: null, action: null, admin: false },
      { id: 'winsxs', severity: 'info', bytes: 11.8 * GB, count: 0, path: null, action: 'dism_cleanup', admin: true },
      { id: 'stale', severity: 'info', bytes: 61 * GB, count: 18422, path: null, action: null, admin: false },
      { id: 'denied', severity: 'info', bytes: 0, count: 37, path: null, action: 'elevate', admin: false },
    );
  }
  list.push({ id: 'dupes', severity: 'info', bytes: 0, count: 0, path: null, action: 'dupes', admin: false });
  // Same formula as insights::health in Rust (60 + 25 + 15 points).
  const freePct = (drives[0].free / drives[0].total) * 100;
  const space = Math.floor(freePct >= 30 ? 60 : freePct <= 3 ? 0 : ((freePct - 3) / 27) * 60);
  const junkScore = sum === null ? 15 : sum < 512 * MB ? 25 : Math.floor(25 - Math.min(20, (sum / GB) * 2));
  const lastClean = summary().lastClean;
  const days = lastClean ? (now - lastClean) / 86400000 : 999;
  const care = days <= 7 ? 15 : days <= 30 ? 10 : 5;
  return { insights: list, health: { score: Math.min(100, space + junkScore + care), freePct, space, junk: junkScore, care }, drives, junkBytes: sum };
}

// ---------------------------------------------------------------- command router
export async function invoke(cmd, a = {}) {
  await sleep(cmd === 'get_tree' ? 30 : 8);
  switch (cmd) {
    case 'get_bootstrap':
      return {
        settings: structuredClone(settings),
        system: { admin: false, cores: 16, version: '1.0.0', exe: 'C:\\Users\\Demo\\AppData\\Local\\Lumina\\lumina.exe', dataDir: 'C:\\Users\\Demo\\AppData\\Local\\Lumina', logsDir: 'C:\\Users\\Demo\\AppData\\Local\\Lumina\\logs', systemDrive: 'C:\\', userProfile: 'C:\\Users\\Demo', computer: 'DESKTOP-LUMINA' },
        drives, categories: [...CATS.map(([id, group, safety, admin]) => ({ id, group, safety, admin, name: null })), ...settings.customRules.map((r) => ({ id: 'custom:' + r.id, group: 'custom', safety: 'moderate', admin: false, name: r.name }))],
        presets: Object.entries(PRESETS).map(([id, categories]) => ({ id, categories })),
        history: [...history], summary: summary(), scanMeta: null, scanLoaded, recycleBytes: recycle.bytes, recycleItems: recycle.items,
        away: qs.has('away') ? history.slice(-2) : [], schedule: { registered: false, nextRun: null, error: null }, running: { ...running },
      };
    case 'app_ready': return null;
    case 'save_settings': settings = structuredClone(a.settings); cpuLimit = settings.performance.cpuLimit; return structuredClone(settings);
    case 'reset_settings': settings = { ...defaultSettings(), onboarded: true }; return structuredClone(settings);
    case 'set_cpu_limit': cpuLimit = a.pct; return null;
    case 'get_drives': return drives;
    case 'start_scan': if (running.scan) throw 'busy'; runScan(a.roots); return null;
    case 'cancel_task': cancelFlags[a.kind] = true; return null;
    case 'get_scan_summary': return scanLoaded ? scanSummary() : null;
    case 'get_tree': {
      const { n, names } = nodeAt(a.idx);
      return { node: exportNode(n, a.idx[a.idx.length - 1] || 0, a.depth, a.minFrac, a.maxChildren, n.size), path: ['C:', ...names].join('\\') + (names.length ? '' : '\\'), crumbs: ['C:\\', ...names], virtualRoot: false };
    }
    case 'find_in_tree': {
      const parts = a.path.replace(/^C:\\?/i, '').split('\\').filter(Boolean);
      const idx = [];
      let n = TREE;
      for (const p of parts) {
        const i = n.children.findIndex((c) => c.name.toLowerCase() === p.toLowerCase());
        if (i < 0) break;
        idx.push(i); n = n.children[i];
      }
      return idx;
    }
    case 'list_dir_files': {
      const { n, names } = nodeAt(a.idx);
      const r = rng('files' + names.join('/'));
      const cnt = Math.min(a.limit, n.ownFiles, 40);
      let left = n.ownSize;
      const files = [];
      for (let i = 0; i < cnt; i++) {
        const sz = i === cnt - 1 ? left * 0.5 : left * (0.15 + r() * 0.3);
        left -= sz;
        const kind = n.kind === 'other' ? KINDS[Math.floor(r() * KINDS.length)] : n.kind;
        files.push({ name: fileName(kind, r), size: Math.round(sz), modified: nowS - Math.floor(r() * 500 * 86400), kind: KINDS.indexOf(kind), cloud: names.includes('OneDrive') && r() < 0.4 });
      }
      if (!names.length) files.unshift({ name: 'pagefile.sys', size: 16 * GB, modified: nowS, kind: 11, cloud: false }, { name: 'hiberfil.sys', size: 12.7 * GB, modified: nowS, kind: 11, cloud: false });
      files.sort((x, y) => y.size - x.size);
      return { path: ['C:', ...names].join('\\'), files: files.slice(0, a.limit), restSize: Math.max(0, Math.round(left)), restCount: Math.max(0, n.ownFiles - cnt) };
    }
    case 'get_large_files': {
      if (!scanLoaded) throw 'no_scan';
      return a.kind === 'all' ? LARGE.slice(0, 1000) : LARGE.filter((f) => f.kind === KINDS.indexOf(a.kind));
    }
    case 'get_insights': return insights();
    case 'junk_scan': if (running.junk) throw 'busy'; runJunk(a.ids); return null;
    case 'junk_clean': runClean(a.ids, a.preset); return null;
    case 'get_junk_results': return junk;
    case 'dupes_start': if (running.dupes) throw 'busy'; runDupes(); return null;
    case 'get_dupes': return dupes;
    case 'default_dupe_roots': return ['C:\\Users\\Demo\\Pictures', 'C:\\Users\\Demo\\Videos', 'C:\\Users\\Demo\\Downloads', 'C:\\Users\\Demo\\Documents'];
    case 'delete_items': {
      const outcomes = a.paths.map((p) => {
        const f = LARGE.find((x) => x.path === p);
        return { path: p, ok: true, size: f?.size || Math.round(200 * MB), error: null };
      });
      a.paths.forEach((p) => { const i = LARGE.findIndex((x) => x.path === p); if (i >= 0) LARGE.splice(i, 1); });
      const freed = outcomes.reduce((s, o) => s + o.size, 0);
      log('info', 'delete', `Moved ${outcomes.length} items to Recycle Bin (${(freed / GB).toFixed(2)} GB)`);
      return { freed, ok: outcomes.length, failed: 0, dryRun: settings.cleaning.dryRun, outcomes };
    }
    case 'reveal_path': case 'open_path': log('debug', 'shell', `${cmd} ${a.path}`); return null;
    case 'recycle_info': return recycle;
    case 'system_action': {
      if (['hibernate_off', 'dism_cleanup', 'restore_point'].includes(a.kind)) throw 'needs_admin';
      setTimeout(() => {
        if (a.kind === 'empty_recycle_bin') recycle = { bytes: 0, items: 0 };
        emit('action-done', { kind: a.kind, ok: true, output: '' });
      }, 700);
      return null;
    }
    case 'get_logs': return [...logs];
    case 'list_log_files': return [{ name: 'lumina-2026-12-02.log', size: 48211 }, { name: 'lumina-2026-12-01.log', size: 120344 }];
    case 'open_logs_folder': case 'clear_session_logs': if (cmd === 'clear_session_logs') logs.length = 0; return null;
    case 'export_logs': return 'C:\\Users\\Demo\\Downloads\\lumina-logs.txt';
    case 'get_history': return [...history];
    case 'clear_history': history.length = 0; return null;
    case 'mark_seen': return null;
    case 'apply_schedule': {
      settings.schedule = a.schedule;
      const [h, m] = a.schedule.time.split(':').map(Number);
      const d = new Date(); d.setHours(h, m, 0, 0); if (d < new Date()) d.setDate(d.getDate() + 1);
      return { registered: a.schedule.enabled && a.schedule.useTaskScheduler, nextRun: a.schedule.enabled ? Math.floor(d / 1000) : null, error: null };
    }
    case 'run_scheduled_now': runJunk(PRESETS[settings.schedule.preset]).then(() => runClean(PRESETS[settings.schedule.preset], settings.schedule.preset)); return null;
    case 'restart_as_admin': return false;
    case 'live_stats': return { cpu: running.scan || running.dupes ? Math.min(cpuLimit, 60 + Math.random() * 30) : Math.random() * 1.5, memMb: 41 + Math.random() * 4, limit: cpuLimit, duty: 1, sleptMs: 0, running: { ...running } };
    case 'window_action': return null;
    case 'check_update':
      return qs.has('update')
        ? { available: true, current: '1.0.0', version: '1.1.0', notes: 'Demo', date: '2026-12-05' }
        : { available: false, current: '1.0.0', version: '1.0.0', notes: '', date: '' };
    case 'install_update': {
      const total = 9.4 * MB;
      for (let d = 0; d < total; d += total / 25) { emit('update-progress', { downloaded: Math.round(d), total, stage: 'download' }); await sleep(90); }
      emit('update-progress', { downloaded: total, total, stage: 'install' });
      await sleep(900);
      setTimeout(() => location.reload(), 600);
      return null;
    }
    default:
      console.warn('mock: unknown command', cmd, a);
      return null;
  }
}
