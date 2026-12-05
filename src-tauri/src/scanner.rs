//! Disk analysis engine.
//!
//! A work-stealing parallel walk built directly on `FindFirstFileExW`
//! (basic info level + large fetch). Only directories are kept in the tree
//! (files are aggregated), so memory stays small even for millions of files.
//! Biggest files are tracked with lock-light top-N heaps, globally and per type.

use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::io::{BufReader, BufWriter};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::throttle::Throttle;
use crate::util::{self, enumerate_dir, join};

pub const KINDS: usize = 12;
pub const KIND_NAMES: [&str; KINDS] = [
    "video", "image", "audio", "document", "archive", "diskimage", "installer", "app", "dev",
    "game", "temp", "other",
];
pub const K_VIDEO: usize = 0;
pub const K_INSTALLER: usize = 6;
pub const K_GAME: usize = 9;
pub const K_OTHER: usize = 11;

pub const FLAG_DENIED: u8 = 1;
pub const FLAG_LINKS: u8 = 2;
pub const FLAG_DEV: u8 = 4;

// ---------------------------------------------------------------- classification

fn ext_of(name: &[u16]) -> ([u8; 12], usize) {
    let mut buf = [0u8; 12];
    let dot = match name.iter().rposition(|&c| c == b'.' as u16) {
        Some(d) if d + 1 < name.len() => d,
        _ => return (buf, 0),
    };
    let ext = &name[dot + 1..];
    if ext.len() > 12 {
        return (buf, 0);
    }
    for (i, &c) in ext.iter().enumerate() {
        if c > 127 {
            return (buf, 0);
        }
        buf[i] = (c as u8).to_ascii_lowercase();
    }
    (buf, ext.len())
}

pub fn classify_ext(ext: &[u8], size: u64) -> usize {
    match ext {
        b"mp4" | b"mkv" | b"avi" | b"mov" | b"wmv" | b"flv" | b"webm" | b"m4v" | b"mpg"
        | b"mpeg" | b"3gp" | b"vob" | b"m2ts" | b"mts" | b"ogv" | b"rmvb" | b"divx" | b"bik" => 0,
        b"ts" => {
            if size >= 1 << 20 {
                0
            } else {
                8
            }
        }
        b"jpg" | b"jpeg" | b"png" | b"gif" | b"bmp" | b"tif" | b"tiff" | b"webp" | b"heic"
        | b"heif" | b"raw" | b"cr2" | b"cr3" | b"nef" | b"arw" | b"dng" | b"psd" | b"svg"
        | b"ico" | b"avif" | b"jxl" | b"orf" | b"rw2" | b"xcf" | b"kra" => 1,
        b"mp3" | b"wav" | b"flac" | b"aac" | b"ogg" | b"m4a" | b"wma" | b"opus" | b"aiff"
        | b"aif" | b"alac" | b"mid" | b"midi" | b"ape" => 2,
        b"pdf" | b"doc" | b"docx" | b"xls" | b"xlsx" | b"ppt" | b"pptx" | b"odt" | b"ods"
        | b"odp" | b"txt" | b"rtf" | b"md" | b"epub" | b"csv" | b"one" | b"pst" | b"ost"
        | b"mobi" | b"djvu" | b"xps" => 3,
        b"zip" | b"rar" | b"7z" | b"tar" | b"gz" | b"bz2" | b"xz" | b"zst" | b"tgz" | b"cab"
        | b"lz4" | b"lzma" | b"lzh" | b"arj" => 4,
        b"iso" | b"img" | b"vhd" | b"vhdx" | b"vmdk" | b"vdi" | b"qcow2" | b"dmg" | b"wim"
        | b"esd" | b"avhdx" | b"vmem" | b"vmsn" | b"nrg" => 5,
        b"msi" | b"msix" | b"msixbundle" | b"appx" | b"appxbundle" | b"msp" | b"msu" => 6,
        b"exe" | b"dll" | b"sys" | b"ocx" | b"drv" | b"mui" | b"cpl" | b"scr" | b"efi"
        | b"winmd" | b"cat" | b"node" => 7,
        b"rs" | b"js" | b"mjs" | b"cjs" | b"jsx" | b"tsx" | b"py" | b"pyc" | b"c" | b"cc"
        | b"cpp" | b"h" | b"hpp" | b"cs" | b"java" | b"class" | b"jar" | b"go" | b"kt"
        | b"swift" | b"json" | b"xml" | b"yml" | b"yaml" | b"toml" | b"html" | b"css"
        | b"scss" | b"lock" | b"pdb" | b"obj" | b"o" | b"lib" | b"a" | b"rlib" | b"rmeta"
        | b"whl" | b"map" | b"ilk" | b"ipch" | b"pch" | b"idb" | b"wasm" | b"d" | b"crate" => 8,
        b"pak" | b"vpk" | b"bsa" | b"ba2" | b"uasset" | b"ubulk" | b"utoc" | b"ucas"
        | b"assets" | b"resource" | b"bank" | b"pck" | b"forge" | b"gcf" | b"ncm" | b"rpf"
        | b"big" | b"wad" | b"esm" | b"esp" | b"upk" | b"xxx" | b"vfs" | b"cpk" | b"arc" => 9,
        b"tmp" | b"temp" | b"log" | b"dmp" | b"etl" | b"bak" | b"old" | b"chk" | b"cache"
        | b"crdownload" | b"part" | b"partial" | b"evtx" | b"hdmp" | b"mdmp" => 10,
        _ => K_OTHER,
    }
}

pub fn classify_wide(name: &[u16], size: u64) -> usize {
    let (buf, len) = ext_of(name);
    if len == 0 {
        return K_OTHER;
    }
    classify_ext(&buf[..len], size)
}

fn eq_ci(name: &[u16], s: &str) -> bool {
    name.len() == s.len()
        && name
            .iter()
            .zip(s.bytes())
            .all(|(&a, b)| a < 128 && (a as u8).eq_ignore_ascii_case(&b))
}

fn dev_kind(dir_name: &str, has_cargo: bool, has_csproj: bool) -> Option<&'static str> {
    let l = dir_name.to_ascii_lowercase();
    match l.as_str() {
        "node_modules" => Some("node_modules"),
        "target" if has_cargo => Some("rust_target"),
        "bin" | "obj" if has_csproj => Some("dotnet_build"),
        ".next" => Some("next"),
        ".nuxt" => Some("nuxt"),
        ".parcel-cache" => Some("parcel"),
        ".angular" => Some("angular"),
        ".turbo" => Some("turbo"),
        ".svelte-kit" => Some("svelte"),
        ".gradle" => Some("gradle"),
        _ => None,
    }
}

// ---------------------------------------------------------------- data model

#[derive(Serialize, Deserialize, Default)]
pub struct DirNode {
    pub name: Box<str>,
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub own_size: u64,
    pub own_files: u32,
    pub newest: i64,
    pub flags: u8,
    pub children: Vec<DirNode>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub modified: i64,
    pub kind: u8,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DevDir {
    pub path: String,
    pub kind: String,
    pub size: u64,
    pub newest: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SpecialFile {
    pub path: String,
    pub name: String,
    pub size: u64,
}

struct HeapItem(FileEntry);
impl PartialEq for HeapItem {
    fn eq(&self, o: &Self) -> bool {
        self.0.size == o.0.size
    }
}
impl Eq for HeapItem {}
impl PartialOrd for HeapItem {
    fn partial_cmp(&self, o: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(o))
    }
}
impl Ord for HeapItem {
    fn cmp(&self, o: &Self) -> std::cmp::Ordering {
        self.0.size.cmp(&o.0.size)
    }
}

pub struct TopN {
    cap: usize,
    min: AtomicU64,
    heap: Mutex<BinaryHeap<Reverse<HeapItem>>>,
}

impl TopN {
    pub fn new(cap: usize, floor: u64) -> Self {
        Self {
            cap,
            min: AtomicU64::new(floor),
            heap: Mutex::new(BinaryHeap::with_capacity(cap + 1)),
        }
    }

    #[inline]
    pub fn wants(&self, size: u64) -> bool {
        size > 0 && size >= self.min.load(Ordering::Relaxed)
    }

    pub fn offer(&self, size: u64, make: impl FnOnce() -> FileEntry) {
        if !self.wants(size) {
            return;
        }
        let mut h = self.heap.lock();
        if h.len() < self.cap {
            h.push(Reverse(HeapItem(make())));
        } else if let Some(Reverse(top)) = h.peek() {
            if size > top.0.size {
                h.pop();
                h.push(Reverse(HeapItem(make())));
            } else {
                return;
            }
        }
        if h.len() >= self.cap {
            if let Some(Reverse(top)) = h.peek() {
                self.min.store(top.0.size, Ordering::Relaxed);
            }
        }
    }

    pub fn into_sorted(self) -> Vec<FileEntry> {
        let mut v: Vec<FileEntry> = self.heap.into_inner().into_iter().map(|r| r.0 .0).collect();
        v.sort_unstable_by(|a, b| b.size.cmp(&a.size));
        v
    }
}

pub struct ScanCtx {
    pub cancel: Arc<AtomicBool>,
    pub throttle: Arc<Throttle>,
    pub files: AtomicU64,
    pub dirs: AtomicU64,
    pub bytes: AtomicU64,
    pub denied: AtomicU64,
    pub current: Mutex<String>,
    top: TopN,
    top_kind: Vec<TopN>,
    kind_bytes: [AtomicU64; KINDS],
    kind_count: [AtomicU64; KINDS],
    stale_cutoff: i64,
    stale_bytes: AtomicU64,
    stale_count: AtomicU64,
    cloud_bytes: AtomicU64,
    cloud_count: AtomicU64,
    dev_dirs: Mutex<Vec<DevDir>>,
    special: Mutex<Vec<SpecialFile>>,
    exclusions: Vec<String>,
    skip_cloud: bool,
}

impl ScanCtx {
    pub fn new(
        cancel: Arc<AtomicBool>,
        throttle: Arc<Throttle>,
        top_files: usize,
        stale_days: u32,
        exclusions: &[String],
        skip_cloud: bool,
    ) -> Self {
        Self {
            cancel,
            throttle,
            files: AtomicU64::new(0),
            dirs: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            denied: AtomicU64::new(0),
            current: Mutex::new(String::new()),
            top: TopN::new(top_files, 1 << 20),
            top_kind: (0..KINDS).map(|_| TopN::new(400, 256 << 10)).collect(),
            kind_bytes: std::array::from_fn(|_| AtomicU64::new(0)),
            kind_count: std::array::from_fn(|_| AtomicU64::new(0)),
            stale_cutoff: util::now_unix() - stale_days.max(1) as i64 * 86_400,
            stale_bytes: AtomicU64::new(0),
            stale_count: AtomicU64::new(0),
            cloud_bytes: AtomicU64::new(0),
            cloud_count: AtomicU64::new(0),
            dev_dirs: Mutex::new(Vec::new()),
            special: Mutex::new(Vec::new()),
            exclusions: exclusions
                .iter()
                .map(|e| e.trim().trim_end_matches('\\').to_lowercase())
                .filter(|e| !e.is_empty())
                .collect(),
            skip_cloud,
        }
    }

    fn is_excluded(&self, path: &str) -> bool {
        if self.exclusions.is_empty() {
            return false;
        }
        let l = path.to_lowercase();
        self.exclusions.iter().any(|e| {
            l == *e || (l.starts_with(e.as_str()) && l.as_bytes().get(e.len()) == Some(&b'\\'))
        })
    }
}

#[derive(Serialize, Deserialize, Default)]
pub struct ScanResult {
    pub started: i64,
    pub duration_ms: u64,
    pub cancelled: bool,
    pub admin: bool,
    pub roots: Vec<String>,
    pub virtual_root: bool,
    pub tree: DirNode,
    pub top_files: Vec<FileEntry>,
    pub top_kind: Vec<Vec<FileEntry>>,
    pub kind_bytes: Vec<u64>,
    pub kind_count: Vec<u64>,
    pub stale_bytes: u64,
    pub stale_count: u64,
    pub cloud_bytes: u64,
    pub cloud_count: u64,
    pub denied: u64,
    pub dev_dirs: Vec<DevDir>,
    pub special: Vec<SpecialFile>,
    pub files: u64,
    pub dirs: u64,
    pub bytes: u64,
}

// ---------------------------------------------------------------- the walk

fn scan_dir(ctx: &ScanCtx, path: &str, name: Box<str>, depth: u32, in_dev: bool) -> DirNode {
    let mut node = DirNode {
        name,
        ..Default::default()
    };
    if ctx.cancel.load(Ordering::Relaxed) {
        return node;
    }

    let mut subdirs: Vec<String> = Vec::new();
    let mut kb = [0u64; KINDS];
    let mut kc = [0u64; KINDS];
    let (mut stale_b, mut stale_c, mut cloud_b, mut cloud_c) = (0u64, 0u64, 0u64, 0u64);
    let (mut has_cargo, mut has_csproj) = (false, false);

    let res = enumerate_dir(path, |e| {
        if e.is_dir() {
            if e.is_reparse() {
                node.flags |= FLAG_LINKS;
            } else {
                subdirs.push(e.name_string());
            }
            return;
        }
        if e.is_cloud() && ctx.skip_cloud {
            cloud_b += e.size;
            cloud_c += 1;
            return;
        }
        let size = e.size;
        node.own_size += size;
        node.own_files += 1;
        if e.mtime > node.newest {
            node.newest = e.mtime;
        }
        let kind = classify_wide(e.name, size);
        kb[kind] += size;
        kc[kind] += 1;
        if e.mtime > 0 && e.mtime < ctx.stale_cutoff {
            stale_b += size;
            stale_c += 1;
        }
        if e.name.len() == 10 && eq_ci(e.name, "cargo.toml") {
            has_cargo = true;
        }
        if e.name.len() > 7 {
            let (buf, len) = ext_of(e.name);
            if &buf[..len] == b"csproj" {
                has_csproj = true;
            }
        }
        if depth == 0 {
            let n = e.name_string().to_ascii_lowercase();
            if matches!(n.as_str(), "hiberfil.sys" | "pagefile.sys" | "swapfile.sys") {
                ctx.special.lock().push(SpecialFile {
                    path: join(path, &e.name_string()),
                    name: n,
                    size,
                });
            }
        }
        let want_top = ctx.top.wants(size);
        let want_kind = ctx.top_kind[kind].wants(size);
        if want_top || want_kind {
            let entry = FileEntry {
                path: join(path, &e.name_string()),
                size,
                modified: e.mtime,
                kind: kind as u8,
            };
            if want_kind {
                ctx.top_kind[kind].offer(size, || entry.clone());
            }
            if want_top {
                ctx.top.offer(size, || entry);
            }
        }
    });

    if let Err(code) = res {
        // 2/3 = vanished while scanning; 18 = empty (no files) — not an error
        if !matches!(code, 2 | 3 | 18) {
            node.flags |= FLAG_DENIED;
            ctx.denied.fetch_add(1, Ordering::Relaxed);
        }
    }

    for k in 0..KINDS {
        if kc[k] > 0 {
            ctx.kind_bytes[k].fetch_add(kb[k], Ordering::Relaxed);
            ctx.kind_count[k].fetch_add(kc[k], Ordering::Relaxed);
        }
    }
    if stale_c > 0 {
        ctx.stale_bytes.fetch_add(stale_b, Ordering::Relaxed);
        ctx.stale_count.fetch_add(stale_c, Ordering::Relaxed);
    }
    if cloud_c > 0 {
        ctx.cloud_bytes.fetch_add(cloud_b, Ordering::Relaxed);
        ctx.cloud_count.fetch_add(cloud_c, Ordering::Relaxed);
    }
    ctx.files.fetch_add(node.own_files as u64, Ordering::Relaxed);
    ctx.bytes.fetch_add(node.own_size, Ordering::Relaxed);
    let nd = ctx.dirs.fetch_add(1, Ordering::Relaxed);
    if nd % 97 == 0 {
        if let Some(mut cur) = ctx.current.try_lock() {
            cur.clear();
            cur.push_str(path);
        }
    }
    ctx.throttle.tick();

    let mut children: Vec<DirNode> = if subdirs.is_empty() {
        Vec::new()
    } else {
        subdirs
            .into_par_iter()
            .filter_map(|n| {
                let child_path = join(path, &n);
                if ctx.is_excluded(&child_path) {
                    return None;
                }
                let dk = if in_dev {
                    None
                } else {
                    dev_kind(&n, has_cargo, has_csproj)
                };
                let mut child = scan_dir(
                    ctx,
                    &child_path,
                    n.into_boxed_str(),
                    depth + 1,
                    in_dev || dk.is_some(),
                );
                if let Some(kind) = dk {
                    child.flags |= FLAG_DEV;
                    if child.size > 0 {
                        ctx.dev_dirs.lock().push(DevDir {
                            path: child_path,
                            kind: kind.to_string(),
                            size: child.size,
                            newest: child.newest,
                        });
                    }
                }
                Some(child)
            })
            .collect()
    };

    node.size = node.own_size;
    node.files = node.own_files as u64;
    node.dirs = children.len() as u64;
    for c in &children {
        node.size += c.size;
        node.files += c.files;
        node.dirs += c.dirs;
        if c.newest > node.newest {
            node.newest = c.newest;
        }
    }
    children.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    children.shrink_to_fit();
    node.children = children;
    node
}

fn scan_root(ctx: &ScanCtx, root: &str) -> DirNode {
    let base = if root.len() <= 3 {
        root.trim_end_matches('\\').to_string()
    } else {
        root.trim_end_matches('\\').to_string()
    };
    let mut node = scan_dir(ctx, &base, root.into(), 0, false);
    node.name = root.into();
    node
}

pub fn run_scan(roots: &[String], ctx: &ScanCtx, pool: &rayon::ThreadPool) -> DirNode {
    pool.install(|| {
        if roots.len() == 1 {
            scan_root(ctx, &roots[0])
        } else {
            let children: Vec<DirNode> = roots.par_iter().map(|r| scan_root(ctx, r)).collect();
            let mut root = DirNode {
                name: "".into(),
                ..Default::default()
            };
            for c in &children {
                root.size += c.size;
                root.files += c.files;
                root.dirs += c.dirs + 1;
                root.newest = root.newest.max(c.newest);
            }
            root.children = children;
            root
        }
    })
}

pub fn finish(ctx: ScanCtx, tree: DirNode, roots: Vec<String>, started: i64, admin: bool) -> ScanResult {
    let cancelled = ctx.cancel.load(Ordering::Relaxed);
    let mut dev = ctx.dev_dirs.into_inner();
    dev.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    let mut special = ctx.special.into_inner();
    special.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    ScanResult {
        started,
        duration_ms: (util::now_ms() - started).max(0) as u64,
        cancelled,
        admin,
        virtual_root: roots.len() > 1,
        roots,
        files: ctx.files.load(Ordering::Relaxed),
        dirs: ctx.dirs.load(Ordering::Relaxed),
        bytes: ctx.bytes.load(Ordering::Relaxed),
        tree,
        top_files: ctx.top.into_sorted(),
        top_kind: ctx.top_kind.into_iter().map(|t| t.into_sorted()).collect(),
        kind_bytes: ctx.kind_bytes.iter().map(|a| a.load(Ordering::Relaxed)).collect(),
        kind_count: ctx.kind_count.iter().map(|a| a.load(Ordering::Relaxed)).collect(),
        stale_bytes: ctx.stale_bytes.load(Ordering::Relaxed),
        stale_count: ctx.stale_count.load(Ordering::Relaxed),
        cloud_bytes: ctx.cloud_bytes.load(Ordering::Relaxed),
        cloud_count: ctx.cloud_count.load(Ordering::Relaxed),
        denied: ctx.denied.load(Ordering::Relaxed),
        dev_dirs: dev,
        special,
    }
}

// ---------------------------------------------------------------- queries

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeOut {
    pub i: u32,
    pub name: String,
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub own_size: u64,
    pub own_files: u32,
    pub newest: i64,
    pub flags: u8,
    pub has_children: bool,
    pub children: Vec<NodeOut>,
    /// Size + count of children omitted because they were too small.
    pub rest_size: u64,
    pub rest_count: u32,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Consumer {
    pub path: String,
    pub idx: Vec<u32>,
    pub size: u64,
    pub files: u64,
    pub newest: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveFile {
    pub name: String,
    pub size: u64,
    pub modified: i64,
    pub kind: u8,
    pub cloud: bool,
}

impl ScanResult {
    pub fn node_at(&self, idx: &[u32]) -> Option<&DirNode> {
        let mut n = &self.tree;
        for &i in idx {
            n = n.children.get(i as usize)?;
        }
        Some(n)
    }

    pub fn path_of(&self, idx: &[u32]) -> Option<String> {
        let mut n = &self.tree;
        let mut path = String::new();
        for (depth, &i) in idx.iter().enumerate() {
            n = n.children.get(i as usize)?;
            if depth == 0 && self.virtual_root {
                path = n.name.to_string();
            } else {
                path = join(&path, &n.name);
            }
        }
        if idx.is_empty() {
            if self.virtual_root {
                return Some(String::new());
            }
            return Some(self.tree.name.to_string());
        }
        if !self.virtual_root {
            // first component is relative to the root
            let root = self.tree.name.to_string();
            let rel = path.trim_start_matches('\\');
            return Some(join(&root, rel));
        }
        Some(path)
    }

    /// Breadcrumb names for an index path.
    pub fn crumbs(&self, idx: &[u32]) -> Vec<String> {
        let mut out = vec![self.tree.name.to_string()];
        let mut n = &self.tree;
        for &i in idx {
            match n.children.get(i as usize) {
                Some(c) => {
                    out.push(c.name.to_string());
                    n = c;
                }
                None => break,
            }
        }
        out
    }

    pub fn export(node: &DirNode, i: u32, depth: u32, min_size: u64, max_children: usize) -> NodeOut {
        let mut out = NodeOut {
            i,
            name: node.name.to_string(),
            size: node.size,
            files: node.files,
            dirs: node.dirs,
            own_size: node.own_size,
            own_files: node.own_files,
            newest: node.newest,
            flags: node.flags,
            has_children: !node.children.is_empty(),
            children: Vec::new(),
            rest_size: 0,
            rest_count: 0,
        };
        if depth == 0 {
            return out;
        }
        for (ci, c) in node.children.iter().enumerate() {
            if c.size >= min_size && out.children.len() < max_children {
                out.children
                    .push(Self::export(c, ci as u32, depth - 1, min_size, max_children));
            } else {
                out.rest_size += c.size;
                out.rest_count += 1;
            }
        }
        out
    }

    /// The most specific folders that individually hold at least `min` bytes.
    pub fn top_consumers(&self, min: u64, max: usize) -> Vec<Consumer> {
        let mut found: Vec<(Vec<u32>, &DirNode)> = Vec::new();
        fn walk<'a>(
            n: &'a DirNode,
            idx: &mut Vec<u32>,
            min: u64,
            out: &mut Vec<(Vec<u32>, &'a DirNode)>,
            depth: usize,
        ) {
            let big: Vec<(usize, &DirNode)> = n
                .children
                .iter()
                .enumerate()
                .filter(|(_, c)| c.size >= min)
                .collect();
            if (big.is_empty() || depth >= 7) && !idx.is_empty() {
                out.push((idx.clone(), n));
                return;
            }
            for (i, c) in big {
                idx.push(i as u32);
                walk(c, idx, min, out, depth + 1);
                idx.pop();
            }
        }
        let mut idx = Vec::new();
        walk(&self.tree, &mut idx, min, &mut found, 0);
        found.sort_by(|a, b| b.1.size.cmp(&a.1.size));
        found
            .into_iter()
            .take(max)
            .map(|(idx, n)| Consumer {
                path: self.path_of(&idx).unwrap_or_default(),
                size: n.size,
                files: n.files,
                newest: n.newest,
                idx,
            })
            .collect()
    }

    /// Locate a directory node (and its index path) by absolute path.
    pub fn find_path(&self, path: &str) -> Option<Vec<u32>> {
        let lp = path.trim_end_matches('\\').to_lowercase();
        let (mut node, mut idx, rest) = if self.virtual_root {
            let (ri, r) = self.tree.children.iter().enumerate().find(|(_, c)| {
                let rn = c.name.trim_end_matches('\\').to_lowercase();
                lp == rn || lp.starts_with(&format!("{rn}\\"))
            })?;
            let rn = r.name.trim_end_matches('\\').len();
            (r, vec![ri as u32], lp[rn.min(lp.len())..].to_string())
        } else {
            let rn = self.tree.name.trim_end_matches('\\').to_lowercase();
            if !(lp == rn || lp.starts_with(&format!("{rn}\\"))) {
                return None;
            }
            (&self.tree, vec![], lp[rn.len()..].to_string())
        };
        for seg in rest.split('\\').filter(|s| !s.is_empty()) {
            let (ci, c) = node
                .children
                .iter()
                .enumerate()
                .find(|(_, c)| c.name.to_lowercase() == seg)?;
            idx.push(ci as u32);
            node = c;
        }
        Some(idx)
    }

    /// Keep the cached tree consistent after the user deleted something.
    pub fn apply_deletion(&mut self, path: &str, size: u64, is_dir: bool) {
        let lp = path.trim_end_matches('\\').to_lowercase();
        self.top_files
            .retain(|f| !(f.path.to_lowercase() == lp || f.path.to_lowercase().starts_with(&format!("{lp}\\"))));
        for list in self.top_kind.iter_mut() {
            list.retain(|f| {
                !(f.path.to_lowercase() == lp || f.path.to_lowercase().starts_with(&format!("{lp}\\")))
            });
        }
        self.dev_dirs.retain(|d| d.path.to_lowercase() != lp);

        let (dir_path, removed_child) = if is_dir {
            match lp.rfind('\\') {
                Some(p) => (lp[..p].to_string(), Some(lp[p + 1..].to_string())),
                None => return,
            }
        } else {
            match lp.rfind('\\') {
                Some(p) => (lp[..p].to_string(), None),
                None => return,
            }
        };
        let dir_path = if dir_path.len() == 2 { format!("{dir_path}\\") } else { dir_path };
        let Some(idx) = self.find_path(&dir_path) else { return };

        let (files_removed, dirs_removed, bytes) = {
            let parent = self.node_at(&idx).unwrap();
            match &removed_child {
                Some(name) => match parent.children.iter().find(|c| c.name.to_lowercase() == *name) {
                    Some(c) => (c.files, c.dirs + 1, c.size),
                    None => return,
                },
                None => (1, 0, size),
            }
        };
        // walk down subtracting
        let mut n = &mut self.tree;
        n.size = n.size.saturating_sub(bytes);
        n.files = n.files.saturating_sub(files_removed);
        n.dirs = n.dirs.saturating_sub(dirs_removed);
        for &i in &idx {
            n = &mut n.children[i as usize];
            n.size = n.size.saturating_sub(bytes);
            n.files = n.files.saturating_sub(files_removed);
            n.dirs = n.dirs.saturating_sub(dirs_removed);
        }
        match removed_child {
            Some(name) => n.children.retain(|c| c.name.to_lowercase() != name),
            None => {
                n.own_size = n.own_size.saturating_sub(bytes);
                n.own_files = n.own_files.saturating_sub(1);
            }
        }
    }

    // ---- persistence (so overnight scans are ready in the morning)

    pub fn save(&self) -> Result<(), String> {
        let path = util::cache_dir().join("scan.bin");
        let tmp = path.with_extension("bin.tmp");
        let f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        let mut w = BufWriter::with_capacity(1 << 20, f);
        bincode::serialize_into(&mut w, &(CACHE_MAGIC, CACHE_VERSION)).map_err(|e| e.to_string())?;
        bincode::serialize_into(&mut w, self).map_err(|e| e.to_string())?;
        drop(w);
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
    }

    pub fn load() -> Option<ScanResult> {
        let path = util::cache_dir().join("scan.bin");
        let f = std::fs::File::open(path).ok()?;
        let mut r = BufReader::with_capacity(1 << 20, f);
        let (magic, ver): (u32, u32) = bincode::deserialize_from(&mut r).ok()?;
        if magic != CACHE_MAGIC || ver != CACHE_VERSION {
            return None;
        }
        bincode::deserialize_from(&mut r).ok()
    }
}

const CACHE_MAGIC: u32 = 0x4E49_4D42; // "NIMB"
const CACHE_VERSION: u32 = 1;

/// List the files of one directory live from disk, biggest first.
pub fn list_files(dir: &str, limit: usize) -> (Vec<LiveFile>, u64, u32) {
    let mut v: Vec<LiveFile> = Vec::new();
    let _ = enumerate_dir(dir, |e| {
        if !e.is_dir() {
            v.push(LiveFile {
                name: e.name_string(),
                size: e.size,
                modified: e.mtime,
                kind: classify_wide(e.name, e.size) as u8,
                cloud: e.is_cloud(),
            });
        }
    });
    v.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    let mut rest_size = 0;
    let mut rest_count = 0;
    if v.len() > limit {
        for f in &v[limit..] {
            rest_size += f.size;
            rest_count += 1;
        }
        v.truncate(limit);
    }
    (v, rest_size, rest_count)
}
