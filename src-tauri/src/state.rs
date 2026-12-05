//! Shared application state and the long-running jobs (scan, junk scan,
//! clean, duplicates, scheduled maintenance). Jobs work with or without a UI.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::{Mutex, RwLock};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::dupes::{self, DupProgress, DupResult};
use crate::history::{self, HistoryEntry};
use crate::junk::{self, CategoryResult, CleanCategoryResult};
use crate::scanner::{self, Consumer, DevDir, ScanCtx, ScanResult, SpecialFile, KIND_NAMES};
use crate::settings::{Performance, Settings};
use crate::throttle::{self, CpuSampler, Throttle};
use crate::util::{self, fmt_bytes};
use crate::{log_info, log_warn};

pub struct TaskSlot {
    running: AtomicBool,
    cancel: Mutex<Arc<AtomicBool>>,
}

impl TaskSlot {
    fn new() -> Self {
        Self {
            running: AtomicBool::new(false),
            cancel: Mutex::new(Arc::new(AtomicBool::new(false))),
        }
    }
    pub fn try_start(&self) -> Option<Arc<AtomicBool>> {
        if self.running.swap(true, Ordering::SeqCst) {
            return None;
        }
        let c = Arc::new(AtomicBool::new(false));
        *self.cancel.lock() = c.clone();
        Some(c)
    }
    pub fn finish(&self) {
        self.running.store(false, Ordering::SeqCst);
    }
    pub fn cancel(&self) {
        self.cancel.lock().store(true, Ordering::SeqCst);
    }
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ScanMeta {
    pub started: i64,
    pub duration_ms: u64,
    pub bytes: u64,
    pub files: u64,
    pub dirs: u64,
    pub roots: Vec<String>,
    pub trigger: String,
}

pub struct AppState {
    pub settings: RwLock<Settings>,
    pub throttle: Arc<Throttle>,
    pub scan: RwLock<Option<ScanResult>>,
    pub scan_meta: RwLock<Option<ScanMeta>>,
    pub junk: RwLock<Option<Vec<CategoryResult>>>,
    pub dupes: RwLock<Option<DupResult>>,
    pub scan_task: TaskSlot,
    pub junk_task: TaskSlot,
    pub dupes_task: TaskSlot,
    pub action_task: TaskSlot,
    pub cpu: Mutex<CpuSampler>,
    pub admin: bool,
    pub start_hidden: bool,
}

impl AppState {
    pub fn new(settings: Settings, admin: bool, start_hidden: bool) -> Self {
        let limit = settings.performance.cpu_limit;
        Self {
            settings: RwLock::new(settings),
            throttle: Arc::new(Throttle::new(limit)),
            scan: RwLock::new(None),
            scan_meta: RwLock::new(load_meta()),
            junk: RwLock::new(None),
            dupes: RwLock::new(None),
            scan_task: TaskSlot::new(),
            junk_task: TaskSlot::new(),
            dupes_task: TaskSlot::new(),
            action_task: TaskSlot::new(),
            cpu: Mutex::new(CpuSampler::new()),
            admin,
            start_hidden,
        }
    }
}

fn meta_path() -> std::path::PathBuf {
    util::cache_dir().join("scan_meta.json")
}

fn load_meta() -> Option<ScanMeta> {
    std::fs::read_to_string(meta_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

pub fn emit<S: Serialize + Clone>(app: Option<&AppHandle>, ev: &str, payload: S) {
    if let Some(a) = app {
        let _ = a.emit(ev, payload);
    }
}

fn background_perf(base: &Performance) -> Performance {
    Performance {
        priority: "idle".into(),
        eco_qos: true,
        background_io: true,
        ..base.clone()
    }
}

// ---------------------------------------------------------------- scan

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub files: u64,
    pub dirs: u64,
    pub bytes: u64,
    pub current: String,
    pub elapsed_ms: u64,
    pub cpu: f64,
    pub mem_mb: f64,
    pub limit: u32,
    pub threads: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KindStat {
    pub kind: String,
    pub bytes: u64,
    pub count: u64,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScanSummary {
    pub started: i64,
    pub duration_ms: u64,
    pub cancelled: bool,
    pub roots: Vec<String>,
    pub virtual_root: bool,
    pub files: u64,
    pub dirs: u64,
    pub bytes: u64,
    pub denied: u64,
    pub admin: bool,
    pub kinds: Vec<KindStat>,
    pub stale_bytes: u64,
    pub stale_count: u64,
    pub cloud_bytes: u64,
    pub cloud_count: u64,
    pub dev_dirs: Vec<DevDir>,
    pub special: Vec<SpecialFile>,
    pub consumers: Vec<Consumer>,
}

pub fn summarize(r: &ScanResult) -> ScanSummary {
    let min = (256u64 << 20).max(r.tree.size / 200);
    ScanSummary {
        started: r.started,
        duration_ms: r.duration_ms,
        cancelled: r.cancelled,
        roots: r.roots.clone(),
        virtual_root: r.virtual_root,
        files: r.files,
        dirs: r.dirs,
        bytes: r.tree.size,
        denied: r.denied,
        admin: r.admin,
        kinds: (0..KIND_NAMES.len())
            .map(|k| KindStat {
                kind: KIND_NAMES[k].into(),
                bytes: r.kind_bytes.get(k).copied().unwrap_or(0),
                count: r.kind_count.get(k).copied().unwrap_or(0),
            })
            .collect(),
        stale_bytes: r.stale_bytes,
        stale_count: r.stale_count,
        cloud_bytes: r.cloud_bytes,
        cloud_count: r.cloud_count,
        dev_dirs: r.dev_dirs.iter().take(200).cloned().collect(),
        special: r.special.clone(),
        consumers: r.top_consumers(min, 15),
    }
}

pub fn job_scan(
    st: &Arc<AppState>,
    app: Option<&AppHandle>,
    roots: Vec<String>,
    trigger: &str,
    cancel: Arc<AtomicBool>,
    background: bool,
) -> Option<ScanSummary> {
    let settings = st.settings.read().clone();
    let perf = if background {
        background_perf(&settings.performance)
    } else {
        settings.performance.clone()
    };
    let pool = throttle::build_pool(&perf, None);
    let threads = pool.current_num_threads() as u32;
    st.throttle.set_threads(threads);
    let ctx = ScanCtx::new(
        cancel.clone(),
        st.throttle.clone(),
        settings.scan.top_files as usize,
        settings.scan.stale_days,
        &settings.exclusions,
        settings.scan.skip_cloud_placeholders,
    );
    let started = util::now_ms();
    log_info!(
        "scan",
        "Analysis started: {} ({} threads, CPU limit {}%, trigger {})",
        roots.join(", "),
        threads,
        st.throttle.limit(),
        trigger
    );
    let done = AtomicBool::new(false);
    let tree = std::thread::scope(|s| {
        s.spawn(|| {
            let mut sampler = CpuSampler::new();
            while !done.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(160));
                let p = ScanProgress {
                    files: ctx.files.load(Ordering::Relaxed),
                    dirs: ctx.dirs.load(Ordering::Relaxed),
                    bytes: ctx.bytes.load(Ordering::Relaxed),
                    current: ctx.current.lock().clone(),
                    elapsed_ms: (util::now_ms() - started).max(0) as u64,
                    cpu: sampler.sample(),
                    mem_mb: crate::system::process_memory_mb(),
                    limit: st.throttle.limit(),
                    threads,
                };
                emit(app, "scan-progress", p);
            }
        });
        let t = scanner::run_scan(&roots, &ctx, &pool);
        done.store(true, Ordering::Relaxed);
        t
    });
    let result = scanner::finish(ctx, tree, roots, started, st.admin);
    if result.cancelled {
        log_warn!("scan", "Analysis cancelled after {} files", result.files);
        emit(app, "scan-done", serde_json::json!({ "cancelled": true }));
        return None;
    }
    log_info!(
        "scan",
        "Analysis finished: {} in {} files / {} folders, {:.1}s ({} inaccessible folders)",
        fmt_bytes(result.tree.size),
        result.files,
        result.dirs,
        result.duration_ms as f64 / 1000.0,
        result.denied
    );
    let summary = summarize(&result);
    let meta = ScanMeta {
        started: result.started,
        duration_ms: result.duration_ms,
        bytes: result.tree.size,
        files: result.files,
        dirs: result.dirs,
        roots: result.roots.clone(),
        trigger: trigger.into(),
    };
    if let Err(e) = result.save() {
        log_warn!("scan", "Could not cache scan: {e}");
    }
    if let Ok(json) = serde_json::to_string(&meta) {
        let _ = std::fs::write(meta_path(), json);
    }
    history::append(HistoryEntry {
        ts: util::now_ms(),
        kind: "scan".into(),
        trigger: trigger.into(),
        bytes: result.tree.size,
        files: result.files,
        duration_ms: result.duration_ms,
        ..Default::default()
    });
    *st.scan.write() = Some(result);
    *st.scan_meta.write() = Some(meta);
    emit(app, "scan-done", summary.clone());
    Some(summary)
}

// ---------------------------------------------------------------- junk

pub fn job_junk_scan(
    st: &Arc<AppState>,
    app: Option<&AppHandle>,
    ids: Vec<String>,
    cancel: Arc<AtomicBool>,
) -> Vec<CategoryResult> {
    let settings = st.settings.read().clone();
    let cats = junk::select(&settings, &ids);
    let pool = throttle::build_pool(&settings.performance, None);
    st.throttle.set_threads(pool.current_num_threads() as u32);
    let base = junk::walk_opts(&settings, &cancel, &st.throttle);
    let total = cats.len();
    let done = AtomicUsize::new(0);
    let started = util::now_ms();
    let results = junk::scan_many(&cats, &base, &pool, &|r| {
        let d = done.fetch_add(1, Ordering::Relaxed) + 1;
        emit(
            app,
            "junk-progress",
            serde_json::json!({ "id": r.id, "done": d, "total": total, "bytes": r.bytes, "files": r.files }),
        );
    });
    let bytes: u64 = results.iter().map(|r| r.bytes).sum();
    log_info!(
        "junk",
        "Junk scan: {} in {} categories ({} ms)",
        fmt_bytes(bytes),
        results.iter().filter(|r| r.bytes > 0).count(),
        util::now_ms() - started
    );
    *st.junk.write() = Some(results.clone());
    emit(
        app,
        "junk-done",
        serde_json::json!({ "results": results, "bytes": bytes, "durationMs": util::now_ms() - started }),
    );
    results
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CleanReport {
    pub freed: u64,
    pub deleted: u64,
    pub skipped: u64,
    pub duration_ms: u64,
    pub dry_run: bool,
    pub cancelled: bool,
    pub trigger: String,
    pub preset: Option<String>,
    pub categories: Vec<CleanCategoryResult>,
}

pub fn job_clean(
    st: &Arc<AppState>,
    app: Option<&AppHandle>,
    ids: Vec<String>,
    preset: Option<String>,
    trigger: &str,
    cancel: Arc<AtomicBool>,
    background: bool,
) -> CleanReport {
    let settings = st.settings.read().clone();
    let cats = junk::select(&settings, &ids);
    let perf = if background {
        background_perf(&settings.performance)
    } else {
        settings.performance.clone()
    };
    let pool = throttle::build_pool(&perf, Some(perf.threads.clamp(0, 4).max(2)));
    st.throttle.set_threads(pool.current_num_threads() as u32);
    let base = junk::walk_opts(&settings, &cancel, &st.throttle);
    let dry = settings.cleaning.dry_run;
    let started = util::now_ms();
    log_info!(
        "clean",
        "Cleaning {} categories{} (trigger {}, preset {})",
        cats.len(),
        if dry { " [DRY RUN]" } else { "" },
        trigger,
        preset.clone().unwrap_or_else(|| "custom".into())
    );
    let total = cats.len();
    let done = AtomicUsize::new(0);
    let results: Vec<CleanCategoryResult> = pool.install(|| {
        cats.par_iter()
            .map(|c| {
                let o = junk::opts_for(c, &base);
                let r = junk::clean_category(c, &o, dry);
                let d = done.fetch_add(1, Ordering::Relaxed) + 1;
                emit(
                    app,
                    "clean-progress",
                    serde_json::json!({ "id": r.id, "done": d, "total": total, "freed": r.freed }),
                );
                r
            })
            .collect()
    });
    let report = CleanReport {
        freed: results.iter().map(|r| r.freed).sum(),
        deleted: results.iter().map(|r| r.deleted).sum(),
        skipped: results.iter().map(|r| r.skipped).sum(),
        duration_ms: (util::now_ms() - started).max(0) as u64,
        dry_run: dry,
        cancelled: cancel.load(Ordering::Relaxed),
        trigger: trigger.into(),
        preset: preset.clone(),
        categories: results,
    };
    log_info!(
        "clean",
        "Cleanup finished: {} freed, {} files deleted, {} skipped, {:.1}s",
        fmt_bytes(report.freed),
        report.deleted,
        report.skipped,
        report.duration_ms as f64 / 1000.0
    );
    history::append(HistoryEntry {
        ts: util::now_ms(),
        kind: "clean".into(),
        trigger: trigger.into(),
        preset,
        bytes: report.freed,
        files: report.deleted,
        duration_ms: report.duration_ms,
        dry_run: dry,
        details: report
            .categories
            .iter()
            .filter(|c| c.freed > 0)
            .map(|c| (c.id.clone(), c.freed))
            .collect(),
    });
    if !dry {
        if let Some(list) = st.junk.write().as_mut() {
            for r in list.iter_mut() {
                if let Some(c) = report.categories.iter().find(|c| c.id == r.id) {
                    r.bytes = r.bytes.saturating_sub(c.freed);
                    r.files = r.files.saturating_sub(c.deleted);
                    r.preview.clear();
                }
            }
        }
    }
    emit(app, "clean-done", report.clone());
    report
}

// ---------------------------------------------------------------- duplicates

pub fn job_dupes(
    st: &Arc<AppState>,
    app: Option<&AppHandle>,
    roots: Vec<String>,
    min_kb: u64,
    cancel: Arc<AtomicBool>,
) -> DupResult {
    let settings = st.settings.read().clone();
    let pool = throttle::build_pool(&settings.performance, None);
    st.throttle.set_threads(pool.current_num_threads() as u32);
    let prog = DupProgress::new();
    let done = AtomicBool::new(false);
    log_info!("dupes", "Duplicate search in {} (min {} KB)", roots.join(", "), min_kb);
    let res = std::thread::scope(|s| {
        s.spawn(|| {
            let mut sampler = CpuSampler::new();
            while !done.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(200));
                emit(
                    app,
                    "dupes-progress",
                    serde_json::json!({
                        "phase": prog.phase.load(Ordering::Relaxed),
                        "files": prog.files.load(Ordering::Relaxed),
                        "candidates": prog.candidates.load(Ordering::Relaxed),
                        "hashed": prog.hashed.load(Ordering::Relaxed),
                        "hashedBytes": prog.hashed_bytes.load(Ordering::Relaxed),
                        "cpu": sampler.sample(),
                    }),
                );
            }
        });
        let r = dupes::find(
            &roots,
            min_kb * 1024,
            &cancel,
            &st.throttle,
            &pool,
            &prog,
            &settings.exclusions,
        );
        done.store(true, Ordering::Relaxed);
        r
    });
    log_info!(
        "dupes",
        "Found {} duplicate groups, {} reclaimable ({} files compared, {:.1}s)",
        res.groups.len(),
        fmt_bytes(res.wasted),
        res.scanned,
        res.duration_ms as f64 / 1000.0
    );
    *st.dupes.write() = Some(res.clone());
    emit(app, "dupes-done", res.clone());
    res
}

// ---------------------------------------------------------------- scheduled maintenance

pub fn fixed_drives() -> Vec<String> {
    let d: Vec<String> = crate::system::drives()
        .into_iter()
        .filter(|d| d.kind == "fixed")
        .map(|d| d.root)
        .collect();
    if d.is_empty() {
        vec![crate::system::system_drive()]
    } else {
        d
    }
}

pub fn job_scheduled(st: &Arc<AppState>, app: Option<&AppHandle>, trigger: &str) {
    let sched = st.settings.read().schedule.clone();
    let prev = st.throttle.limit();
    st.throttle.set_limit(sched.cpu_limit);
    log_info!(
        "scheduler",
        "Scheduled maintenance started: action={}, preset={}, CPU limit {}%",
        sched.action,
        sched.preset,
        sched.cpu_limit
    );
    emit(app, "scheduled-start", serde_json::json!({ "action": sched.action }));
    if sched.action == "clean" || sched.action == "both" {
        if let Some(cancel) = st.junk_task.try_start() {
            let ids = junk::preset_categories(&sched.preset);
            job_clean(st, app, ids, Some(sched.preset.clone()), trigger, cancel, true);
            st.junk_task.finish();
        } else {
            log_warn!("scheduler", "Cleanup skipped: another cleanup is running");
        }
    }
    if sched.action == "scan" || sched.action == "both" {
        if let Some(cancel) = st.scan_task.try_start() {
            job_scan(st, app, fixed_drives(), trigger, cancel, true);
            st.scan_task.finish();
        } else {
            log_warn!("scheduler", "Analysis skipped: another analysis is running");
        }
    }
    st.throttle.set_limit(prev);
    log_info!("scheduler", "Scheduled maintenance finished");
    emit(app, "scheduled-done", serde_json::json!({}));
}
