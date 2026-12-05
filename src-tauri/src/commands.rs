//! Tauri commands exposed to the UI.

use std::sync::Arc;

use serde::Serialize;
use tauri::window::{Effect, EffectsBuilder};
use tauri::{AppHandle, Manager, State, Theme, WebviewWindow};

use crate::history::{self, HistoryEntry, HistorySummary};
use crate::insights::{self, Health, Insight};
use crate::junk::{self, CategoryMeta, CategoryResult};
use crate::logger::{self, LogEntry, LogFileInfo};
use crate::scanner::{self, FileEntry, LiveFile, NodeOut, ScanResult, KIND_NAMES};
use crate::settings::{self, Schedule, Settings};
use crate::state::{self, emit, AppState, ScanMeta, ScanSummary};
use crate::system::{self, DeleteOutcome, DriveInfo};
use crate::{dupes::DupResult, scheduler, throttle, tray, util};
use crate::{log_info, log_warn};

type St<'a> = State<'a, Arc<AppState>>;
type R<T> = Result<T, String>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub admin: bool,
    pub cores: u32,
    pub version: String,
    pub exe: String,
    pub data_dir: String,
    pub logs_dir: String,
    pub system_drive: String,
    pub user_profile: String,
    pub computer: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetInfo {
    pub id: String,
    pub categories: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Running {
    pub scan: bool,
    pub junk: bool,
    pub dupes: bool,
    pub action: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub settings: Settings,
    pub system: SystemInfo,
    pub drives: Vec<DriveInfo>,
    pub categories: Vec<CategoryMeta>,
    pub presets: Vec<PresetInfo>,
    pub history: Vec<HistoryEntry>,
    pub summary: HistorySummary,
    pub scan_meta: Option<ScanMeta>,
    pub scan_loaded: bool,
    pub recycle_bytes: u64,
    pub recycle_items: u64,
    pub away: Vec<HistoryEntry>,
    pub schedule: ScheduleStatus,
    pub running: Running,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleStatus {
    pub registered: bool,
    pub next_run: Option<i64>,
    pub error: Option<String>,
}

fn running(st: &AppState) -> Running {
    Running {
        scan: st.scan_task.is_running(),
        junk: st.junk_task.is_running(),
        dupes: st.dupes_task.is_running(),
        action: st.action_task.is_running(),
    }
}

fn system_info(st: &AppState) -> SystemInfo {
    SystemInfo {
        admin: st.admin,
        cores: throttle::logical_cores(),
        version: env!("CARGO_PKG_VERSION").into(),
        exe: util::exe_path(),
        data_dir: util::data_dir().to_string_lossy().to_string(),
        logs_dir: util::logs_dir().to_string_lossy().to_string(),
        system_drive: system::system_drive(),
        user_profile: std::env::var("USERPROFILE").unwrap_or_default(),
        computer: std::env::var("COMPUTERNAME").unwrap_or_default(),
    }
}

#[tauri::command]
pub async fn get_bootstrap(st: St<'_>) -> R<Bootstrap> {
    let settings = st.settings.read().clone();
    let all = history::load();
    let summary = history::summary(&all);
    let away: Vec<HistoryEntry> = all
        .iter()
        .filter(|e| e.trigger == "scheduled" && e.ts > settings.last_seen_ts)
        .cloned()
        .collect();
    let history: Vec<HistoryEntry> = all.iter().rev().take(80).cloned().collect();
    let (rb, ri) = junk::recycle_bin_info();
    let sched_registered = settings.schedule.use_task_scheduler && scheduler::is_registered();
    Ok(Bootstrap {
        system: system_info(&st),
        drives: system::drives(),
        categories: junk::categories_meta(&settings),
        presets: junk::PRESETS
            .iter()
            .map(|p| PresetInfo {
                id: p.to_string(),
                categories: junk::preset_categories(p),
            })
            .collect(),
        history,
        summary,
        scan_meta: st.scan_meta.read().clone(),
        scan_loaded: st.scan.read().is_some(),
        recycle_bytes: rb,
        recycle_items: ri,
        away,
        schedule: ScheduleStatus {
            registered: sched_registered,
            next_run: scheduler::next_run(&settings.schedule),
            error: None,
        },
        running: running(&st),
        settings,
    })
}

#[tauri::command]
pub async fn app_ready(app: AppHandle, st: St<'_>) -> R<()> {
    if !st.start_hidden {
        tray::show_main(&app);
    }
    Ok(())
}

pub fn apply_window_look(app: &AppHandle, s: &Settings) {
    if let Some(w) = app.get_webview_window("main") {
        let theme = match s.theme.as_str() {
            "dark" => Some(Theme::Dark),
            "light" => Some(Theme::Light),
            _ => None,
        };
        let _ = w.set_theme(theme);
        let effects = match s.material.as_str() {
            "acrylic" => Some(EffectsBuilder::new().effect(Effect::Acrylic).build()),
            "mica" => Some(EffectsBuilder::new().effect(Effect::Mica).build()),
            _ => None,
        };
        let _ = w.set_effects(effects);
    }
}

#[tauri::command]
pub async fn save_settings(app: AppHandle, st: St<'_>, settings: Settings) -> R<Settings> {
    let mut new = settings::sanitize(settings);
    let old = st.settings.read().clone();
    // Owned by the scheduler thread; never let a stale UI copy rewind it.
    new.schedule.last_run_day = old.schedule.last_run_day.clone();
    st.throttle.set_limit(new.performance.cpu_limit);
    logger::set_level(&new.log_level);
    if old.start_with_windows != new.start_with_windows {
        if let Err(e) = system::set_autostart(new.start_with_windows) {
            log_warn!("settings", "autostart: {e}");
        }
    }
    if old.material != new.material || old.theme != new.theme {
        apply_window_look(&app, &new);
    }
    if old.language != new.language {
        tray::update_language(&app, &new.language);
    }
    settings::save(&new)?;
    *st.settings.write() = new.clone();
    Ok(new)
}

#[tauri::command]
pub async fn reset_settings(app: AppHandle, st: St<'_>) -> R<Settings> {
    let mut s = Settings::default();
    s.onboarded = true;
    settings::save(&s)?;
    apply_window_look(&app, &s);
    st.throttle.set_limit(s.performance.cpu_limit);
    *st.settings.write() = s.clone();
    log_info!("settings", "Settings reset to defaults");
    Ok(s)
}

#[tauri::command]
pub async fn set_cpu_limit(st: St<'_>, pct: u32) -> R<()> {
    st.throttle.set_limit(pct);
    Ok(())
}

#[tauri::command]
pub async fn get_drives() -> R<Vec<DriveInfo>> {
    Ok(system::drives())
}

// ---------------------------------------------------------------- scan

#[tauri::command]
pub async fn start_scan(app: AppHandle, st: St<'_>, roots: Vec<String>) -> R<()> {
    let roots: Vec<String> = if roots.is_empty() {
        vec![system::system_drive()]
    } else {
        roots
    };
    for r in &roots {
        if std::fs::metadata(r).map(|m| !m.is_dir()).unwrap_or(true) {
            return Err(format!("not_found:{r}"));
        }
    }
    let cancel = st.scan_task.try_start().ok_or("busy")?;
    let st = st.inner().clone();
    std::thread::spawn(move || {
        state::job_scan(&st, Some(&app), roots, "manual", cancel, false);
        st.scan_task.finish();
    });
    Ok(())
}

#[tauri::command]
pub async fn cancel_task(st: St<'_>, kind: String) -> R<()> {
    match kind.as_str() {
        "scan" => st.scan_task.cancel(),
        "junk" => st.junk_task.cancel(),
        "dupes" => st.dupes_task.cancel(),
        _ => {}
    }
    log_info!("task", "Cancel requested: {kind}");
    Ok(())
}

#[tauri::command]
pub async fn get_scan_summary(st: St<'_>) -> R<Option<ScanSummary>> {
    Ok(st.scan.read().as_ref().map(state::summarize))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeResponse {
    pub node: NodeOut,
    pub path: String,
    pub crumbs: Vec<String>,
    pub virtual_root: bool,
}

#[tauri::command]
pub async fn get_tree(
    st: St<'_>,
    idx: Vec<u32>,
    depth: u32,
    min_frac: f64,
    max_children: u32,
) -> R<TreeResponse> {
    let g = st.scan.read();
    let r: &ScanResult = g.as_ref().ok_or("no_scan")?;
    let n = r.node_at(&idx).ok_or("not_found")?;
    let min_size = (n.size as f64 * min_frac.clamp(0.0, 1.0)) as u64;
    Ok(TreeResponse {
        node: ScanResult::export(
            n,
            idx.last().copied().unwrap_or(0),
            depth.clamp(1, 8),
            min_size,
            max_children.clamp(1, 5000) as usize,
        ),
        path: r.path_of(&idx).unwrap_or_default(),
        crumbs: r.crumbs(&idx),
        virtual_root: r.virtual_root,
    })
}

#[tauri::command]
pub async fn find_in_tree(st: St<'_>, path: String) -> R<Option<Vec<u32>>> {
    Ok(st.scan.read().as_ref().and_then(|r| r.find_path(&path)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesResponse {
    pub path: String,
    pub files: Vec<LiveFile>,
    pub rest_size: u64,
    pub rest_count: u32,
}

#[tauri::command]
pub async fn list_dir_files(st: St<'_>, idx: Vec<u32>, limit: u32) -> R<FilesResponse> {
    let path = {
        let g = st.scan.read();
        let r = g.as_ref().ok_or("no_scan")?;
        r.path_of(&idx).ok_or("not_found")?
    };
    if path.is_empty() {
        return Ok(FilesResponse {
            path,
            files: vec![],
            rest_size: 0,
            rest_count: 0,
        });
    }
    let (files, rest_size, rest_count) = scanner::list_files(&path, limit.clamp(1, 5000) as usize);
    Ok(FilesResponse {
        path,
        files,
        rest_size,
        rest_count,
    })
}

#[tauri::command]
pub async fn get_large_files(st: St<'_>, kind: String) -> R<Vec<FileEntry>> {
    let g = st.scan.read();
    let r = g.as_ref().ok_or("no_scan")?;
    if kind == "all" || kind.is_empty() {
        return Ok(r.top_files.clone());
    }
    let k = KIND_NAMES.iter().position(|n| *n == kind).ok_or("bad_kind")?;
    Ok(r.top_kind.get(k).cloned().unwrap_or_default())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InsightsResponse {
    pub insights: Vec<Insight>,
    pub health: Health,
    pub drives: Vec<DriveInfo>,
    pub junk_bytes: Option<u64>,
}

#[tauri::command]
pub async fn get_insights(st: St<'_>) -> R<InsightsResponse> {
    let drives = system::drives();
    let junk_bytes = st
        .junk
        .read()
        .as_ref()
        .map(|v| v.iter().filter(|r| r.id != "recycle_bin").map(|r| r.bytes).sum());
    let recycle = junk::recycle_bin_info();
    let summary = history::summary(&history::load());
    let g = st.scan.read();
    Ok(InsightsResponse {
        insights: insights::build(g.as_ref(), &drives, junk_bytes, recycle, st.admin),
        health: insights::health(&drives, junk_bytes, summary.last_clean),
        drives,
        junk_bytes,
    })
}

// ---------------------------------------------------------------- junk

#[tauri::command]
pub async fn junk_scan(app: AppHandle, st: St<'_>, ids: Vec<String>) -> R<()> {
    let cancel = st.junk_task.try_start().ok_or("busy")?;
    let st = st.inner().clone();
    std::thread::spawn(move || {
        state::job_junk_scan(&st, Some(&app), ids, cancel);
        st.junk_task.finish();
    });
    Ok(())
}

#[tauri::command]
pub async fn junk_clean(app: AppHandle, st: St<'_>, ids: Vec<String>, preset: Option<String>) -> R<()> {
    let cancel = st.junk_task.try_start().ok_or("busy")?;
    let st = st.inner().clone();
    std::thread::spawn(move || {
        state::job_clean(&st, Some(&app), ids, preset, "manual", cancel, false);
        st.junk_task.finish();
    });
    Ok(())
}

#[tauri::command]
pub async fn get_junk_results(st: St<'_>) -> R<Option<Vec<CategoryResult>>> {
    Ok(st.junk.read().clone())
}

// ---------------------------------------------------------------- duplicates

#[tauri::command]
pub async fn dupes_start(app: AppHandle, st: St<'_>, roots: Vec<String>, min_kb: u64) -> R<()> {
    if roots.is_empty() {
        return Err("no_roots".into());
    }
    let cancel = st.dupes_task.try_start().ok_or("busy")?;
    let st = st.inner().clone();
    std::thread::spawn(move || {
        state::job_dupes(&st, Some(&app), roots, min_kb.max(1), cancel);
        st.dupes_task.finish();
    });
    Ok(())
}

#[tauri::command]
pub async fn get_dupes(st: St<'_>) -> R<Option<DupResult>> {
    Ok(st.dupes.read().clone())
}

#[tauri::command]
pub async fn default_dupe_roots() -> R<Vec<String>> {
    let profile = std::env::var("USERPROFILE").unwrap_or_default();
    Ok(["Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music"]
        .iter()
        .map(|d| format!("{profile}\\{d}"))
        .filter(|p| std::path::Path::new(p).is_dir())
        .collect())
}

// ---------------------------------------------------------------- deletion

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteReport {
    pub freed: u64,
    pub ok: u64,
    pub failed: u64,
    pub dry_run: bool,
    pub outcomes: Vec<DeleteOutcome>,
}

#[tauri::command]
pub async fn delete_items(
    st: St<'_>,
    paths: Vec<String>,
    recycle: Option<bool>,
    source: String,
) -> R<DeleteReport> {
    let (use_recycle, dry) = {
        let s = st.settings.read();
        (recycle.unwrap_or(s.cleaning.use_recycle_bin), s.cleaning.dry_run)
    };
    let started = util::now_ms();
    let results = system::delete_items(&paths, use_recycle, dry);
    if !dry {
        if let Some(scan) = st.scan.write().as_mut() {
            for (o, is_dir) in &results {
                if o.ok {
                    scan.apply_deletion(&o.path, o.size, *is_dir);
                }
            }
        }
        if let Some(d) = st.dupes.write().as_mut() {
            let gone: std::collections::HashSet<String> = results
                .iter()
                .filter(|(o, _)| o.ok)
                .map(|(o, _)| o.path.to_lowercase())
                .collect();
            for g in d.groups.iter_mut() {
                g.files.retain(|f| !gone.contains(&f.path.to_lowercase()));
                g.wasted = g.size * (g.files.len().saturating_sub(1)) as u64;
            }
            d.groups.retain(|g| g.files.len() > 1);
            d.wasted = d.groups.iter().map(|g| g.wasted).sum();
        }
    }
    let outcomes: Vec<DeleteOutcome> = results.into_iter().map(|(o, _)| o).collect();
    let freed = outcomes.iter().filter(|o| o.ok).map(|o| o.size).sum();
    let ok = outcomes.iter().filter(|o| o.ok).count() as u64;
    history::append(HistoryEntry {
        ts: util::now_ms(),
        kind: if source == "dupes" { "dupes".into() } else { "delete".into() },
        trigger: "manual".into(),
        preset: Some(source),
        bytes: freed,
        files: ok,
        duration_ms: (util::now_ms() - started).max(0) as u64,
        dry_run: dry,
        details: vec![],
    });
    Ok(DeleteReport {
        freed,
        ok,
        failed: outcomes.len() as u64 - ok,
        dry_run: dry,
        outcomes,
    })
}

#[tauri::command]
pub async fn reveal_path(path: String) -> R<()> {
    system::reveal(&path);
    Ok(())
}

#[tauri::command]
pub async fn open_path(path: String) -> R<()> {
    system::open(&path);
    Ok(())
}

#[tauri::command]
pub async fn recycle_info() -> R<serde_json::Value> {
    let (b, i) = junk::recycle_bin_info();
    Ok(serde_json::json!({ "bytes": b, "items": i }))
}

const ADMIN_ACTIONS: [&str; 5] = ["hibernate_off", "hibernate_on", "dism_cleanup", "dism_analyze", "restore_point"];

#[tauri::command]
pub async fn system_action(app: AppHandle, st: St<'_>, kind: String) -> R<()> {
    if ADMIN_ACTIONS.contains(&kind.as_str()) && !st.admin {
        return Err("needs_admin".into());
    }
    let _cancel = st.action_task.try_start().ok_or("busy")?;
    let st = st.inner().clone();
    std::thread::spawn(move || {
        let before = if kind == "empty_recycle_bin" { junk::recycle_bin_info().0 } else { 0 };
        let r = system::run_action(&kind);
        if kind == "empty_recycle_bin" && r.ok && before > 0 {
            history::append(HistoryEntry {
                ts: util::now_ms(),
                kind: "clean".into(),
                trigger: "manual".into(),
                preset: Some("recycle_bin".into()),
                bytes: before,
                ..Default::default()
            });
        }
        st.action_task.finish();
        emit(Some(&app), "action-done", r);
    });
    Ok(())
}

// ---------------------------------------------------------------- logs & history

#[tauri::command]
pub async fn get_logs(source: String) -> R<Vec<LogEntry>> {
    if source == "session" || source.is_empty() {
        Ok(logger::session_entries())
    } else {
        Ok(logger::read_file(&source))
    }
}

#[tauri::command]
pub async fn list_log_files() -> R<Vec<LogFileInfo>> {
    Ok(logger::list_files())
}

#[tauri::command]
pub async fn open_logs_folder() -> R<()> {
    system::open(&util::logs_dir().to_string_lossy());
    Ok(())
}

#[tauri::command]
pub async fn clear_session_logs() -> R<()> {
    logger::clear_session();
    Ok(())
}

#[tauri::command]
pub async fn export_logs() -> R<String> {
    let profile = std::env::var("USERPROFILE").map_err(|e| e.to_string())?;
    let mut dir = std::path::PathBuf::from(&profile).join("Downloads");
    if !dir.is_dir() {
        dir = std::path::PathBuf::from(&profile);
    }
    let name = format!("Lumina-logs-{}.txt", chrono::Local::now().format("%Y%m%d-%H%M%S"));
    let target = dir.join(name);
    let mut files = logger::list_files();
    files.reverse();
    let mut out = String::new();
    for f in files {
        out.push_str(&format!("===== {} =====\n", f.name));
        out.push_str(&std::fs::read_to_string(util::logs_dir().join(&f.name)).unwrap_or_default());
        out.push('\n');
    }
    std::fs::write(&target, out).map_err(|e| e.to_string())?;
    let p = target.to_string_lossy().to_string();
    system::reveal(&p);
    log_info!("logs", "Logs exported to {p}");
    Ok(p)
}

#[tauri::command]
pub async fn get_history() -> R<Vec<HistoryEntry>> {
    let mut all = history::load();
    all.reverse();
    Ok(all)
}

#[tauri::command]
pub async fn clear_history() -> R<()> {
    history::clear();
    log_info!("history", "History cleared");
    Ok(())
}

#[tauri::command]
pub async fn mark_seen(st: St<'_>) -> R<()> {
    let s = {
        let mut s = st.settings.write();
        s.last_seen_ts = util::now_ms();
        s.clone()
    };
    settings::save(&s)
}

// ---------------------------------------------------------------- schedule

#[tauri::command]
pub async fn apply_schedule(st: St<'_>, schedule: Schedule) -> R<ScheduleStatus> {
    let sched = {
        let mut s = st.settings.write();
        let last = s.schedule.last_run_day.clone();
        s.schedule = schedule;
        s.schedule.last_run_day = last;
        s.schedule.cpu_limit = s.schedule.cpu_limit.clamp(5, 100);
        settings::save(&s)?;
        s.schedule.clone()
    };
    let mut error = None;
    if sched.enabled && sched.use_task_scheduler {
        if let Err(e) = scheduler::register(&sched) {
            error = Some(e);
        }
    } else if let Err(e) = scheduler::unregister() {
        error = Some(e);
    }
    Ok(ScheduleStatus {
        registered: sched.use_task_scheduler && scheduler::is_registered(),
        next_run: scheduler::next_run(&sched),
        error,
    })
}

#[tauri::command]
pub async fn run_scheduled_now(app: AppHandle, st: St<'_>) -> R<()> {
    if st.scan_task.is_running() || st.junk_task.is_running() {
        return Err("busy".into());
    }
    let st = st.inner().clone();
    std::thread::spawn(move || state::job_scheduled(&st, Some(&app), "manual"));
    Ok(())
}

// ---------------------------------------------------------------- app / window

#[tauri::command]
pub async fn restart_as_admin(app: AppHandle) -> R<bool> {
    if system::relaunch_as_admin() {
        log_info!("system", "Restarting elevated");
        app.exit(0);
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
pub async fn live_stats(st: St<'_>) -> R<serde_json::Value> {
    let cpu = st.cpu.lock().sample();
    Ok(serde_json::json!({
        "cpu": cpu,
        "memMb": system::process_memory_mb(),
        "limit": st.throttle.limit(),
        "duty": st.throttle.duty(),
        "sleptMs": st.throttle.slept_ms.load(std::sync::atomic::Ordering::Relaxed),
        "running": running(&st),
    }))
}

#[tauri::command]
pub fn window_action(app: AppHandle, window: WebviewWindow, st: St<'_>, action: String) {
    match action.as_str() {
        "minimize" => {
            let _ = window.minimize();
        }
        "maximize" => {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
        }
        "close" => {
            if st.settings.read().minimize_to_tray {
                let _ = window.hide();
            } else {
                app.exit(0);
            }
        }
        "quit" => app.exit(0),
        _ => {}
    }
}
