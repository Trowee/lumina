//! Persistent user settings (JSON in %LOCALAPPDATA%\Lumina\settings.json).

use serde::{Deserialize, Serialize};

use crate::util;

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Performance {
    /// Maximum share of the whole machine's CPU the workers may use (5..=100).
    pub cpu_limit: u32,
    /// Worker threads; 0 = automatic (all logical cores).
    pub threads: u32,
    /// "idle" | "below" | "normal"
    pub priority: String,
    /// Windows 11 efficiency mode (EcoQoS) for worker threads.
    pub eco_qos: bool,
    /// Low I/O + memory priority (THREAD_MODE_BACKGROUND).
    pub background_io: bool,
}

impl Default for Performance {
    fn default() -> Self {
        Self {
            cpu_limit: 100,
            threads: 0,
            priority: "below".into(),
            eco_qos: false,
            background_io: false,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Cleaning {
    /// Personal files (large files, duplicates) go to the Recycle Bin.
    pub use_recycle_bin: bool,
    /// Temp-like categories only delete files older than this.
    pub temp_min_age_hours: u32,
    /// Simulate: count everything, delete nothing.
    pub dry_run: bool,
    pub confirm_before_delete: bool,
    /// Easy-mode preset used by the big "Clean" button.
    pub default_preset: String,
}

impl Default for Cleaning {
    fn default() -> Self {
        Self {
            use_recycle_bin: true,
            temp_min_age_hours: 24,
            dry_run: false,
            confirm_before_delete: true,
            default_preset: "quick".into(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Schedule {
    pub enabled: bool,
    /// "HH:MM" local time
    pub time: String,
    /// 0 = Monday .. 6 = Sunday
    pub days: Vec<u8>,
    /// "clean" | "scan" | "both"
    pub action: String,
    pub preset: String,
    /// Register with Windows Task Scheduler so it runs even when Lumina is closed.
    pub use_task_scheduler: bool,
    pub wake_to_run: bool,
    pub only_on_ac: bool,
    /// CPU limit used by scheduled (background) runs.
    pub cpu_limit: u32,
    /// Last day (YYYY-MM-DD) the in-app scheduler fired.
    pub last_run_day: String,
}

impl Default for Schedule {
    fn default() -> Self {
        Self {
            enabled: false,
            time: "03:00".into(),
            days: vec![0, 1, 2, 3, 4, 5, 6],
            action: "both".into(),
            preset: "quick".into(),
            use_task_scheduler: true,
            wake_to_run: false,
            only_on_ac: true,
            cpu_limit: 25,
            last_run_day: String::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct ScanSettings {
    pub top_files: u32,
    pub skip_cloud_placeholders: bool,
    pub stale_days: u32,
    pub dupes_min_size_kb: u64,
}

impl Default for ScanSettings {
    fn default() -> Self {
        Self {
            top_files: 1000,
            skip_cloud_placeholders: true,
            stale_days: 365,
            dupes_min_size_kb: 1024,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct CustomRule {
    pub id: String,
    pub name: String,
    pub path: String,
    /// e.g. "*.log;*.tmp" — empty = all files
    pub pattern: String,
    pub min_age_days: u32,
    pub recursive: bool,
    pub enabled: bool,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    /// "easy" | "advanced"
    pub mode: String,
    /// "sr" | "en"
    pub language: String,
    /// "system" | "light" | "dark"
    pub theme: String,
    pub accent: String,
    /// "acrylic" | "mica" | "none"
    pub material: String,
    /// "mac" | "windows"
    pub window_controls: String,
    pub reduce_motion: bool,
    pub performance: Performance,
    pub cleaning: Cleaning,
    pub schedule: Schedule,
    pub scan: ScanSettings,
    pub minimize_to_tray: bool,
    pub start_with_windows: bool,
    pub log_level: String,
    pub log_retention_days: u32,
    /// Categories checked in advanced Smart Clean.
    pub enabled_categories: Vec<String>,
    pub exclusions: Vec<String>,
    pub custom_rules: Vec<CustomRule>,
    pub onboarded: bool,
    pub last_seen_ts: i64,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            mode: "easy".into(),
            language: "sr".into(),
            theme: "system".into(),
            accent: "blue".into(),
            material: "acrylic".into(),
            window_controls: "mac".into(),
            reduce_motion: false,
            performance: Performance::default(),
            cleaning: Cleaning::default(),
            schedule: Schedule::default(),
            scan: ScanSettings::default(),
            minimize_to_tray: true,
            start_with_windows: false,
            log_level: "info".into(),
            log_retention_days: 30,
            enabled_categories: crate::junk::preset_categories("quick"),
            exclusions: vec![],
            custom_rules: vec![],
            onboarded: false,
            last_seen_ts: 0,
        }
    }
}

fn path() -> std::path::PathBuf {
    util::data_dir().join("settings.json")
}

pub fn load() -> Settings {
    std::fs::read_to_string(path())
        .ok()
        .and_then(|s| serde_json::from_str::<Settings>(&s).ok())
        .map(sanitize)
        .unwrap_or_default()
}

pub fn save(s: &Settings) -> Result<(), String> {
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    let tmp = path().with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path()).map_err(|e| e.to_string())
}

pub fn sanitize(mut s: Settings) -> Settings {
    s.performance.cpu_limit = s.performance.cpu_limit.clamp(5, 100);
    s.schedule.cpu_limit = s.schedule.cpu_limit.clamp(5, 100);
    s.scan.top_files = s.scan.top_files.clamp(100, 10_000);
    s.log_retention_days = s.log_retention_days.clamp(1, 365);
    s.exclusions.retain(|e| !e.trim().is_empty());
    s
}
