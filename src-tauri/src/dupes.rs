//! Duplicate file finder: size buckets -> partial BLAKE3 -> full BLAKE3,
//! hard links detected by NTFS file id so they are never reported as waste.

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::io::AsRawHandle;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Serialize;
use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};

use crate::throttle::Throttle;
use crate::util::{enumerate_dir, join};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DupFile {
    pub path: String,
    pub modified: i64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DupGroup {
    pub size: u64,
    pub hash: String,
    pub files: Vec<DupFile>,
    pub wasted: u64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DupResult {
    pub groups: Vec<DupGroup>,
    pub wasted: u64,
    pub scanned: u64,
    pub hashed_bytes: u64,
    pub duration_ms: u64,
    pub cancelled: bool,
}

pub struct DupProgress {
    pub phase: AtomicU64, // 0 walk, 1 partial, 2 full
    pub files: AtomicU64,
    pub candidates: AtomicU64,
    pub hashed: AtomicU64,
    pub hashed_bytes: AtomicU64,
}

impl DupProgress {
    pub fn new() -> Self {
        Self {
            phase: AtomicU64::new(0),
            files: AtomicU64::new(0),
            candidates: AtomicU64::new(0),
            hashed: AtomicU64::new(0),
            hashed_bytes: AtomicU64::new(0),
        }
    }
}

struct Cand {
    path: String,
    size: u64,
    mtime: i64,
}

fn walk(
    dir: &str,
    min: u64,
    out: &Mutex<Vec<Cand>>,
    cancel: &AtomicBool,
    th: &Throttle,
    prog: &DupProgress,
    exclusions: &[String],
) {
    if cancel.load(Ordering::Relaxed) {
        return;
    }
    let mut subs = Vec::new();
    let mut local = Vec::new();
    let _ = enumerate_dir(dir, |e| {
        if e.is_dir() {
            if !e.is_reparse() {
                subs.push(join(dir, &e.name_string()));
            }
        } else if !e.is_cloud() && e.size >= min {
            local.push(Cand {
                path: join(dir, &e.name_string()),
                size: e.size,
                mtime: e.mtime,
            });
        }
    });
    prog.files.fetch_add(local.len() as u64, Ordering::Relaxed);
    if !local.is_empty() {
        out.lock().extend(local);
    }
    th.tick();
    subs.par_iter()
        .filter(|s| {
            let l = s.to_lowercase();
            !exclusions.iter().any(|e| {
                let e = e.trim_end_matches('\\').to_lowercase();
                !e.is_empty() && (l == e || l.starts_with(&format!("{e}\\")))
            })
        })
        .for_each(|s| walk(s, min, out, cancel, th, prog, exclusions));
}

fn file_id(f: &std::fs::File) -> Option<(u32, u64)> {
    unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        if GetFileInformationByHandle(f.as_raw_handle() as _, &mut info) != 0 {
            Some((
                info.dwVolumeSerialNumber,
                ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
            ))
        } else {
            None
        }
    }
}

const EDGE: u64 = 64 * 1024;

fn partial_hash(path: &str, size: u64) -> Option<([u8; 32], (u32, u64))> {
    let mut f = std::fs::File::open(path).ok()?;
    let id = file_id(&f).unwrap_or((0, 0));
    let mut h = blake3::Hasher::new();
    if size <= EDGE * 2 {
        // small file: the "partial" hash is already the full content hash
        let mut buf = Vec::with_capacity(size as usize);
        f.read_to_end(&mut buf).ok()?;
        h.update(&buf);
    } else {
        let mut buf = vec![0u8; EDGE as usize];
        let n = read_full(&mut f, &mut buf)?;
        h.update(&buf[..n]);
        f.seek(SeekFrom::End(-(EDGE as i64))).ok()?;
        let n = read_full(&mut f, &mut buf)?;
        h.update(&buf[..n]);
    }
    Some((*h.finalize().as_bytes(), id))
}

fn read_full(f: &mut std::fs::File, buf: &mut [u8]) -> Option<usize> {
    let mut total = 0;
    while total < buf.len() {
        match f.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(_) => return None,
        }
    }
    Some(total)
}

fn full_hash(path: &str, cancel: &AtomicBool, th: &Throttle, prog: &DupProgress) -> Option<[u8; 32]> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return None;
        }
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        prog.hashed_bytes.fetch_add(n as u64, Ordering::Relaxed);
        th.tick();
    }
    Some(*h.finalize().as_bytes())
}

pub fn find(
    roots: &[String],
    min_size: u64,
    cancel: &AtomicBool,
    th: &Throttle,
    pool: &rayon::ThreadPool,
    prog: &DupProgress,
    exclusions: &[String],
) -> DupResult {
    let started = crate::util::now_ms();
    pool.install(|| {
        let all = Mutex::new(Vec::<Cand>::new());
        roots
            .par_iter()
            .for_each(|r| walk(r.trim_end_matches('\\'), min_size.max(1), &all, cancel, th, prog, exclusions));
        let mut all = all.into_inner();
        // the same file reachable through two roots
        all.sort_unstable_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
        all.dedup_by(|a, b| a.path.eq_ignore_ascii_case(&b.path));
        let scanned = all.len() as u64;

        // 1) group by size
        let mut by_size: HashMap<u64, Vec<Cand>> = HashMap::new();
        for c in all {
            by_size.entry(c.size).or_default().push(c);
        }
        let groups: Vec<Vec<Cand>> = by_size.into_values().filter(|g| g.len() > 1).collect();
        prog.candidates
            .store(groups.iter().map(|g| g.len() as u64).sum(), Ordering::Relaxed);
        prog.phase.store(1, Ordering::Relaxed);

        // 2) partial hash (+ hard-link dedupe)
        let partial: Vec<([u8; 32], Vec<Cand>)> = groups
            .into_par_iter()
            .flat_map_iter(|g| {
                let mut m: HashMap<[u8; 32], Vec<Cand>> = HashMap::new();
                let mut ids = std::collections::HashSet::new();
                for c in g {
                    if cancel.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Some((h, id)) = partial_hash(&c.path, c.size) {
                        prog.hashed.fetch_add(1, Ordering::Relaxed);
                        if id != (0, 0) && !ids.insert(id) {
                            continue; // hard link to a file we already have
                        }
                        m.entry(h).or_default().push(c);
                    }
                    th.tick();
                }
                m.into_iter().filter(|(_, v)| v.len() > 1).collect::<Vec<_>>()
            })
            .collect();
        prog.phase.store(2, Ordering::Relaxed);

        // 3) full hash for files bigger than what the partial hash covered
        let mut out: Vec<DupGroup> = partial
            .into_par_iter()
            .flat_map_iter(|(ph, g)| {
                let size = g[0].size;
                if size <= EDGE * 2 {
                    let hash = blake3::Hash::from(ph).to_hex()[..16].to_string();
                    return vec![make_group(size, hash, g)];
                }
                let mut m: HashMap<[u8; 32], Vec<Cand>> = HashMap::new();
                for c in g {
                    if let Some(h) = full_hash(&c.path, cancel, th, prog) {
                        m.entry(h).or_default().push(c);
                    }
                }
                m.into_iter()
                    .filter(|(_, v)| v.len() > 1)
                    .map(|(h, v)| make_group(size, blake3::Hash::from(h).to_hex()[..16].to_string(), v))
                    .collect()
            })
            .collect();
        out.sort_unstable_by(|a, b| b.wasted.cmp(&a.wasted));
        let wasted = out.iter().map(|g| g.wasted).sum();
        DupResult {
            groups: out,
            wasted,
            scanned,
            hashed_bytes: prog.hashed_bytes.load(Ordering::Relaxed),
            duration_ms: (crate::util::now_ms() - started).max(0) as u64,
            cancelled: cancel.load(Ordering::Relaxed),
        }
    })
}

fn make_group(size: u64, hash: String, mut v: Vec<Cand>) -> DupGroup {
    v.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    let n = v.len() as u64;
    DupGroup {
        size,
        hash,
        wasted: size * (n - 1),
        files: v
            .into_iter()
            .map(|c| DupFile {
                path: c.path,
                modified: c.mtime,
            })
            .collect(),
    }
}
