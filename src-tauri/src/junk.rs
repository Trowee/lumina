//! Junk cleaning: category definitions, presets, scanning and safe deletion.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use rayon::prelude::*;
use serde::Serialize;

use crate::settings::{CustomRule, Settings};
use crate::throttle::Throttle;
use crate::util::{self, enumerate_dir, expand_env, expand_glob_path, join, wild_match};
use crate::{log_debug, log_info, log_warn};

#[derive(Clone, Copy, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Safety {
    Safe,
    Moderate,
    Expert,
}

#[derive(Clone, Debug)]
pub struct Target {
    pub path: String,
    /// file name patterns; empty = all files
    pub patterns: Vec<String>,
    pub recursive: bool,
    /// override for minimum file age in hours (None = category default)
    pub min_age_hours: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct Category {
    pub id: String,
    pub group: &'static str,
    pub safety: Safety,
    pub admin: bool,
    /// honour the global "temp min age" setting
    pub age_sensitive: bool,
    pub targets: Vec<Target>,
    pub recycle_bin: bool,
    /// display name for custom rules (built-ins are translated in the UI)
    pub custom_name: Option<String>,
}

fn t(path: &str) -> Target {
    Target {
        path: path.into(),
        patterns: vec![],
        recursive: true,
        min_age_hours: None,
    }
}

fn tp(path: &str, patterns: &[&str], recursive: bool) -> Target {
    Target {
        path: path.into(),
        patterns: patterns.iter().map(|s| s.to_string()).collect(),
        recursive,
        min_age_hours: None,
    }
}

fn chromium(base: &str) -> Vec<Target> {
    let mut v = Vec::new();
    for sub in [
        "Cache",
        "Code Cache",
        "GPUCache",
        "DawnCache",
        "DawnGraphiteCache",
        "DawnWebGPUCache",
        "Service Worker\\ScriptCache",
    ] {
        v.push(t(&format!("{base}\\*\\{sub}")));
    }
    for sub in ["ShaderCache", "GrShaderCache", "GraphiteDawnCache"] {
        v.push(t(&format!("{base}\\{sub}")));
    }
    v
}

fn electron(base: &str) -> Vec<Target> {
    ["Cache", "Code Cache", "GPUCache", "DawnCache", "DawnGraphiteCache", "DawnWebGPUCache"]
        .iter()
        .map(|s| t(&format!("{base}\\{s}")))
        .collect()
}

fn cat(
    id: &str,
    group: &'static str,
    safety: Safety,
    admin: bool,
    age_sensitive: bool,
    targets: Vec<Target>,
) -> Category {
    Category {
        id: id.into(),
        group,
        safety,
        admin,
        age_sensitive,
        targets,
        recycle_bin: false,
        custom_name: None,
    }
}

fn steam_path() -> Option<String> {
    let hk = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
    let k = hk.open_subkey("Software\\Valve\\Steam").ok()?;
    let p: String = k.get_value("SteamPath").ok()?;
    Some(p.replace('/', "\\"))
}

pub fn builtin_categories() -> Vec<Category> {
    use Safety::*;
    let mut v = Vec::new();

    // ---------- System
    v.push(cat("user_temp", "system", Safe, false, true, vec![
        t("%TEMP%"),
        t("%LOCALAPPDATA%\\Temp"),
        t("%LOCALAPPDATA%\\SquirrelTemp"),
    ]));
    v.push(cat("windows_temp", "system", Safe, true, true, vec![t("%SystemRoot%\\Temp")]));
    let mut rb = cat("recycle_bin", "system", Moderate, false, false, vec![]);
    rb.recycle_bin = true;
    v.push(rb);
    v.push(cat("thumbnails", "system", Safe, false, false, vec![
        tp("%LOCALAPPDATA%\\Microsoft\\Windows\\Explorer", &["thumbcache_*.db", "iconcache_*.db"], false),
    ]));
    v.push(cat("crash_dumps", "system", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\CrashDumps"),
        t("%SystemRoot%\\Minidump"),
        tp("%SystemRoot%", &["MEMORY.DMP"], false),
        tp("%SystemRoot%\\LiveKernelReports", &["*.dmp"], true),
    ]));
    v.push(cat("error_reports", "system", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\Microsoft\\Windows\\WER"),
        t("%ProgramData%\\Microsoft\\Windows\\WER\\ReportArchive"),
        t("%ProgramData%\\Microsoft\\Windows\\WER\\ReportQueue"),
        t("%ProgramData%\\Microsoft\\Windows\\WER\\Temp"),
    ]));
    v.push(cat("windows_update", "system", Moderate, true, false, vec![
        t("%SystemRoot%\\SoftwareDistribution\\Download"),
    ]));
    v.push(cat("delivery_optimization", "system", Safe, true, false, vec![
        t("%SystemRoot%\\ServiceProfiles\\NetworkService\\AppData\\Local\\Microsoft\\Windows\\DeliveryOptimization\\Cache"),
    ]));
    let mut logs = cat("windows_logs", "system", Moderate, true, false, vec![
        tp("%SystemRoot%\\Logs", &["*.log", "*.etl", "*.cab", "*.old"], true),
        tp("%SystemRoot%\\Panther", &["*.log", "*.etl"], false),
        tp("%SystemRoot%\\System32\\LogFiles\\setupcln", &["*.log"], true),
    ]);
    for tg in logs.targets.iter_mut() {
        tg.min_age_hours = Some(24 * 7);
    }
    v.push(logs);
    v.push(cat("inet_cache", "system", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\Microsoft\\Windows\\INetCache"),
    ]));
    v.push(cat("store_app_temp", "system", Safe, false, true, vec![
        t("%LOCALAPPDATA%\\Packages\\*\\TempState"),
        t("%LOCALAPPDATA%\\Packages\\*\\AC\\Temp"),
        t("%LOCALAPPDATA%\\Packages\\*\\AC\\INetCache"),
    ]));
    v.push(cat("onedrive_logs", "system", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\Microsoft\\OneDrive\\logs"),
        t("%LOCALAPPDATA%\\Microsoft\\OneDrive\\setup\\logs"),
    ]));
    v.push(cat("prefetch", "system", Expert, true, false, vec![
        tp("%SystemRoot%\\Prefetch", &["*.pf"], false),
    ]));

    // ---------- Browsers
    v.push(cat("chrome", "browsers", Safe, false, false, chromium("%LOCALAPPDATA%\\Google\\Chrome\\User Data")));
    v.push(cat("edge", "browsers", Safe, false, false, chromium("%LOCALAPPDATA%\\Microsoft\\Edge\\User Data")));
    v.push(cat("brave", "browsers", Safe, false, false, chromium("%LOCALAPPDATA%\\BraveSoftware\\Brave-Browser\\User Data")));
    v.push(cat("vivaldi", "browsers", Safe, false, false, chromium("%LOCALAPPDATA%\\Vivaldi\\User Data")));
    let mut opera = Vec::new();
    for o in ["Opera Stable", "Opera GX Stable"] {
        opera.push(t(&format!("%LOCALAPPDATA%\\Opera Software\\{o}\\Cache")));
        opera.push(t(&format!("%LOCALAPPDATA%\\Opera Software\\{o}\\Default\\Cache")));
        opera.extend(electron(&format!("%APPDATA%\\Opera Software\\{o}")));
        opera.extend(electron(&format!("%APPDATA%\\Opera Software\\{o}\\Default")));
    }
    v.push(cat("opera", "browsers", Safe, false, false, opera));
    v.push(cat("firefox", "browsers", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\Mozilla\\Firefox\\Profiles\\*\\cache2"),
        t("%LOCALAPPDATA%\\Mozilla\\Firefox\\Profiles\\*\\startupCache"),
        t("%LOCALAPPDATA%\\Mozilla\\Firefox\\Profiles\\*\\thumbnails"),
        t("%LOCALAPPDATA%\\Mozilla\\Firefox\\Profiles\\*\\jumpListCache"),
    ]));

    // ---------- Apps
    let mut discord = Vec::new();
    for d in ["discord", "discordptb", "discordcanary"] {
        discord.extend(electron(&format!("%APPDATA%\\{d}")));
    }
    v.push(cat("discord", "apps", Safe, false, false, discord));
    v.push(cat("spotify", "apps", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\Spotify\\Data"),
        t("%LOCALAPPDATA%\\Spotify\\Browser\\Cache"),
        t("%LOCALAPPDATA%\\Packages\\SpotifyAB.SpotifyMusic_zpdnekdrzrea0\\LocalCache\\Spotify\\Data"),
    ]));
    let mut teams = electron("%APPDATA%\\Microsoft\\Teams");
    teams.push(t("%APPDATA%\\Microsoft\\Teams\\tmp"));
    teams.extend(chromium("%LOCALAPPDATA%\\Packages\\MSTeams_8wekyb3d8bbwe\\LocalCache\\Microsoft\\MSTeams\\EBWebView"));
    v.push(cat("teams", "apps", Safe, false, false, teams));
    let mut slack = electron("%APPDATA%\\Slack");
    slack.push(t("%APPDATA%\\Slack\\Service Worker\\CacheStorage"));
    v.push(cat("slack", "apps", Safe, false, false, slack));
    let mut zoomw = electron("%APPDATA%\\WhatsApp");
    zoomw.push(t("%APPDATA%\\Zoom\\logs"));
    zoomw.extend(electron("%APPDATA%\\Signal"));
    v.push(cat("messengers", "apps", Safe, false, false, zoomw));
    v.push(cat("adobe_media_cache", "apps", Moderate, false, false, vec![
        t("%APPDATA%\\Adobe\\Common\\Media Cache Files"),
        t("%APPDATA%\\Adobe\\Common\\Media Cache"),
        t("%APPDATA%\\Adobe\\Common\\Peak Files"),
    ]));

    // ---------- Gaming
    v.push(cat("directx_shader", "gaming", Safe, false, false, vec![t("%LOCALAPPDATA%\\D3DSCache")]));
    v.push(cat("nvidia_shader", "gaming", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\NVIDIA\\DXCache"),
        t("%LOCALAPPDATA%\\NVIDIA\\GLCache"),
        t("%LOCALAPPDATA%\\NVIDIA\\OptixCache"),
        t("%APPDATA%\\NVIDIA\\ComputeCache"),
        t("%LOCALAPPDATALOW%\\NVIDIA\\PerDriverVersion\\DXCache"),
        t("%ProgramData%\\NVIDIA Corporation\\NV_Cache"),
    ]));
    v.push(cat("amd_shader", "gaming", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\AMD\\DxCache"),
        t("%LOCALAPPDATA%\\AMD\\DxcCache"),
        t("%LOCALAPPDATA%\\AMD\\GLCache"),
        t("%LOCALAPPDATA%\\AMD\\VkCache"),
        t("%LOCALAPPDATALOW%\\AMD\\DxCache"),
    ]));
    v.push(cat("intel_shader", "gaming", Safe, false, false, vec![
        t("%LOCALAPPDATALOW%\\Intel\\ShaderCache"),
    ]));
    let mut steam = vec![t("%LOCALAPPDATA%\\Steam\\htmlcache")];
    let mut steam_shader = vec![];
    if let Some(sp) = steam_path() {
        steam.push(t(&format!("{sp}\\appcache\\httpcache")));
        steam.push(t(&format!("{sp}\\logs")));
        steam.push(t(&format!("{sp}\\dumps")));
        steam_shader.push(t(&format!("{sp}\\steamapps\\shadercache")));
    }
    v.push(cat("steam_cache", "gaming", Safe, false, false, steam));
    v.push(cat("steam_shader", "gaming", Moderate, false, false, steam_shader));
    v.push(cat("epic_cache", "gaming", Safe, false, false, vec![
        t("%LOCALAPPDATA%\\EpicGamesLauncher\\Saved\\webcache*"),
        t("%LOCALAPPDATA%\\EpicGamesLauncher\\Saved\\Logs"),
    ]));

    // ---------- Developer
    v.push(cat("npm_cache", "dev", Moderate, false, false, vec![
        t("%LOCALAPPDATA%\\npm-cache\\_cacache"),
        t("%LOCALAPPDATA%\\npm-cache\\_logs"),
    ]));
    v.push(cat("yarn_cache", "dev", Moderate, false, false, vec![t("%LOCALAPPDATA%\\Yarn\\Cache")]));
    v.push(cat("pip_cache", "dev", Safe, false, false, vec![t("%LOCALAPPDATA%\\pip\\Cache")]));
    v.push(cat("nuget_cache", "dev", Moderate, false, false, vec![
        t("%LOCALAPPDATA%\\NuGet\\v3-cache"),
        t("%LOCALAPPDATA%\\NuGet\\plugins-cache"),
    ]));
    v.push(cat("gradle_cache", "dev", Moderate, false, false, vec![t("%USERPROFILE%\\.gradle\\caches")]));
    v.push(cat("cargo_cache", "dev", Moderate, false, false, vec![
        t("%USERPROFILE%\\.cargo\\registry\\cache"),
    ]));
    v.push(cat("go_cache", "dev", Safe, false, false, vec![t("%LOCALAPPDATA%\\go-build")]));
    let mut code = Vec::new();
    for ed in ["Code", "Cursor", "Code - Insiders", "Windsurf"] {
        code.extend(electron(&format!("%APPDATA%\\{ed}")));
        code.push(t(&format!("%APPDATA%\\{ed}\\CachedData")));
        code.push(t(&format!("%APPDATA%\\{ed}\\CachedExtensionVSIXs")));
        code.push(t(&format!("%APPDATA%\\{ed}\\logs")));
    }
    v.push(cat("vscode_cache", "dev", Safe, false, false, code));
    v.push(cat("jetbrains_cache", "dev", Moderate, false, false, vec![
        t("%LOCALAPPDATA%\\JetBrains\\*\\caches"),
        t("%LOCALAPPDATA%\\JetBrains\\*\\log"),
    ]));

    // ---------- Privacy
    v.push(cat("recent_items", "privacy", Moderate, false, false, vec![
        tp("%APPDATA%\\Microsoft\\Windows\\Recent", &["*.lnk"], false),
        t("%APPDATA%\\Microsoft\\Windows\\Recent\\AutomaticDestinations"),
        t("%APPDATA%\\Microsoft\\Windows\\Recent\\CustomDestinations"),
    ]));

    v
}

fn custom_category(r: &CustomRule) -> Category {
    let patterns: Vec<String> = r
        .pattern
        .split([';', ','])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    Category {
        id: format!("custom:{}", r.id),
        group: "custom",
        safety: Safety::Expert,
        admin: false,
        age_sensitive: false,
        targets: vec![Target {
            path: r.path.clone(),
            patterns,
            recursive: r.recursive,
            min_age_hours: Some(r.min_age_days * 24),
        }],
        recycle_bin: false,
        custom_name: Some(r.name.clone()),
    }
}

pub fn all_categories(settings: &Settings) -> Vec<Category> {
    let mut v = builtin_categories();
    v.extend(settings.custom_rules.iter().filter(|r| r.enabled).map(custom_category));
    v
}

pub const PRESETS: [&str; 6] = ["quick", "deep", "gamer", "developer", "privacy", "max"];

pub fn preset_categories(preset: &str) -> Vec<String> {
    let quick = [
        "user_temp", "windows_temp", "crash_dumps", "error_reports", "inet_cache",
        "store_app_temp", "onedrive_logs", "delivery_optimization", "directx_shader",
    ];
    let ids: Vec<&str> = match preset {
        "quick" => quick.to_vec(),
        "deep" => {
            let mut v = quick.to_vec();
            v.extend([
                "thumbnails", "windows_update", "windows_logs", "recycle_bin", "chrome", "edge",
                "brave", "vivaldi", "opera", "firefox", "discord", "spotify", "teams", "slack",
                "messengers", "nvidia_shader", "amd_shader", "intel_shader", "steam_cache",
                "epic_cache", "vscode_cache", "pip_cache", "go_cache",
            ]);
            v
        }
        "gamer" => vec![
            "user_temp", "windows_temp", "crash_dumps", "error_reports", "directx_shader",
            "nvidia_shader", "amd_shader", "intel_shader", "steam_cache", "epic_cache", "discord",
        ],
        "developer" => vec![
            "user_temp", "windows_temp", "crash_dumps", "npm_cache", "yarn_cache", "pip_cache",
            "nuget_cache", "gradle_cache", "cargo_cache", "go_cache", "vscode_cache",
            "jetbrains_cache",
        ],
        "privacy" => vec![
            "user_temp", "thumbnails", "inet_cache", "recent_items", "chrome", "edge", "brave",
            "vivaldi", "opera", "firefox",
        ],
        "max" => return builtin_categories().into_iter().map(|c| c.id).collect(),
        _ => quick.to_vec(),
    };
    ids.into_iter().map(String::from).collect()
}

// ---------------------------------------------------------------- recycle bin

pub fn recycle_bin_info() -> (u64, u64) {
    use windows_sys::Win32::UI::Shell::{SHQueryRecycleBinW, SHQUERYRBINFO};
    unsafe {
        let mut info: SHQUERYRBINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHQUERYRBINFO>() as u32;
        if SHQueryRecycleBinW(std::ptr::null(), &mut info) == 0 {
            (info.i64Size.max(0) as u64, info.i64NumItems.max(0) as u64)
        } else {
            (0, 0)
        }
    }
}

pub fn empty_recycle_bin() -> bool {
    use windows_sys::Win32::UI::Shell::{
        SHEmptyRecycleBinW, SHERB_NOCONFIRMATION, SHERB_NOPROGRESSUI, SHERB_NOSOUND,
    };
    unsafe {
        let hr = SHEmptyRecycleBinW(
            std::ptr::null_mut(),
            std::ptr::null(),
            SHERB_NOCONFIRMATION | SHERB_NOPROGRESSUI | SHERB_NOSOUND,
        );
        hr == 0 || hr == 1 || hr as u32 == 0x8000FFFF // E_UNEXPECTED when already empty
    }
}

// ---------------------------------------------------------------- scan / clean

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PreviewFile {
    pub path: String,
    pub size: u64,
    pub modified: i64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CategoryResult {
    pub id: String,
    pub group: String,
    pub safety: Safety,
    pub admin: bool,
    pub name: Option<String>,
    pub bytes: u64,
    pub files: u64,
    pub roots: Vec<String>,
    pub denied: bool,
    pub preview: Vec<PreviewFile>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CleanCategoryResult {
    pub id: String,
    pub freed: u64,
    pub deleted: u64,
    pub skipped: u64,
    pub dirs_removed: u64,
}

pub struct WalkOpts<'a> {
    pub cancel: &'a AtomicBool,
    pub throttle: &'a Throttle,
    pub min_age_secs: i64,
    pub exclusions: &'a [String],
}

struct Found {
    files: Vec<(String, u64, i64, u32)>,
    dirs: Vec<String>,
    denied: bool,
}

fn excluded(path: &str, ex: &[String]) -> bool {
    if ex.is_empty() {
        return false;
    }
    let l = path.to_lowercase();
    ex.iter().any(|e| {
        let e = e.trim_end_matches('\\').to_lowercase();
        !e.is_empty() && (l == e || l.starts_with(&format!("{e}\\")))
    })
}

/// Walk a target collecting matching files (and subdirectories for later pruning).
fn collect_target(root: &str, target: &Target, opts: &WalkOpts, out: &mut Found) {
    let now = util::now_unix();
    let age = target
        .min_age_hours
        .map(|h| h as i64 * 3600)
        .unwrap_or(opts.min_age_secs);
    // a target may point straight at a file (e.g. MEMORY.DMP via pattern on parent)
    let mut stack = vec![root.to_string()];
    while let Some(dir) = stack.pop() {
        if opts.cancel.load(Ordering::Relaxed) {
            return;
        }
        if excluded(&dir, opts.exclusions) {
            continue;
        }
        let res = enumerate_dir(&dir, |e| {
            let name = e.name_string();
            let p = join(&dir, &name);
            if e.is_dir() {
                if !e.is_reparse() && target.recursive {
                    stack.push(p.clone());
                    out.dirs.push(p);
                }
                return;
            }
            if e.is_cloud() {
                return;
            }
            if !target.patterns.is_empty() && !target.patterns.iter().any(|pt| wild_match(pt, &name)) {
                return;
            }
            if age > 0 && e.mtime > 0 && now - e.mtime < age {
                return;
            }
            out.files.push((p, e.size, e.mtime, e.attrs));
        });
        if let Err(code) = res {
            if code == 5 {
                out.denied = true;
            }
        }
        opts.throttle.tick();
    }
}

fn resolve_roots(cat: &Category) -> Vec<(String, Target)> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for tg in &cat.targets {
        let Some(expanded) = expand_env(&tg.path) else { continue };
        for p in expand_glob_path(&expanded) {
            // canonicalize so 8.3 short paths (%TEMP%) and long paths dedupe
            let key = std::fs::canonicalize(&p)
                .map(|c| c.to_string_lossy().to_lowercase())
                .unwrap_or_else(|_| p.to_lowercase());
            if seen.insert(key) {
                out.push((p, tg.clone()));
            }
        }
    }
    out
}

fn gather(cat: &Category, opts: &WalkOpts) -> (Found, Vec<String>) {
    let mut found = Found {
        files: Vec::new(),
        dirs: Vec::new(),
        denied: false,
    };
    let mut roots = Vec::new();
    for (root, tg) in resolve_roots(cat) {
        if let Ok(meta) = std::fs::symlink_metadata(&root) {
            if !meta.is_dir() {
                continue;
            }
        }
        roots.push(root.clone());
        collect_target(&root, &tg, opts, &mut found);
    }
    // de-duplicate files reached through overlapping roots (%TEMP% vs LocalAppData\Temp)
    found.files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    found.files.dedup_by(|a, b| a.0.eq_ignore_ascii_case(&b.0));
    (found, roots)
}

pub fn scan_category(cat: &Category, opts: &WalkOpts) -> CategoryResult {
    if cat.recycle_bin {
        let (bytes, items) = recycle_bin_info();
        return CategoryResult {
            id: cat.id.clone(),
            group: cat.group.into(),
            safety: cat.safety,
            admin: cat.admin,
            name: cat.custom_name.clone(),
            bytes,
            files: items,
            roots: vec![],
            denied: false,
            preview: vec![],
        };
    }
    let (found, roots) = gather(cat, opts);
    let bytes = found.files.iter().map(|f| f.1).sum();
    let mut biggest: Vec<&(String, u64, i64, u32)> = found.files.iter().collect();
    biggest.sort_unstable_by(|a, b| b.1.cmp(&a.1));
    let preview = biggest
        .into_iter()
        .take(25)
        .map(|f| PreviewFile {
            path: f.0.clone(),
            size: f.1,
            modified: f.2,
        })
        .collect();
    CategoryResult {
        id: cat.id.clone(),
        group: cat.group.into(),
        safety: cat.safety,
        admin: cat.admin,
        name: cat.custom_name.clone(),
        bytes,
        files: found.files.len() as u64,
        roots,
        denied: found.denied,
        preview,
    }
}

fn delete_file(path: &str, attrs: u32) -> bool {
    if std::fs::remove_file(path).is_ok() {
        return true;
    }
    if attrs & util::ATTR_READONLY != 0 {
        use windows_sys::Win32::Storage::FileSystem::SetFileAttributesW;
        let w = util::wide(path);
        unsafe {
            SetFileAttributesW(w.as_ptr(), 0x80);
        }
        return std::fs::remove_file(path).is_ok();
    }
    false
}

pub fn clean_category(cat: &Category, opts: &WalkOpts, dry_run: bool) -> CleanCategoryResult {
    let mut res = CleanCategoryResult {
        id: cat.id.clone(),
        ..Default::default()
    };
    if cat.recycle_bin {
        let (bytes, items) = recycle_bin_info();
        if dry_run || empty_recycle_bin() {
            res.freed = bytes;
            res.deleted = items;
        }
        log_info!("clean", "{}: {} ({} items)", cat.id, util::fmt_bytes(res.freed), res.deleted);
        return res;
    }
    let (found, _roots) = gather(cat, opts);
    for (path, size, _, attrs) in &found.files {
        if opts.cancel.load(Ordering::Relaxed) {
            break;
        }
        if dry_run {
            res.freed += size;
            res.deleted += 1;
            continue;
        }
        if delete_file(path, *attrs) {
            res.freed += size;
            res.deleted += 1;
            log_debug!("clean", "deleted {path}");
        } else {
            res.skipped += 1;
            log_debug!("clean", "skipped (in use/denied) {path}");
        }
        if res.deleted % 64 == 0 {
            opts.throttle.tick();
        }
    }
    // prune now-empty folders, deepest first, never the category roots themselves
    if !dry_run {
        let mut dirs = found.dirs;
        dirs.sort_unstable_by_key(|d| std::cmp::Reverse(d.len()));
        for d in dirs {
            if std::fs::remove_dir(&d).is_ok() {
                res.dirs_removed += 1;
            }
        }
    }
    if res.skipped > 0 {
        log_warn!(
            "clean",
            "{}: freed {} ({} files), {} skipped (in use or protected)",
            cat.id,
            util::fmt_bytes(res.freed),
            res.deleted,
            res.skipped
        );
    } else if res.deleted > 0 {
        log_info!("clean", "{}: freed {} ({} files)", cat.id, util::fmt_bytes(res.freed), res.deleted);
    }
    res
}

/// Scan several categories in parallel.
pub fn scan_many(
    cats: &[Category],
    opts: &WalkOpts,
    pool: &rayon::ThreadPool,
    on_done: &(dyn Fn(&CategoryResult) + Sync),
) -> Vec<CategoryResult> {
    pool.install(|| {
        cats.par_iter()
            .map(|c| {
                let o = opts_for(c, opts);
                let r = scan_category(c, &o);
                on_done(&r);
                r
            })
            .collect()
    })
}

pub fn select(settings: &Settings, ids: &[String]) -> Vec<Category> {
    all_categories(settings)
        .into_iter()
        .filter(|c| ids.iter().any(|i| i == &c.id))
        .collect()
}

pub fn walk_opts<'a>(
    settings: &'a Settings,
    cancel: &'a Arc<AtomicBool>,
    throttle: &'a Throttle,
) -> WalkOpts<'a> {
    WalkOpts {
        cancel,
        throttle,
        min_age_secs: settings.cleaning.temp_min_age_hours as i64 * 3600,
        exclusions: &settings.exclusions,
    }
}

/// Age filter only applies to "age sensitive" categories (temp folders).
pub fn opts_for<'a>(cat: &Category, base: &WalkOpts<'a>) -> WalkOpts<'a> {
    WalkOpts {
        cancel: base.cancel,
        throttle: base.throttle,
        min_age_secs: if cat.age_sensitive { base.min_age_secs } else { 0 },
        exclusions: base.exclusions,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryMeta {
    pub id: String,
    pub group: String,
    pub safety: Safety,
    pub admin: bool,
    pub name: Option<String>,
}

pub fn categories_meta(settings: &Settings) -> Vec<CategoryMeta> {
    all_categories(settings)
        .into_iter()
        .map(|c| CategoryMeta {
            id: c.id,
            group: c.group.into(),
            safety: c.safety,
            admin: c.admin,
            name: c.custom_name,
        })
        .collect()
}
