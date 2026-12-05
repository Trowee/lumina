//! Self-update from GitHub releases (signed `latest.json` + NSIS installer).
//!
//! `check_update` asks the endpoint in tauri.conf.json whether a newer version
//! exists; `install_update` downloads it (streaming progress to the UI),
//! verifies the minisign signature, runs the installer in passive mode and
//! restarts the app.

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

use crate::{log_info, log_warn};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current: String,
    pub version: String,
    pub notes: String,
    pub date: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    downloaded: u64,
    total: u64,
    stage: &'static str,
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<UpdateInfo, String> {
    let current = app.package_info().version.to_string();
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(Some(u)) => {
            log_info!("update", "Update available: {} -> {}", current, u.version);
            Ok(UpdateInfo {
                available: true,
                current,
                version: u.version.clone(),
                notes: u.body.clone().unwrap_or_default(),
                date: u.date.map(|d| d.date().to_string()).unwrap_or_default(),
            })
        }
        Ok(None) => Ok(UpdateInfo {
            available: false,
            version: current.clone(),
            current,
            notes: String::new(),
            date: String::new(),
        }),
        Err(e) => {
            log_warn!("update", "Update check failed: {e}");
            Err(e.to_string())
        }
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "no_update".to_string())?;
    log_info!("update", "Downloading Lumina {}", update.version);

    let mut downloaded: u64 = 0;
    let h = app.clone();
    let h2 = app.clone();
    update
        .download_and_install(
            move |chunk, total| {
                downloaded += chunk as u64;
                let _ = h.emit(
                    "update-progress",
                    Progress { downloaded, total: total.unwrap_or(0), stage: "download" },
                );
            },
            move || {
                let _ = h2.emit("update-progress", Progress { downloaded: 0, total: 0, stage: "install" });
            },
        )
        .await
        .map_err(|e| {
            log_warn!("update", "Update failed: {e}");
            e.to_string()
        })?;

    // On Windows the installer has already taken over and relaunches the app;
    // elsewhere (or if it returns) restart ourselves.
    log_info!("update", "Update installed, restarting");
    app.restart();
}
