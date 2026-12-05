//! Cleanup / scan history (JSON, newest last).

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::util;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct HistoryEntry {
    pub ts: i64,
    /// "clean" | "scan" | "delete" | "dupes"
    pub kind: String,
    /// "manual" | "scheduled" | "tray"
    pub trigger: String,
    pub preset: Option<String>,
    pub bytes: u64,
    pub files: u64,
    pub duration_ms: u64,
    pub dry_run: bool,
    pub details: Vec<(String, u64)>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HistorySummary {
    pub total_freed: u64,
    pub total_files: u64,
    pub cleanups: u64,
    pub last_clean: Option<i64>,
    pub last_scan: Option<i64>,
}

static LOCK: Mutex<()> = Mutex::new(());
const CAP: usize = 1000;

fn path() -> std::path::PathBuf {
    util::data_dir().join("history.json")
}

pub fn load() -> Vec<HistoryEntry> {
    std::fs::read_to_string(path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn append(e: HistoryEntry) {
    let _g = LOCK.lock();
    let mut all = load();
    all.push(e);
    if all.len() > CAP {
        let drop = all.len() - CAP;
        all.drain(..drop);
    }
    if let Ok(json) = serde_json::to_string(&all) {
        let _ = std::fs::write(path(), json);
    }
}

pub fn summary(all: &[HistoryEntry]) -> HistorySummary {
    let mut s = HistorySummary::default();
    for e in all {
        if e.dry_run {
            continue;
        }
        match e.kind.as_str() {
            "clean" | "delete" | "dupes" => {
                s.total_freed += e.bytes;
                s.total_files += e.files;
                if e.kind == "clean" {
                    s.cleanups += 1;
                    s.last_clean = Some(s.last_clean.map_or(e.ts, |t| t.max(e.ts)));
                }
            }
            "scan" => s.last_scan = Some(s.last_scan.map_or(e.ts, |t| t.max(e.ts))),
            _ => {}
        }
    }
    s
}

pub fn clear() {
    let _g = LOCK.lock();
    let _ = std::fs::remove_file(path());
}
