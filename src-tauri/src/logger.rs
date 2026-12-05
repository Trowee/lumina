//! Structured logging: daily rotating files in %LOCALAPPDATA%\Lumina\logs,
//! an in-memory ring buffer for the UI and live events to the window.

use std::collections::VecDeque;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::OnceLock;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::util;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Debug = 0,
    Info = 1,
    Warn = 2,
    Error = 3,
}

impl Level {
    pub fn parse(s: &str) -> Level {
        match s.to_ascii_lowercase().as_str() {
            "debug" => Level::Debug,
            "warn" | "warning" => Level::Warn,
            "error" => Level::Error,
            _ => Level::Info,
        }
    }
    fn tag(self) -> &'static str {
        match self {
            Level::Debug => "DEBUG",
            Level::Info => "INFO ",
            Level::Warn => "WARN ",
            Level::Error => "ERROR",
        }
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct LogEntry {
    pub ts: i64,
    pub level: Level,
    pub cat: String,
    pub msg: String,
}

const RING_CAP: usize = 4000;

struct Logger {
    min_level: AtomicU8,
    file: Mutex<Option<(String, File)>>,
    ring: Mutex<VecDeque<LogEntry>>,
    app: OnceLock<AppHandle>,
}

static LOGGER: OnceLock<Logger> = OnceLock::new();

fn logger() -> &'static Logger {
    LOGGER.get_or_init(|| Logger {
        min_level: AtomicU8::new(Level::Info as u8),
        file: Mutex::new(None),
        ring: Mutex::new(VecDeque::with_capacity(RING_CAP)),
        app: OnceLock::new(),
    })
}

pub fn init(level: &str, retention_days: u32) {
    set_level(level);
    cleanup_old(retention_days);
}

pub fn attach_app(app: AppHandle) {
    let _ = logger().app.set(app);
}

pub fn set_level(level: &str) {
    logger()
        .min_level
        .store(Level::parse(level) as u8, Ordering::Relaxed);
}

pub fn log(level: Level, cat: &str, msg: impl Into<String>) {
    let lg = logger();
    if (level as u8) < lg.min_level.load(Ordering::Relaxed) {
        return;
    }
    let entry = LogEntry {
        ts: util::now_ms(),
        level,
        cat: cat.to_string(),
        msg: msg.into(),
    };
    write_file(&entry);
    {
        let mut ring = lg.ring.lock();
        if ring.len() >= RING_CAP {
            ring.pop_front();
        }
        ring.push_back(entry.clone());
    }
    if level >= Level::Info {
        if let Some(app) = lg.app.get() {
            let _ = app.emit("log", &entry);
        }
    }
}

fn write_file(e: &LogEntry) {
    let lg = logger();
    let now = chrono::Local::now();
    let day = now.format("%Y-%m-%d").to_string();
    let mut guard = lg.file.lock();
    let reopen = match guard.as_ref() {
        Some((d, _)) => d != &day,
        None => true,
    };
    if reopen {
        let path = util::logs_dir().join(format!("lumina-{day}.log"));
        match OpenOptions::new().create(true).append(true).open(path) {
            Ok(f) => *guard = Some((day, f)),
            Err(_) => return,
        }
    }
    if let Some((_, f)) = guard.as_mut() {
        let ts = chrono::DateTime::from_timestamp_millis(e.ts)
            .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M:%S%.3f").to_string())
            .unwrap_or_default();
        let msg = e.msg.replace('\n', " | ");
        let _ = writeln!(f, "{ts} [{}] {:<9} {msg}", e.level.tag(), e.cat);
    }
}

pub fn session_entries() -> Vec<LogEntry> {
    logger().ring.lock().iter().cloned().collect()
}

pub fn clear_session() {
    logger().ring.lock().clear();
}

fn cleanup_old(retention_days: u32) {
    let days = retention_days.max(1) as u64;
    let cutoff = std::time::SystemTime::now() - std::time::Duration::from_secs(days * 86_400);
    if let Ok(rd) = std::fs::read_dir(util::logs_dir()) {
        for e in rd.flatten() {
            if let Ok(meta) = e.metadata() {
                if meta.modified().map(|m| m < cutoff).unwrap_or(false) {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }
}

#[derive(Serialize)]
pub struct LogFileInfo {
    pub name: String,
    pub size: u64,
}

pub fn list_files() -> Vec<LogFileInfo> {
    let mut out: Vec<LogFileInfo> = std::fs::read_dir(util::logs_dir())
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_name().to_string_lossy().ends_with(".log"))
                .map(|e| LogFileInfo {
                    name: e.file_name().to_string_lossy().to_string(),
                    size: e.metadata().map(|m| m.len()).unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| b.name.cmp(&a.name));
    out
}

/// Parse a log file back into entries (best effort, newest last).
pub fn read_file(name: &str) -> Vec<LogEntry> {
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return vec![];
    }
    let text = std::fs::read_to_string(util::logs_dir().join(name)).unwrap_or_default();
    let mut out = Vec::new();
    for line in text.lines() {
        // "YYYY-MM-DD HH:MM:SS.mmm [LEVEL] cat       msg"
        if line.len() < 33 {
            continue;
        }
        let ts_str = &line[..23];
        let ts = chrono::NaiveDateTime::parse_from_str(ts_str, "%Y-%m-%d %H:%M:%S%.3f")
            .ok()
            .and_then(|n| n.and_local_timezone(chrono::Local).single())
            .map(|d| d.timestamp_millis())
            .unwrap_or(0);
        let rest = &line[24..];
        let (lvl, rest) = match rest.find(']') {
            Some(i) => (rest[1..i].trim(), rest[i + 1..].trim_start()),
            None => ("INFO", rest),
        };
        let (cat, msg) = match rest.find(' ') {
            Some(i) => (rest[..i].to_string(), rest[i..].trim().to_string()),
            None => (String::new(), rest.to_string()),
        };
        out.push(LogEntry {
            ts,
            level: Level::parse(lvl),
            cat,
            msg,
        });
    }
    if out.len() > 20_000 {
        out.drain(..out.len() - 20_000);
    }
    out
}

#[macro_export]
macro_rules! log_info {
    ($cat:expr, $($arg:tt)*) => { $crate::logger::log($crate::logger::Level::Info, $cat, format!($($arg)*)) };
}
#[macro_export]
macro_rules! log_warn {
    ($cat:expr, $($arg:tt)*) => { $crate::logger::log($crate::logger::Level::Warn, $cat, format!($($arg)*)) };
}
#[macro_export]
macro_rules! log_error {
    ($cat:expr, $($arg:tt)*) => { $crate::logger::log($crate::logger::Level::Error, $cat, format!($($arg)*)) };
}
#[macro_export]
macro_rules! log_debug {
    ($cat:expr, $($arg:tt)*) => { $crate::logger::log($crate::logger::Level::Debug, $cat, format!($($arg)*)) };
}
