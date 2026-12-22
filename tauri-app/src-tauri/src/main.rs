#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod world;

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    thread,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    image::Image,
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Wry,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
struct Settings {
    scale: u32, // device pixels per sprite cell
    sound: bool,
    ball: bool,
    laser: bool,
    stats: Value, // owned by the renderer (hunger / happiness / energy ...)
}

impl Default for Settings {
    fn default() -> Self {
        Settings { scale: 3, sound: true, ball: false, laser: false, stats: Value::Null }
    }
}

struct AppState {
    settings: Mutex<Settings>,
    file: PathBuf,
    cat_file: PathBuf, // sprites made from the user's own photos; absent = built-in cat
    user_hidden: AtomicBool,
    fullscreen_hidden: AtomicBool,
    shown: AtomicBool,
    size_items: Vec<(u32, CheckMenuItem<Wry>)>,
    toggle_items: Vec<(&'static str, CheckMenuItem<Wry>)>,
    hide_item: CheckMenuItem<Wry>,
    auto_item: CheckMenuItem<Wry>,
    info_items: Vec<MenuItem<Wry>>, // hunger, happiness, energy
}

fn save(st: &AppState) {
    let s = st.settings.lock().unwrap().clone();
    if let Ok(text) = serde_json::to_string(&s) {
        let _ = fs::write(&st.file, text);
    }
}

fn monitor_rects(app: &AppHandle) -> Vec<(i32, i32, i32, i32)> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| (m.position().x, m.position().y, m.size().width as i32, m.size().height as i32))
        .collect()
}

fn build_world(app: &AppHandle) -> Value {
    let primary = app.primary_monitor().ok().flatten().map(|m| (m.position().x, m.position().y));
    let mons: Vec<Value> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let wa = m.work_area();
            let is_primary = primary == Some((m.position().x, m.position().y));
            json!({
                "x": m.position().x, "y": m.position().y,
                "w": m.size().width, "h": m.size().height,
                "wx": wa.position.x, "wy": wa.position.y, "ww": wa.size.width, "wh": wa.size.height,
                "sf": m.scale_factor(), "primary": is_primary,
            })
        })
        .collect();
    let rects = monitor_rects(app);
    let pid = std::process::id();
    json!({
        "mons": mons,
        "taskbar": world::taskbar(&rects),
        "wins": world::windows(pid),
        "fullscreen": world::foreground_fullscreen(pid, &rects),
    })
}

// ------------------------------------------------------------------ commands
#[tauri::command]
fn get_state(state: State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn get_world(app: AppHandle) -> Value {
    build_world(&app)
}

#[tauri::command]
fn set_ignore(window: WebviewWindow, value: bool) {
    let _ = window.set_ignore_cursor_events(value);
}

#[tauri::command]
fn move_window(window: WebviewWindow, state: State<AppState>, x: i32, y: i32, w: u32, h: u32) {
    if let Ok(sz) = window.inner_size() {
        if sz.width != w || sz.height != h {
            let _ = window.set_size(PhysicalSize::new(w, h));
        }
    }
    let _ = window.set_position(PhysicalPosition::new(x, y));
    if !state.shown.swap(true, Ordering::SeqCst)
        && !state.user_hidden.load(Ordering::SeqCst)
        && !state.fullscreen_hidden.load(Ordering::SeqCst)
    {
        let _ = window.show();
    }
}

#[tauri::command]
fn save_stats(state: State<AppState>, stats: Value) {
    state.settings.lock().unwrap().stats = stats;
    save(&state);
}

#[tauri::command]
fn update_info(state: State<AppState>, hunger: i32, happy: i32, energy: i32) {
    let texts = [
        format!("Lapar: {hunger}%"),
        format!("Senang: {happy}%"),
        format!("Energi: {energy}%"),
    ];
    for (item, text) in state.info_items.iter().zip(texts.iter()) {
        let _ = item.set_text(text);
    }
}

// ------------------------------------------------------------------ custom cat
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

fn reload_cat(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval("location.reload()");
    }
}

#[tauri::command]
fn get_custom_cat(state: State<AppState>) -> Option<Value> {
    fs::read_to_string(&state.cat_file).ok().and_then(|s| serde_json::from_str(&s).ok())
}

#[tauri::command]
fn save_custom_cat(app: AppHandle, state: State<AppState>, cat: Value) -> Result<(), String> {
    if !cat["sprites"]["sit"].is_object() {
        return Err("Data kucing tidak lengkap".into());
    }
    let tmp = state.cat_file.with_extension("tmp");
    fs::write(&tmp, cat.to_string()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &state.cat_file).map_err(|e| e.to_string())?;
    reload_cat(&app);
    Ok(())
}

#[tauri::command]
fn reset_custom_cat(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    if state.cat_file.exists() {
        fs::remove_file(&state.cat_file).map_err(|e| e.to_string())?;
    }
    reload_cat(&app);
    Ok(())
}

fn open_studio(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("studio") {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    // building a window inside a menu event deadlocks on Windows, so do it from another thread
    let app = app.clone();
    thread::spawn(move || {
        let _ = WebviewWindowBuilder::new(&app, "studio", WebviewUrl::App("renderer/studio.html".into()))
            .title("Ganti kucing")
            .inner_size(820.0, 700.0)
            .additional_browser_args(BROWSER_ARGS) // must match the cat window: they share one WebView2 profile
            .build();
    });
}

// ------------------------------------------------------------------ tray menu
fn handle_menu(app: &AppHandle, id: &str) {
    let st = app.state::<AppState>();
    let win = app.get_webview_window("main");
    let emit = |v: Value| {
        if let Some(w) = &win {
            let _ = w.emit("command", v);
        }
    };
    match id {
        "come" | "sleep" | "feed" => emit(json!({ "type": id })),
        "hide" => {
            let hidden = st.hide_item.is_checked().unwrap_or(false);
            st.user_hidden.store(hidden, Ordering::SeqCst);
            if let Some(w) = &win {
                let _ = if hidden || st.fullscreen_hidden.load(Ordering::SeqCst) { w.hide() } else { w.show() };
            }
        }
        "autostart" => {
            let want = st.auto_item.is_checked().unwrap_or(false);
            let al = app.autolaunch();
            let _ = if want { al.enable() } else { al.disable() };
        }
        "studio" => open_studio(app),
        "quit" => app.exit(0),
        "sound" | "ball" | "laser" => {
            let value = st
                .toggle_items
                .iter()
                .find(|(k, _)| *k == id)
                .map(|(_, i)| i.is_checked().unwrap_or(false))
                .unwrap_or(false);
            {
                let mut s = st.settings.lock().unwrap();
                match id {
                    "sound" => s.sound = value,
                    "ball" => s.ball = value,
                    _ => s.laser = value,
                }
            }
            save(&st);
            emit(json!({ "type": "toggle", "key": id, "value": value }));
        }
        _ if id.starts_with("size_") => {
            if let Ok(v) = id[5..].parse::<u32>() {
                st.settings.lock().unwrap().scale = v;
                for (n, item) in &st.size_items {
                    let _ = item.set_checked(*n == v);
                }
                save(&st);
                emit(json!({ "type": "scale", "value": v }));
            }
        }
        _ => {}
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|_app, _args, _cwd| {}))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
        .invoke_handler(tauri::generate_handler![
            get_state, get_world, set_ignore, move_window, save_stats, update_info,
            get_custom_cat, save_custom_cat, reset_custom_cat
        ])
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let _ = fs::create_dir_all(&dir);
            let file = dir.join("settings.json");
            let settings: Settings = fs::read_to_string(&file)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();

            // ---- tray menu
            let feed = MenuItem::with_id(app, "feed", "Beri makan", true, None::<&str>)?;
            let come = MenuItem::with_id(app, "come", "Panggil kucing ke kursor", true, None::<&str>)?;
            let sleep = MenuItem::with_id(app, "sleep", "Tidurkan / bangunkan", true, None::<&str>)?;
            let info_hunger = MenuItem::with_id(app, "i1", "Lapar: -", false, None::<&str>)?;
            let info_happy = MenuItem::with_id(app, "i2", "Senang: -", false, None::<&str>)?;
            let info_energy = MenuItem::with_id(app, "i3", "Energi: -", false, None::<&str>)?;

            let mut toggle_items: Vec<(&'static str, CheckMenuItem<Wry>)> = Vec::new();
            toggle_items.push(("ball", CheckMenuItem::with_id(app, "ball", "Bola benang", true, settings.ball, None::<&str>)?));
            toggle_items.push(("laser", CheckMenuItem::with_id(app, "laser", "Kejar kursor terus", true, settings.laser, None::<&str>)?));
            toggle_items.push(("sound", CheckMenuItem::with_id(app, "sound", "Suara", true, settings.sound, None::<&str>)?));
            let toy_refs: Vec<&dyn IsMenuItem<Wry>> =
                toggle_items[..2].iter().map(|(_, i)| i as &dyn IsMenuItem<Wry>).collect();
            let toys_menu = Submenu::with_items(app, "Mainan", true, &toy_refs)?;

            let mut size_items = Vec::new();
            for (v, label) in [(2u32, "Kecil"), (3, "Sedang"), (4, "Besar"), (5, "Sangat besar")] {
                let item = CheckMenuItem::with_id(app, format!("size_{v}"), label, true, settings.scale == v, None::<&str>)?;
                size_items.push((v, item));
            }
            let size_refs: Vec<&dyn IsMenuItem<Wry>> =
                size_items.iter().map(|(_, i)| i as &dyn IsMenuItem<Wry>).collect();
            let size_menu = Submenu::with_items(app, "Ukuran", true, &size_refs)?;

            let hide_item = CheckMenuItem::with_id(app, "hide", "Sembunyikan kucing", true, false, None::<&str>)?;
            let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
            let auto_item = CheckMenuItem::with_id(app, "autostart", "Mulai bersama Windows", true, autostart_on, None::<&str>)?;
            let studio = MenuItem::with_id(app, "studio", "Ganti kucing...", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let sep3 = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "Keluar", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &info_hunger, &info_happy, &info_energy, &sep1,
                    &feed, &come, &sleep, &toys_menu, &sep2,
                    &toggle_items[2].1, &studio, &size_menu, &hide_item, &auto_item, &sep3, &quit,
                ],
            )?;

            app.manage(AppState {
                settings: Mutex::new(settings),
                file,
                cat_file: dir.join("custom_cat.json"),
                user_hidden: AtomicBool::new(false),
                fullscreen_hidden: AtomicBool::new(false),
                shown: AtomicBool::new(false),
                size_items,
                toggle_items,
                hide_item,
                auto_item,
                info_items: vec![info_hunger, info_happy, info_energy],
            });

            TrayIconBuilder::new()
                .icon(Image::from_bytes(include_bytes!("../icons/32x32.png"))?)
                .tooltip("Desktop Cat")
                .menu(&menu)
                .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
                .build(app)?;

            // test hook: tray menus cannot be clicked from the debugging port
            #[cfg(debug_assertions)]
            if std::env::var_os("CAT_OPEN_STUDIO").is_some() {
                open_studio(app.handle());
            }

            let win = app.get_webview_window("main").expect("main window");
            win.set_ignore_cursor_events(true)?;

            // ---- global cursor + left button at ~60 Hz (physical px)
            let handle = app.handle().clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_millis(16));
                let Some(win) = handle.get_webview_window("main") else { continue };
                if let Ok(c) = win.cursor_position() {
                    let _ = win.emit("tick", json!({ "x": c.x, "y": c.y, "down": world::left_button_down() }));
                }
            });

            // ---- the world (monitors, taskbar, windows) at ~10 Hz; hides the cat under fullscreen apps
            let handle = app.handle().clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_millis(100));
                let Some(win) = handle.get_webview_window("main") else { continue };
                let world = build_world(&handle);
                let fs_now = world["fullscreen"].as_bool().unwrap_or(false);
                let st = handle.state::<AppState>();
                if st.fullscreen_hidden.swap(fs_now, Ordering::SeqCst) != fs_now && st.shown.load(Ordering::SeqCst) {
                    if fs_now {
                        let _ = win.hide();
                    } else if !st.user_hidden.load(Ordering::SeqCst) {
                        let _ = win.show();
                    }
                }
                let _ = win.emit("world", world);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running desktop cat");
}
