#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod dupes;
mod history;
mod insights;
mod junk;
mod logger;
mod scanner;
mod scheduler;
mod settings;
mod state;
mod system;
mod throttle;
mod tray;
mod updater;
mod util;

use std::sync::Arc;
use std::time::Duration;

use tauri::{Emitter, Manager, WindowEvent};

use crate::state::AppState;

/// `lumina.exe --scheduled`: run the scheduled maintenance without any UI and exit.
fn run_headless() {
    let settings = settings::load();
    logger::init(&settings.log_level, settings.log_retention_days);
    throttle::configure_process_background(true);
    let admin = system::is_admin();
    log_info!("scheduler", "Headless scheduled run (admin: {admin})");
    let st = Arc::new(AppState::new(settings, admin, true));
    state::job_scheduled(&st, None, "scheduled");
    let mut s = settings::load();
    s.schedule.last_run_day = scheduler::today();
    let _ = settings::save(&s);
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--scheduled") {
        run_headless();
        return;
    }
    let start_hidden = args.iter().any(|a| a == "--tray");
    let elevated = args.iter().any(|a| a == "--elevated");

    let settings = settings::load();
    logger::init(&settings.log_level, settings.log_retention_days);
    let admin = system::is_admin();
    log_info!(
        "app",
        "Lumina {} starting (admin: {admin}, cores: {}, tray: {start_hidden})",
        env!("CARGO_PKG_VERSION"),
        throttle::logical_cores()
    );
    let st = Arc::new(AppState::new(settings, admin, start_hidden));

    let mut builder = tauri::Builder::default();
    if !elevated {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tray::show_main(app);
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(st.clone())
        .setup(move |app| {
            let handle = app.handle().clone();
            logger::attach_app(handle.clone());
            let s = st.settings.read().clone();
            if let Err(e) = tray::build(&handle, &s.language) {
                log_warn!("app", "tray icon unavailable: {e}");
            }
            commands::apply_window_look(&handle, &s);

            // safety net: show the window even if the UI never reports ready
            if !start_hidden {
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(4));
                    if let Some(w) = h.get_webview_window("main") {
                        if !w.is_visible().unwrap_or(true) {
                            tray::show_main(&h);
                        }
                    }
                });
            }

            // load the last (possibly overnight) analysis in the background
            {
                let st = st.clone();
                let h = handle.clone();
                std::thread::spawn(move || {
                    if let Some(r) = scanner::ScanResult::load() {
                        let summary = state::summarize(&r);
                        let mut g = st.scan.write();
                        if g.is_none() {
                            *g = Some(r);
                            drop(g);
                            log_info!("scan", "Loaded cached analysis ({} files)", summary.files);
                            let _ = h.emit("scan-loaded", summary);
                        }
                    }
                });
            }

            // in-app scheduler (used when Windows Task Scheduler is not)
            {
                let st = st.clone();
                let h = handle.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(Duration::from_secs(30));
                    let due = {
                        let s = st.settings.read();
                        !s.schedule.use_task_scheduler && scheduler::due_now(&s.schedule)
                    };
                    if due {
                        {
                            let mut s = st.settings.write();
                            s.schedule.last_run_day = scheduler::today();
                            let _ = settings::save(&s);
                        }
                        state::job_scheduled(&st, Some(&h), "scheduled");
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let st = window.state::<Arc<AppState>>();
                if st.settings.read().minimize_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_bootstrap,
            commands::app_ready,
            commands::save_settings,
            commands::reset_settings,
            commands::set_cpu_limit,
            commands::get_drives,
            commands::start_scan,
            commands::cancel_task,
            commands::get_scan_summary,
            commands::get_tree,
            commands::find_in_tree,
            commands::list_dir_files,
            commands::get_large_files,
            commands::get_insights,
            commands::junk_scan,
            commands::junk_clean,
            commands::get_junk_results,
            commands::dupes_start,
            commands::get_dupes,
            commands::default_dupe_roots,
            commands::delete_items,
            commands::reveal_path,
            commands::open_path,
            commands::recycle_info,
            commands::system_action,
            commands::get_logs,
            commands::list_log_files,
            commands::open_logs_folder,
            commands::clear_session_logs,
            commands::export_logs,
            commands::get_history,
            commands::clear_history,
            commands::mark_seen,
            commands::apply_schedule,
            commands::run_scheduled_now,
            commands::restart_as_admin,
            commands::live_stats,
            commands::window_action,
            updater::check_update,
            updater::install_update,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lumina");
}
