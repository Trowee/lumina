//! System tray: Lumina keeps working quietly in the background.

use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};

use crate::state::{self, AppState};
use crate::{junk, system, util};

fn labels(lang: &str) -> [&'static str; 5] {
    if lang == "en" {
        ["Open Lumina", "Quick clean now", "Analyze system drive", "Run scheduled maintenance", "Quit"]
    } else {
        ["Otvori Lumina", "Brzo čišćenje sada", "Analiziraj sistemski disk", "Pokreni zakazano održavanje", "Izađi"]
    }
}

fn make_menu<R: Runtime>(app: &AppHandle<R>, lang: &str) -> tauri::Result<Menu<R>> {
    let l = labels(lang);
    let open = MenuItem::with_id(app, "open", l[0], true, None::<&str>)?;
    let clean = MenuItem::with_id(app, "clean", l[1], true, None::<&str>)?;
    let scan = MenuItem::with_id(app, "scan", l[2], true, None::<&str>)?;
    let sched = MenuItem::with_id(app, "scheduled", l[3], true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", l[4], true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    Menu::with_items(app, &[&open, &sep1, &clean, &scan, &sched, &sep2, &quit])
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

pub fn update_language(app: &AppHandle, lang: &str) {
    if let Some(t) = app.tray_by_id("main") {
        if let Ok(m) = make_menu(app, lang) {
            let _ = t.set_menu(Some(m));
        }
    }
}

fn set_tooltip(app: &AppHandle, text: &str) {
    if let Some(t) = app.tray_by_id("main") {
        let _ = t.set_tooltip(Some(text));
    }
}

pub fn build(app: &AppHandle, lang: &str) -> tauri::Result<()> {
    let menu = make_menu(app, lang)?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("Lumina")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "clean" => {
                let st = app.state::<Arc<AppState>>().inner().clone();
                let app = app.clone();
                std::thread::spawn(move || {
                    if let Some(cancel) = st.junk_task.try_start() {
                        set_tooltip(&app, "Lumina — …");
                        let preset = st.settings.read().cleaning.default_preset.clone();
                        let ids = junk::preset_categories(&preset);
                        let r = state::job_clean(&st, Some(&app), ids, Some(preset), "tray", cancel, true);
                        st.junk_task.finish();
                        set_tooltip(&app, &format!("Lumina — {} ✓", util::fmt_bytes(r.freed)));
                    }
                });
            }
            "scan" => {
                let st = app.state::<Arc<AppState>>().inner().clone();
                let app = app.clone();
                std::thread::spawn(move || {
                    if let Some(cancel) = st.scan_task.try_start() {
                        state::job_scan(&st, Some(&app), vec![system::system_drive()], "tray", cancel, true);
                        st.scan_task.finish();
                    }
                });
            }
            "scheduled" => {
                let st = app.state::<Arc<AppState>>().inner().clone();
                let app = app.clone();
                std::thread::spawn(move || state::job_scheduled(&st, Some(&app), "tray"));
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}
