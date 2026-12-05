//! System integration: drives, elevation, Recycle Bin deletes, Explorer,
//! autostart and maintenance actions.

use std::os::windows::process::CommandExt;
use std::process::Command;

use serde::Serialize;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
use windows_sys::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows_sys::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDriveStringsW, GetVolumeInformationW,
};
use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows_sys::Win32::UI::Shell::{
    SHFileOperationW, ShellExecuteW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT,
    FO_DELETE, SHFILEOPSTRUCTW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use crate::util::{self, from_wide, wide};
use crate::{log_error, log_info, log_warn};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DriveInfo {
    pub root: String,
    pub label: String,
    pub fs: String,
    pub kind: String,
    pub total: u64,
    pub free: u64,
    pub system: bool,
}

pub fn system_drive() -> String {
    std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()) + "\\"
}

pub fn drives() -> Vec<DriveInfo> {
    let mut buf = [0u16; 512];
    let n = unsafe { GetLogicalDriveStringsW(buf.len() as u32, buf.as_mut_ptr()) } as usize;
    let sys = system_drive().to_uppercase();
    let mut out = Vec::new();
    for root in buf[..n.min(buf.len())].split(|&c| c == 0).filter(|s| !s.is_empty()) {
        let root_s = String::from_utf16_lossy(root);
        let w = wide(&root_s);
        let dtype = unsafe { GetDriveTypeW(w.as_ptr()) };
        let kind = match dtype {
            2 => "removable",
            3 => "fixed",
            4 => "network",
            5 => "cdrom",
            6 => "ramdisk",
            _ => continue,
        };
        if kind == "cdrom" {
            continue;
        }
        let (mut free, mut total, mut _tf) = (0u64, 0u64, 0u64);
        let ok = unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut free, &mut total, &mut _tf) } != 0;
        if !ok || total == 0 {
            continue;
        }
        let mut label = [0u16; 261];
        let mut fsname = [0u16; 261];
        unsafe {
            GetVolumeInformationW(
                w.as_ptr(),
                label.as_mut_ptr(),
                label.len() as u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                fsname.as_mut_ptr(),
                fsname.len() as u32,
            );
        }
        out.push(DriveInfo {
            system: root_s.to_uppercase() == sys,
            root: root_s,
            label: from_wide(&label),
            fs: from_wide(&fsname),
            kind: kind.into(),
            total,
            free,
        });
    }
    out
}

pub fn is_admin() -> bool {
    unsafe {
        let mut token: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return false;
        }
        let mut elev: TOKEN_ELEVATION = std::mem::zeroed();
        let mut len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            &mut elev as *mut _ as *mut _,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut len,
        ) != 0;
        CloseHandle(token);
        ok && elev.TokenIsElevated != 0
    }
}

/// Relaunch the app elevated (UAC prompt). Returns true if the new process started.
pub fn relaunch_as_admin() -> bool {
    let exe = wide(&util::exe_path());
    let verb = wide("runas");
    let args = wide("--elevated");
    let r = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            exe.as_ptr(),
            args.as_ptr(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    r as isize > 32
}

pub fn process_memory_mb() -> f64 {
    unsafe {
        let mut pmc: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        pmc.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        if K32GetProcessMemoryInfo(GetCurrentProcess(), &mut pmc, pmc.cb) != 0 {
            pmc.WorkingSetSize as f64 / (1024.0 * 1024.0)
        } else {
            0.0
        }
    }
}

// ---------------------------------------------------------------- protection

/// Paths Lumina refuses to delete no matter what the UI asks for.
pub fn is_protected(path: &str) -> bool {
    let p = path.trim_end_matches('\\').to_lowercase();
    if p.len() <= 3 {
        return true; // drive roots
    }
    let env = |k: &str| {
        std::env::var(k)
            .map(|v| v.trim_end_matches('\\').to_lowercase())
            .unwrap_or_default()
    };
    let windir = env("SystemRoot");
    let protected = [
        windir.clone(),
        format!("{windir}\\system32"),
        format!("{windir}\\syswow64"),
        format!("{windir}\\winsxs"),
        env("ProgramFiles"),
        env("ProgramFiles(x86)"),
        env("ProgramData"),
        env("USERPROFILE"),
        env("APPDATA"),
        env("LOCALAPPDATA"),
        format!("{}\\users", env("SystemDrive")),
        format!("{}\\documents", env("USERPROFILE")),
        format!("{}\\desktop", env("USERPROFILE")),
        format!("{}\\downloads", env("USERPROFILE")),
        format!("{}\\pictures", env("USERPROFILE")),
        format!("{}\\videos", env("USERPROFILE")),
        format!("{}\\music", env("USERPROFILE")),
        format!("{}\\onedrive", env("USERPROFILE")),
    ];
    if protected.iter().any(|x| !x.is_empty() && *x == p) {
        return true;
    }
    // Files and folders at a drive root that belong to Windows / boot.
    if p.len() > 3 && p.as_bytes()[1] == b':' && p.as_bytes()[2] == b'\\' {
        let rest = &p[3..];
        let top = rest.split('\\').next().unwrap_or("");
        const ROOT_SYSTEM: [&str; 11] = [
            "pagefile.sys", "hiberfil.sys", "swapfile.sys", "dumpstack.log", "dumpstack.log.tmp",
            "bootmgr", "bootnxt", "system volume information", "recovery", "boot", "efi",
        ];
        if ROOT_SYSTEM.contains(&top) {
            return true;
        }
    }
    // Everything inside the Windows folder, except what Windows itself treats as disposable.
    if !windir.is_empty() && p.starts_with(&format!("{windir}\\")) {
        let disposable = [
            format!("{windir}\\temp\\"),
            format!("{windir}\\softwaredistribution\\download\\"),
            format!("{windir}\\minidump\\"),
            format!("{windir}\\livekernelreports\\"),
            format!("{windir}\\logs\\"),
        ];
        let ok = p == format!("{windir}\\memory.dmp") || disposable.iter().any(|d| p.starts_with(d.as_str()));
        return !ok;
    }
    false
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeleteOutcome {
    pub path: String,
    pub ok: bool,
    pub size: u64,
    pub error: Option<String>,
}

fn size_of_path(path: &str) -> (u64, bool) {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => {
            let mut total = 0u64;
            let mut stack = vec![path.to_string()];
            while let Some(d) = stack.pop() {
                let _ = util::enumerate_dir(&d, |e| {
                    if e.is_dir() {
                        if !e.is_reparse() {
                            stack.push(util::join(&d, &e.name_string()));
                        }
                    } else {
                        total += e.size;
                    }
                });
            }
            (total, true)
        }
        Ok(m) => (m.len(), false),
        Err(_) => (0, false),
    }
}

fn recycle(path: &str) -> Result<(), String> {
    let mut from: Vec<u16> = path.encode_utf16().collect();
    from.push(0);
    from.push(0); // double-null terminated list
    let mut op: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    op.wFunc = FO_DELETE;
    op.pFrom = from.as_ptr();
    op.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT) as u16;
    let r = unsafe { SHFileOperationW(&mut op) };
    if r == 0 && op.fAnyOperationsAborted == 0 {
        Ok(())
    } else {
        Err(format!("SHFileOperation error 0x{r:X}"))
    }
}

/// Delete user-selected items. Returns per-item outcomes and whether each was a dir.
pub fn delete_items(paths: &[String], to_recycle: bool, dry_run: bool) -> Vec<(DeleteOutcome, bool)> {
    let mut out = Vec::new();
    for p in paths {
        if is_protected(p) {
            log_warn!("delete", "refused protected path {p}");
            out.push((
                DeleteOutcome {
                    path: p.clone(),
                    ok: false,
                    size: 0,
                    error: Some("protected".into()),
                },
                false,
            ));
            continue;
        }
        let (size, is_dir) = size_of_path(p);
        let res = if dry_run {
            Ok(())
        } else if to_recycle {
            recycle(p)
        } else if is_dir {
            std::fs::remove_dir_all(p).map_err(|e| e.to_string())
        } else {
            std::fs::remove_file(p).map_err(|e| e.to_string())
        };
        match &res {
            Ok(_) => log_info!(
                "delete",
                "{} {} ({})",
                if dry_run { "[dry-run] would delete" } else if to_recycle { "recycled" } else { "deleted" },
                p,
                util::fmt_bytes(size)
            ),
            Err(e) => log_error!("delete", "failed {p}: {e}"),
        }
        out.push((
            DeleteOutcome {
                path: p.clone(),
                ok: res.is_ok(),
                size,
                error: res.err(),
            },
            is_dir,
        ));
    }
    out
}

// ---------------------------------------------------------------- shell

pub fn reveal(path: &str) {
    let _ = Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{}\"", path.trim_end_matches('\\')))
        .spawn();
}

pub fn open(path: &str) {
    let _ = Command::new("explorer.exe").raw_arg(format!("\"{path}\"")).spawn();
}

pub fn open_uri(uri: &str) {
    let _ = Command::new("cmd")
        .args(["/C", "start", "", uri])
        .creation_flags(util::CREATE_NO_WINDOW)
        .spawn();
}

// ---------------------------------------------------------------- autostart

const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";

pub fn set_autostart(enabled: bool) -> Result<(), String> {
    let hk = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
    let (key, _) = hk.create_subkey(RUN_KEY).map_err(|e| e.to_string())?;
    let _ = key.delete_value(concat!("Nim", "bus")); // entry left by the pre-rename build
    if enabled {
        key.set_value("Lumina", &format!("\"{}\" --tray", util::exe_path()))
            .map_err(|e| e.to_string())
    } else {
        match key.delete_value("Lumina") {
            Ok(_) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

// ---------------------------------------------------------------- maintenance actions

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub kind: String,
    pub ok: bool,
    pub output: String,
}

/// Runs synchronously; callers put long ones on a worker thread.
pub fn run_action(kind: &str) -> ActionResult {
    let (ok, output) = match kind {
        "hibernate_off" => util::run_hidden("powercfg.exe", &["/hibernate", "off"]),
        "hibernate_on" => util::run_hidden("powercfg.exe", &["/hibernate", "on"]),
        "dism_cleanup" => util::run_hidden(
            "Dism.exe",
            &["/Online", "/Cleanup-Image", "/StartComponentCleanup", "/NoRestart"],
        ),
        "dism_analyze" => util::run_hidden(
            "Dism.exe",
            &["/Online", "/Cleanup-Image", "/AnalyzeComponentStore"],
        ),
        "flush_dns" => util::run_hidden("ipconfig.exe", &["/flushdns"]),
        "restore_point" => util::run_hidden(
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Checkpoint-Computer -Description 'Lumina cleanup' -RestorePointType MODIFY_SETTINGS",
            ],
        ),
        "storage_settings" => {
            open_uri("ms-settings:storagesense");
            (true, String::new())
        }
        "pagefile_settings" => {
            // "Performance Options" dialog; Virtual memory lives on its Advanced tab.
            open_uri("SystemPropertiesPerformance.exe");
            (true, String::new())
        }
        "disk_cleanup" => {
            let _ = Command::new("cleanmgr.exe").spawn();
            (true, String::new())
        }
        "empty_recycle_bin" => (crate::junk::empty_recycle_bin(), String::new()),
        _ => (false, format!("unknown action {kind}")),
    };
    if ok {
        log_info!("system", "action {kind} completed");
    } else {
        log_error!("system", "action {kind} failed: {output}");
    }
    ActionResult {
        kind: kind.into(),
        ok,
        output,
    }
}
