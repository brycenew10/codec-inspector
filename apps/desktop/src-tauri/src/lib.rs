mod codecs;
mod jobs;
mod model;
mod parse;
mod reader;
mod timing;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use model::{Progress, Report};
use parse::parse_mapped;
use reader::{MapFile, ReadAt};

pub use jobs::scan_region;

pub fn parse_path(path: &std::path::Path, cancel: &std::sync::atomic::AtomicBool) -> Result<Report, String> {
    let map = MapFile::open(path)?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    parse_mapped(&map, name, cancel, |_| {})
}
use tauri::{AppHandle, Emitter, Manager, State};

struct Session {
    cancel_parse: Arc<AtomicBool>,
    cancel_wave: Arc<AtomicBool>,
    cancel_deep: Arc<AtomicBool>,
    pids: Arc<Mutex<Vec<u32>>>,
    allowed: Mutex<HashSet<PathBuf>>,
    startup: Mutex<Option<String>>,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            cancel_parse: Arc::new(AtomicBool::new(false)),
            cancel_wave: Arc::new(AtomicBool::new(false)),
            cancel_deep: Arc::new(AtomicBool::new(false)),
            pids: Arc::new(Mutex::new(Vec::new())),
            allowed: Mutex::new(HashSet::new()),
            startup: Mutex::new(None),
        }
    }
}

fn canonical(path: &str) -> Result<PathBuf, String> {
    Path::new(path).canonicalize().map_err(|e| e.to_string())
}

fn allow(state: &Session, path: &Path) {
    if let Ok(mut set) = state.allowed.lock() { set.insert(path.to_path_buf()); }
}

fn permitted(state: &Session, path: &Path) -> bool {
    state.allowed.lock().map(|set| set.contains(path)).unwrap_or(false)
}

#[tauri::command]
fn file_size(path: String) -> Result<u64, String> {
    std::fs::metadata(&path).map(|m| m.len()).map_err(|e| e.to_string())
}

#[tauri::command]
fn startup_path(state: State<Session>) -> Option<String> {
    state.startup.lock().ok().and_then(|mut slot| slot.take())
}

#[tauri::command]
async fn parse_file(app: AppHandle, state: State<'_, Session>, path: String) -> Result<Report, String> {
    let path = canonical(&path)?;
    allow(&state, &path);
    state.cancel_parse.store(false, Ordering::Relaxed);
    let cancel = state.cancel_parse.clone();
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file").to_string();
    tokio::task::spawn_blocking(move || {
        let map = MapFile::open(&path)?;
        parse_mapped(&map, &name, &cancel, |progress: Progress| { let _ = app.emit("parse-progress", progress); })
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn hex_window(state: State<Session>, path: String, offset: u64, length: usize) -> Result<Vec<u8>, String> {
    let path = canonical(&path)?;
    if !permitted(&state, &path) { return Err("Open the file before reading bytes from it.".into()); }
    let len = length.clamp(1, 65_536);
    let map = MapFile::open(&path)?;
    if offset >= map.len() { return Ok(Vec::new()); }
    let n = len.min((map.len() - offset) as usize);
    Ok(map.slice_at(offset, n)?.to_vec())
}

#[tauri::command]
async fn start_waveform(app: AppHandle, state: State<'_, Session>, path: String, duration_sec: f64) -> Result<(), String> {
    let path = canonical(&path)?;
    if !permitted(&state, &path) { return Err("Open the file before decoding audio.".into()); }
    state.cancel_wave.store(false, Ordering::Relaxed);
    jobs::stream_waveform(app, path, duration_sec, state.cancel_wave.clone(), state.pids.clone()).await
}

#[tauri::command]
async fn start_deep(app: AppHandle, state: State<'_, Session>, path: String, mode: String, issue_times: Vec<f64>, duration_sec: f64) -> Result<(), String> {
    let path = canonical(&path)?;
    if !permitted(&state, &path) { return Err("Open the file before running a deep scan.".into()); }
    state.cancel_deep.store(false, Ordering::Relaxed);
    jobs::deep_scan(app, path, duration_sec, issue_times, mode, state.cancel_deep.clone(), state.pids.clone()).await
}

#[tauri::command]
fn cancel_job(state: State<Session>, kind: String) {
    match kind.as_str() {
        "parse" => state.cancel_parse.store(true, Ordering::Relaxed),
        "waveform" => state.cancel_wave.store(true, Ordering::Relaxed),
        _ => state.cancel_deep.store(true, Ordering::Relaxed),
    }
    if let Ok(pids) = state.pids.lock() {
        for pid in pids.iter() {
            let _ = std::process::Command::new("kill").args(["-KILL", &pid.to_string()]).status();
        }
    }
}

#[tauri::command]
async fn preview_frame(state: State<'_, Session>, path: String, time_sec: f64) -> Result<Option<String>, String> {
    let path = canonical(&path)?;
    if !permitted(&state, &path) { return Err("Open the file before requesting a preview.".into()); }
    jobs::preview_frame(&path, time_sec).await
}

#[tauri::command]
fn about_info() -> serde_json::Value {
    serde_json::json!({
        "ffmpeg": jobs::ffmpeg_version_line("ffmpeg"),
        "ffprobe": jobs::ffmpeg_version_line("ffprobe"),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Session::default())
        .setup(|app| {
            let mut args = std::env::args().skip(1);
            if let Some(path) = args.find(|arg| !arg.starts_with('-')) {
                if let Some(state) = app.try_state::<Session>() {
                    if let Ok(mut slot) = state.startup.lock() { *slot = Some(path); }
                }
            }
            let open_item = tauri::menu::MenuItem::with_id(app, "open", "Open…", true, Some("CmdOrCtrl+O"));
            let about_item = tauri::menu::MenuItem::with_id(app, "about", "About Codec Inspector", true, None::<&str>);
            let quit = tauri::menu::PredefinedMenuItem::quit(app, None);
            if let (Ok(open_item), Ok(about_item), Ok(quit)) = (open_item, about_item, quit) {
                if let Ok(file_menu) = tauri::menu::Submenu::with_items(app, "File", true, &[&open_item, &about_item, &quit]) {
                    if let Ok(menu) = tauri::menu::Menu::with_items(app, &[&file_menu]) {
                        let _ = app.set_menu(menu);
                        app.on_menu_event(|app, event| {
                            let id = event.id().as_ref();
                            if id == "open" { let _ = app.emit("menu-open", ()); }
                            if id == "about" { let _ = app.emit("menu-about", ()); }
                        });
                    }
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            file_size, startup_path, parse_file, hex_window, start_waveform, start_deep, cancel_job, preview_frame, about_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running Codec Inspector");
}
