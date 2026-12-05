//! "Diagnosis": turns a scan into human readable findings with actions.
//! Texts are produced in the UI (i18n) from ids + numbers.

use serde::Serialize;

use crate::scanner::{ScanResult, KIND_NAMES, K_GAME, K_INSTALLER, K_VIDEO};
use crate::system::DriveInfo;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Insight {
    pub id: String,
    /// "warn" | "tip" | "info"
    pub severity: String,
    pub bytes: u64,
    pub count: u64,
    pub path: Option<String>,
    /// UI action: "clean", "empty_recycle_bin", "hibernate_off", "disk_cleanup",
    /// "dism_cleanup", "lens:<path>", "large:<kind>", "dev", "elevate", "dupes"
    pub action: Option<String>,
    pub admin: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub score: u32,
    pub free_pct: f64,
    pub space: u32,
    pub junk: u32,
    pub care: u32,
}

fn ins(id: &str, sev: &str, bytes: u64) -> Insight {
    Insight {
        id: id.into(),
        severity: sev.into(),
        bytes,
        count: 0,
        path: None,
        action: None,
        admin: false,
    }
}

const GB: u64 = 1 << 30;
const MB: u64 = 1 << 20;

pub fn health(drives: &[DriveInfo], junk: Option<u64>, last_clean: Option<i64>) -> Health {
    let sys = drives.iter().find(|d| d.system).or(drives.first());
    let free_pct = sys
        .map(|d| d.free as f64 / d.total.max(1) as f64 * 100.0)
        .unwrap_or(50.0);
    let space = if free_pct >= 30.0 {
        60.0
    } else if free_pct <= 3.0 {
        0.0
    } else {
        (free_pct - 3.0) / 27.0 * 60.0
    } as u32;
    let junk_s = match junk {
        None => 15,
        Some(b) if b < 512 * MB => 25,
        Some(b) => (25.0 - (b as f64 / GB as f64 * 2.0).min(20.0)) as u32,
    };
    let care = match last_clean {
        None => 5,
        Some(ts) => {
            let days = (crate::util::now_unix() - ts / 1000) / 86_400;
            if days <= 7 {
                15
            } else if days <= 30 {
                10
            } else {
                5
            }
        }
    };
    Health {
        score: (space + junk_s + care).min(100),
        free_pct,
        space,
        junk: junk_s,
        care,
    }
}

pub fn build(
    scan: Option<&ScanResult>,
    drives: &[DriveInfo],
    junk: Option<u64>,
    recycle: (u64, u64),
    admin: bool,
) -> Vec<Insight> {
    let mut v = Vec::new();

    for d in drives.iter().filter(|d| d.kind == "fixed") {
        let pct = d.free as f64 / d.total.max(1) as f64;
        if pct < 0.10 {
            let mut i = ins("low_space", "warn", d.free);
            i.path = Some(d.root.clone());
            i.count = (pct * 1000.0) as u64; // per-mille for the UI
            v.push(i);
        }
    }
    if let Some(j) = junk {
        if j > 100 * MB {
            let mut i = ins("junk", "tip", j);
            i.action = Some("clean".into());
            v.push(i);
        }
    }
    if recycle.0 > 300 * MB {
        let mut i = ins("recycle_bin", "tip", recycle.0);
        i.count = recycle.1;
        i.action = Some("empty_recycle_bin".into());
        v.push(i);
    }

    let Some(scan) = scan else {
        let mut i = ins("no_scan", "info", 0);
        i.action = Some("scan".into());
        v.push(i);
        return v;
    };

    for s in &scan.special {
        match s.name.as_str() {
            "hiberfil.sys" if s.size > 512 * MB => {
                let mut i = ins("hiberfil", "tip", s.size);
                i.path = Some(s.path.clone());
                i.action = Some("hibernate_off".into());
                i.admin = true;
                v.push(i);
            }
            "pagefile.sys" if s.size > GB => {
                // Auto-managed pagefiles can grow far beyond what is ever used.
                let big = s.size > 16 * GB;
                let mut i = ins("pagefile", if big { "tip" } else { "info" }, s.size);
                i.path = Some(s.path.clone());
                if big {
                    i.action = Some("pagefile_settings".into());
                }
                v.push(i);
            }
            _ => {}
        }
    }

    let sysdrive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
    let windir = std::env::var("SystemRoot").unwrap_or_else(|_| format!("{sysdrive}\\Windows"));
    let size_at = |p: &str| -> Option<u64> {
        let idx = scan.find_path(p)?;
        scan.node_at(&idx).map(|n| n.size)
    };

    if let Some(sz) = size_at(&format!("{sysdrive}\\Windows.old")) {
        if sz > 256 * MB {
            let mut i = ins("windows_old", "tip", sz);
            i.path = Some(format!("{sysdrive}\\Windows.old"));
            i.action = Some("disk_cleanup".into());
            i.admin = true;
            v.push(i);
        }
    }
    if let Some(sz) = size_at(&format!("{windir}\\WinSxS")) {
        if sz > 7 * GB {
            let mut i = ins("winsxs", "info", sz);
            i.path = Some(format!("{windir}\\WinSxS"));
            i.action = Some("dism_cleanup".into());
            i.admin = true;
            v.push(i);
        }
    }
    if let Some(dmp) = scan
        .top_files
        .iter()
        .find(|f| f.path.to_lowercase().ends_with("\\windows\\memory.dmp"))
    {
        let mut i = ins("memory_dmp", "tip", dmp.size);
        i.path = Some(dmp.path.clone());
        i.action = Some("clean".into());
        v.push(i);
    }

    if let Ok(profile) = std::env::var("USERPROFILE") {
        let dl = format!("{profile}\\Downloads");
        if let Some(sz) = size_at(&dl) {
            if sz > 2 * GB {
                let dl_l = format!("{}\\", dl.to_lowercase());
                let inst: u64 = scan.top_kind[K_INSTALLER]
                    .iter()
                    .chain(scan.top_kind[7].iter().filter(|f| f.path.to_lowercase().ends_with(".exe")))
                    .chain(scan.top_kind[4].iter())
                    .chain(scan.top_kind[5].iter())
                    .filter(|f| f.path.to_lowercase().starts_with(&dl_l))
                    .map(|f| f.size)
                    .sum();
                let mut i = ins("downloads", "tip", sz);
                i.count = inst;
                i.path = Some(dl.clone());
                i.action = Some(format!("lens:{dl}"));
                v.push(i);
            }
        }
    }

    let kb = |k: usize| scan.kind_bytes.get(k).copied().unwrap_or(0);
    let kc = |k: usize| scan.kind_count.get(k).copied().unwrap_or(0);
    if kb(K_VIDEO) > 2 * GB {
        let mut i = ins("videos", "info", kb(K_VIDEO));
        i.count = kc(K_VIDEO);
        i.action = Some("large:video".into());
        v.push(i);
    }
    if kb(5) > 2 * GB {
        let mut i = ins("disk_images", "tip", kb(5));
        i.count = kc(5);
        i.action = Some("large:diskimage".into());
        v.push(i);
    }
    if kb(4) > 3 * GB {
        let mut i = ins("archives", "info", kb(4));
        i.count = kc(4);
        i.action = Some("large:archive".into());
        v.push(i);
    }
    if kb(K_GAME) > 5 * GB {
        let mut i = ins("games", "info", kb(K_GAME));
        i.count = kc(K_GAME);
        v.push(i);
    }
    let dev_total: u64 = scan.dev_dirs.iter().map(|d| d.size).sum();
    if dev_total > 300 * MB {
        let mut i = ins("dev", "tip", dev_total);
        i.count = scan.dev_dirs.len() as u64;
        i.action = Some("dev".into());
        v.push(i);
    }
    let huge = scan.top_files.iter().filter(|f| f.size >= GB).count() as u64;
    if huge > 0 {
        let mut i = ins("huge_files", "info", scan.top_files.iter().filter(|f| f.size >= GB).map(|f| f.size).sum());
        i.count = huge;
        i.action = Some("large:all".into());
        v.push(i);
    }
    if scan.stale_bytes > 5 * GB {
        let mut i = ins("stale", "info", scan.stale_bytes);
        i.count = scan.stale_count;
        v.push(i);
    }
    if scan.cloud_bytes > 0 {
        let mut i = ins("cloud", "info", scan.cloud_bytes);
        i.count = scan.cloud_count;
        v.push(i);
    }
    if scan.denied > 0 && !admin {
        let mut i = ins("denied", "tip", 0);
        i.count = scan.denied;
        i.action = Some("elevate".into());
        v.push(i);
    }
    let mut d = ins("dupes", "info", 0);
    d.action = Some("dupes".into());
    v.push(d);

    let rank = |s: &str| match s {
        "warn" => 0,
        "tip" => 1,
        _ => 2,
    };
    v.sort_by(|a, b| rank(&a.severity).cmp(&rank(&b.severity)).then(b.bytes.cmp(&a.bytes)));
    let _ = KIND_NAMES;
    v
}
