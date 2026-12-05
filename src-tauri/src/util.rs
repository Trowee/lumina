//! Small helpers shared across the backend: wide strings, env expansion,
//! wildcard matching, app directories and Win32 enumeration.

use std::ffi::c_void;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

use windows_sys::Win32::Foundation::{GetLastError, FILETIME, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{
    FindClose, FindExInfoBasic, FindExSearchNameMatch, FindFirstFileExW, FindNextFileW,
    FIND_FIRST_EX_LARGE_FETCH, WIN32_FIND_DATAW,
};

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const ATTR_READONLY: u32 = 0x1;
pub const ATTR_DIRECTORY: u32 = 0x10;
pub const ATTR_REPARSE: u32 = 0x400;
pub const ATTR_OFFLINE: u32 = 0x1000;
pub const ATTR_RECALL_ON_OPEN: u32 = 0x40000;
pub const ATTR_RECALL_ON_DATA_ACCESS: u32 = 0x400000;
pub const ATTR_CLOUD: u32 = ATTR_OFFLINE | ATTR_RECALL_ON_OPEN | ATTR_RECALL_ON_DATA_ACCESS;

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn from_wide(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

/// FILETIME (100ns since 1601) -> unix seconds.
pub fn filetime_to_unix(ft: &FILETIME) -> i64 {
    let v = ((ft.dwHighDateTime as u64) << 32) | ft.dwLowDateTime as u64;
    if v == 0 {
        return 0;
    }
    (v / 10_000_000) as i64 - 11_644_473_600
}

pub fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Join a directory path and a child name with exactly one backslash.
pub fn join(base: &str, name: &str) -> String {
    let mut s = String::with_capacity(base.len() + name.len() + 1);
    s.push_str(base);
    if !base.ends_with('\\') {
        s.push('\\');
    }
    s.push_str(name);
    s
}

/// Long-path aware pattern for FindFirstFileExW: `\\?\C:\dir\*`.
fn search_pattern(dir: &str) -> Vec<u16> {
    let mut p = String::with_capacity(dir.len() + 12);
    if dir.starts_with("\\\\?\\") {
        p.push_str(dir);
    } else if let Some(rest) = dir.strip_prefix("\\\\") {
        p.push_str("\\\\?\\UNC\\");
        p.push_str(rest);
    } else {
        p.push_str("\\\\?\\");
        p.push_str(dir);
    }
    if !p.ends_with('\\') {
        p.push('\\');
    }
    p.push('*');
    wide(&p)
}

/// Raw entry produced by [`enumerate_dir`].
pub struct RawEntry<'a> {
    pub name: &'a [u16],
    pub attrs: u32,
    pub size: u64,
    pub mtime: i64,
}

impl RawEntry<'_> {
    #[inline]
    pub fn is_dir(&self) -> bool {
        self.attrs & ATTR_DIRECTORY != 0
    }
    #[inline]
    pub fn is_reparse(&self) -> bool {
        self.attrs & ATTR_REPARSE != 0
    }
    #[inline]
    pub fn is_cloud(&self) -> bool {
        self.attrs & ATTR_CLOUD != 0
    }
    pub fn name_string(&self) -> String {
        String::from_utf16_lossy(self.name)
    }
}

/// Enumerate one directory with the fastest Win32 path available
/// (basic info level + large fetch buffers). `.`/`..` are skipped.
/// Returns the Win32 error code on failure (e.g. 5 = access denied).
pub fn enumerate_dir(dir: &str, mut f: impl FnMut(&RawEntry)) -> Result<(), u32> {
    let pattern = search_pattern(dir);
    unsafe {
        let mut data: WIN32_FIND_DATAW = std::mem::zeroed();
        let h = FindFirstFileExW(
            pattern.as_ptr(),
            FindExInfoBasic,
            &mut data as *mut _ as *mut c_void,
            FindExSearchNameMatch,
            std::ptr::null(),
            FIND_FIRST_EX_LARGE_FETCH,
        );
        if h == INVALID_HANDLE_VALUE {
            return Err(GetLastError());
        }
        loop {
            let len = data.cFileName.iter().position(|&c| c == 0).unwrap_or(260);
            let name = &data.cFileName[..len];
            let dot = (len == 1 && name[0] == b'.' as u16)
                || (len == 2 && name[0] == b'.' as u16 && name[1] == b'.' as u16);
            if !dot {
                let entry = RawEntry {
                    name,
                    attrs: data.dwFileAttributes,
                    size: ((data.nFileSizeHigh as u64) << 32) | data.nFileSizeLow as u64,
                    mtime: filetime_to_unix(&data.ftLastWriteTime),
                };
                f(&entry);
            }
            if FindNextFileW(h, &mut data) == 0 {
                break;
            }
        }
        FindClose(h);
    }
    Ok(())
}

/// Expand `%VAR%` tokens using the process environment.
/// Unknown variables make the whole path invalid (returns None).
pub fn expand_env(input: &str) -> Option<String> {
    let mut out = String::with_capacity(input.len() + 32);
    let mut rest = input;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let end = after.find('%')?;
        let var = &after[..end];
        let val = match var.to_ascii_uppercase().as_str() {
            "LOCALAPPDATALOW" => {
                let base = std::env::var("USERPROFILE").ok()?;
                format!("{base}\\AppData\\LocalLow")
            }
            _ => std::env::var(var).ok()?,
        };
        out.push_str(val.trim_end_matches('\\'));
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    Some(out)
}

/// Case-insensitive wildcard match supporting `*` and `?`.
pub fn wild_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().flat_map(|c| c.to_lowercase()).collect();
    let t: Vec<char> = text.chars().flat_map(|c| c.to_lowercase()).collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut mark) = (usize::MAX, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = pi;
            mark = ti;
            pi += 1;
        } else if star != usize::MAX {
            pi = star + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// Expand a path whose segments may contain wildcards
/// (e.g. `C:\Users\me\AppData\Local\Google\Chrome\User Data\*\Cache`).
/// Only existing paths are returned.
pub fn expand_glob_path(path: &str) -> Vec<String> {
    let parts: Vec<&str> = path.split('\\').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return vec![];
    }
    let mut current: Vec<String> = vec![format!("{}\\", parts[0])];
    for seg in &parts[1..] {
        let mut next = Vec::new();
        let has_wild = seg.contains('*') || seg.contains('?');
        for base in &current {
            if has_wild {
                let _ = enumerate_dir(base, |e| {
                    if e.is_dir() && !e.is_reparse() {
                        let n = e.name_string();
                        if wild_match(seg, &n) {
                            next.push(join(base, &n));
                        }
                    }
                });
            } else {
                let p = join(base, seg);
                if std::fs::symlink_metadata(&p).is_ok() {
                    next.push(p);
                }
            }
        }
        current = next;
        if current.is_empty() {
            break;
        }
    }
    current
}

/// %LOCALAPPDATA%\Lumina — logs, history, caches, settings.
pub fn data_dir() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let dir = base.join("Lumina");
    if !dir.exists() {
        // The app used to be called "Nimbus": carry settings, history and cache over once.
        let old = base.join(concat!("Nim", "bus"));
        if old.is_dir() {
            let _ = std::fs::rename(&old, &dir);
        }
    }
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn logs_dir() -> PathBuf {
    let d = data_dir().join("logs");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn cache_dir() -> PathBuf {
    let d = data_dir().join("cache");
    let _ = std::fs::create_dir_all(&d);
    d
}

/// Run a console tool without flashing a console window. Returns (success, combined output).
pub fn run_hidden(program: &str, args: &[&str]) -> (bool, String) {
    match Command::new(program)
        .args(args)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(out) => {
            let mut text = decode_console(&out.stdout);
            let err = decode_console(&out.stderr);
            if !err.trim().is_empty() {
                text.push('\n');
                text.push_str(&err);
            }
            (out.status.success(), text.trim().to_string())
        }
        Err(e) => (false, e.to_string()),
    }
}

/// Console tools print in the OEM code page; fall back to lossy UTF-8.
fn decode_console(bytes: &[u8]) -> String {
    match String::from_utf8(bytes.to_vec()) {
        Ok(s) => s,
        Err(_) => bytes
            .iter()
            .map(|&b| if b < 128 { b as char } else { '?' })
            .collect(),
    }
}

pub fn exe_path() -> String {
    std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

pub fn fmt_bytes(b: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut v = b as f64;
    let mut i = 0;
    while v >= 1024.0 && i < UNITS.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{b} B")
    } else {
        format!("{v:.1} {}", UNITS[i])
    }
}

