mod platform;

use std::path::PathBuf;
use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

const PILL_WIDTH: f64 = 76.0;
const PILL_HEIGHT: f64 = 128.0;
const MICRO_WIDTH: f64 = 44.0;
const MICRO_HEIGHT: f64 = 44.0;
const EXPANDED_WIDTH: f64 = 468.0;
const EXPANDED_HEIGHT: f64 = 688.0;
const EDGE_MARGIN_LOGICAL: f64 = 8.0;

#[derive(Debug, Clone, Deserialize)]
struct CaptureRegion {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[derive(Debug, Clone, Serialize)]
struct CaptureScreenResult {
    path: String,
    file_name: String,
    base64_png: String,
}

struct AppState {
    window_mode: Mutex<String>,
    dock_side: Mutex<String>,
    custom_pos: Mutex<Option<(i32, i32)>>,
    pill_size: Mutex<(f64, f64)>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            window_mode: Mutex::new("pill".to_string()),
            dock_side: Mutex::new("right".to_string()),
            custom_pos: Mutex::new(None),
            pill_size: Mutex::new((PILL_WIDTH, PILL_HEIGHT)),
        }
    }
}

fn normalize_dock_side(side: &str) -> Result<String, String> {
    match side.trim().to_ascii_lowercase().as_str() {
        "right" => Ok("right".to_string()),
        "left" => Ok("left".to_string()),
        other => Err(format!(
            "Invalid dock_side '{other}': expected 'right' or 'left'"
        )),
    }
}

fn normalize_window_mode(mode: &str) -> Result<String, String> {
    match mode.trim().to_ascii_lowercase().as_str() {
        "expanded" => Ok("expanded".to_string()),
        "pill" => Ok("pill".to_string()),
        "micro" => Ok("micro".to_string()),
        "hidden" => Ok("hidden".to_string()),
        "capture_overlay" => Ok("capture_overlay".to_string()),
        "capture_picker" => Ok("capture_picker".to_string()),
        other => Err(format!(
            "Invalid window_mode '{other}': expected 'expanded', 'pill', 'micro', 'hidden', 'capture_overlay', or 'capture_picker'"
        )),
    }
}

fn mode_logical_size(mode: &str, pill_size: (f64, f64)) -> (f64, f64) {
    match mode {
        "expanded" => (EXPANDED_WIDTH, EXPANDED_HEIGHT),
        "capture_picker" => (860.0, 640.0),
        "micro" => (MICRO_WIDTH, MICRO_HEIGHT),
        _ => pill_size,
    }
}

fn active_monitor(window: &WebviewWindow) -> Result<Option<tauri::Monitor>, String> {
    match window
        .current_monitor()
        .map_err(|e| format!("Failed to query current monitor: {e}"))?
    {
        Some(m) => Ok(Some(m)),
        None => window
            .primary_monitor()
            .map_err(|e| format!("Failed to query primary monitor: {e}")),
    }
}

fn clamp_to_work_area(
    x: i32,
    y: i32,
    phys_w: i32,
    phys_h: i32,
    monitor: &tauri::Monitor,
) -> (i32, i32) {
    let work_area = monitor.work_area();
    let wa_x = work_area.position.x;
    let wa_y = work_area.position.y;
    let wa_w = work_area.size.width as i32;
    let wa_h = work_area.size.height as i32;

    let max_x = (wa_x + wa_w - phys_w).max(wa_x);
    let max_y = (wa_y + wa_h - phys_h).max(wa_y);

    (x.clamp(wa_x, max_x), y.clamp(wa_y, max_y))
}

fn apply_window_geometry(
    window: &WebviewWindow,
    mode: &str,
    dock_side: &str,
    custom_pos: Option<(i32, i32)>,
    pill_size: (f64, f64),
) -> Result<(), String> {
    if mode == "hidden" {
        window
            .hide()
            .map_err(|e| format!("Failed to hide window: {e}"))?;
        return Ok(());
    }

    if mode == "capture_overlay" {
        if let Some(monitor) = active_monitor(window)? {
            let mon_pos = monitor.position();
            let mon_size = monitor.size();
            window
                .set_size(Size::Physical(PhysicalSize::new(
                    mon_size.width.max(320),
                    mon_size.height.max(240),
                )))
                .map_err(|e| format!("Failed to size capture overlay: {e}"))?;
            window
                .set_position(Position::Physical(PhysicalPosition::new(mon_pos.x, mon_pos.y)))
                .map_err(|e| format!("Failed to position capture overlay: {e}"))?;
        }
        let _ = window.set_always_on_top(true);
        window
            .show()
            .map_err(|e| format!("Failed to show capture overlay: {e}"))?;
        let _ = window.set_focus();
        return Ok(());
    }

    if mode == "capture_picker" {
        if let Some(monitor) = active_monitor(window)? {
            let scale = monitor.scale_factor();
            let work_area = monitor.work_area();
            let wa_x = work_area.position.x;
            let wa_y = work_area.position.y;
            let wa_w = work_area.size.width as i32;
            let wa_h = work_area.size.height as i32;
            let target_phys_w = ((860.0 * scale).round() as i32).min(wa_w.max(640));
            let target_phys_h = ((640.0 * scale).round() as i32).min(wa_h.max(600));
            let center_x = wa_x + ((wa_w - target_phys_w).max(0) / 2);
            let center_y = wa_y + ((wa_h - target_phys_h).max(0) / 2);
            window
                .set_size(Size::Physical(PhysicalSize::new(
                    target_phys_w as u32,
                    target_phys_h as u32,
                )))
                .map_err(|e| format!("Failed to size capture picker window: {e}"))?;
            window
                .set_position(Position::Physical(PhysicalPosition::new(center_x, center_y)))
                .map_err(|e| format!("Failed to position capture picker window: {e}"))?;
        }
        let _ = window.set_always_on_top(true);
        window
            .show()
            .map_err(|e| format!("Failed to show capture picker window: {e}"))?;
        let _ = window.set_focus();
        return Ok(());
    }

    let (target_w, target_h) = mode_logical_size(mode, pill_size);

    window
        .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
        .map_err(|e| format!("Failed to resize window: {e}"))?;

    if let Some(monitor) = active_monitor(window)? {
        let scale = monitor.scale_factor();
        let phys_w = (target_w * scale).round() as i32;
        let phys_h = (target_h * scale).round() as i32;

        let (x, y) = if let Some((cx, cy)) = custom_pos {
            clamp_to_work_area(cx, cy, phys_w, phys_h, &monitor)
        } else {
            let work_area = monitor.work_area();
            let wa_x = work_area.position.x;
            let wa_y = work_area.position.y;
            let wa_w = work_area.size.width as i32;
            let wa_h = work_area.size.height as i32;
            let margin_x = (EDGE_MARGIN_LOGICAL * scale).round() as i32;

            let edge_x = if dock_side == "left" {
                wa_x + margin_x
            } else {
                wa_x + wa_w - phys_w - margin_x
            };
            let center_y = wa_y + ((wa_h - phys_h).max(0) / 2);
            (edge_x, center_y)
        };

        window
            .set_position(Position::Physical(PhysicalPosition::new(x, y)))
            .map_err(|e| format!("Failed to position window: {e}"))?;
    }

    let _ = window.set_always_on_top(true);
    window
        .show()
        .map_err(|e| format!("Failed to show window: {e}"))?;

    Ok(())
}

/// Resizes between the collapsed PocketBot pill and expanded sidecar panel (468x688),
/// respecting custom dragged coordinates (clamped to monitor work area) when set.
#[tauri::command]
fn set_panel_expanded(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    expanded: bool,
    dock_side: String,
) -> Result<(), String> {
    let side = normalize_dock_side(&dock_side)?;
    let mode = if expanded {
        "expanded".to_string()
    } else {
        "pill".to_string()
    };

    {
        let mut mode_guard = state
            .window_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *mode_guard = mode.clone();
    }
    {
        let mut side_guard = state
            .dock_side
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *side_guard = side.clone();
    }
    let custom_pos = {
        let pos_guard = state
            .custom_pos
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pos_guard
    };
    let pill_size = {
        let pill_guard = state
            .pill_size
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pill_guard
    };

    apply_window_geometry(&window, &mode, &side, custom_pos, pill_size)
}

/// Switches window display mode between "expanded", "pill", "micro", "hidden", and "capture_overlay".
#[tauri::command]
fn set_window_mode(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    mode: String,
    dock_side: Option<String>,
) -> Result<(), String> {
    let normalized_mode = normalize_window_mode(&mode)?;
    let normalized_side = match dock_side {
        Some(s) => Some(normalize_dock_side(&s)?),
        None => None,
    };

    {
        let mut mode_guard = state
            .window_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *mode_guard = normalized_mode.clone();
    }

    let active_side = {
        let mut side_guard = state
            .dock_side
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        if let Some(s) = normalized_side {
            *side_guard = s;
        }
        side_guard.clone()
    };

    let custom_pos = {
        let pos_guard = state
            .custom_pos
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pos_guard
    };
    let pill_size = {
        let pill_guard = state
            .pill_size
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pill_guard
    };

    apply_window_geometry(&window, &normalized_mode, &active_side, custom_pos, pill_size)
}

/// Updates compact Pill dimensions (for capture / screen-recording controls) and applies immediately if in pill mode.
#[tauri::command]
fn set_pill_compact_size(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let clamped = (width.clamp(44.0, 220.0), height.clamp(44.0, 260.0));
    {
        let mut pill_guard = state
            .pill_size
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pill_guard = clamped;
    }

    let mode = {
        let guard = state
            .window_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        guard.clone()
    };
    if mode == "pill" {
        let side = state
            .dock_side
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "right".to_string());
        let custom_pos = state.custom_pos.lock().map(|g| *g).unwrap_or(None);
        apply_window_geometry(&window, "pill", &side, custom_pos, clamped)?;
    }

    Ok(())
}

/// Docks the sidecar window to the active monitor's "right" or "left" work-area edge and clears custom drag offset.
#[tauri::command]
fn set_dock_side(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    side: String,
) -> Result<(), String> {
    let normalized = normalize_dock_side(&side)?;
    let mode = {
        let guard = state
            .window_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        guard.clone()
    };
    {
        let mut side_guard = state
            .dock_side
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *side_guard = normalized.clone();
    }
    {
        let mut pos_guard = state
            .custom_pos
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pos_guard = None;
    }
    let pill_size = {
        let pill_guard = state
            .pill_size
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pill_guard
    };

    if mode != "hidden" {
        apply_window_geometry(&window, &mode, &normalized, None, pill_size)?;
    }

    Ok(())
}

/// Initiates native OS window dragging and persists the resulting custom position if moved synchronously.
#[tauri::command]
fn start_window_drag(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let before = window.outer_position().ok().map(|p| (p.x, p.y));
    window
        .start_dragging()
        .map_err(|e| format!("Failed to start window drag: {e}"))?;
    if let Ok(after) = window.outer_position() {
        let after_pos = (after.x, after.y);
        if before != Some(after_pos) {
            if let Ok(mut pos_guard) = state.custom_pos.lock() {
                *pos_guard = Some(after_pos);
            }
        }
    }
    Ok(())
}

/// Moves the window to explicit physical coordinates (clamped to the active monitor work area) and persists `custom_pos`.
#[tauri::command]
fn set_window_position(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    x: i32,
    y: i32,
) -> Result<(), String> {
    let mode = {
        let guard = state
            .window_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        guard.clone()
    };

    let pill_size = {
        let guard = state
            .pill_size
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *guard
    };

    let (target_w, target_h) = mode_logical_size(&mode, pill_size);
    let (clamped_x, clamped_y) = if let Some(monitor) = active_monitor(&window)? {
        let scale = monitor.scale_factor();
        let phys_w = (target_w * scale).round() as i32;
        let phys_h = (target_h * scale).round() as i32;
        clamp_to_work_area(x, y, phys_w, phys_h, &monitor)
    } else {
        (x, y)
    };

    window
        .set_position(Position::Physical(PhysicalPosition::new(
            clamped_x, clamped_y,
        )))
        .map_err(|e| format!("Failed to set window position: {e}"))?;

    let mut pos_guard = state
        .custom_pos
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    *pos_guard = Some((clamped_x, clamped_y));

    Ok(())
}

/// Returns the current physical outer window coordinates `(x, y)`.
#[tauri::command]
fn get_window_position(window: WebviewWindow) -> Result<(i32, i32), String> {
    let pos = window
        .outer_position()
        .map_err(|e| format!("Failed to get window position: {e}"))?;
    Ok((pos.x, pos.y))
}

/// Hides the sidecar window to the system tray and emits `"window-mode-changed"` `"hidden"`.
#[tauri::command]
fn hide_to_tray(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    {
        let mut mode_guard = state
            .window_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *mode_guard = "hidden".to_string();
    }
    window
        .hide()
        .map_err(|e| format!("Failed to hide window to tray: {e}"))?;
    let _ = window.app_handle().emit("window-mode-changed", "hidden");
    Ok(())
}

/// Reads plain text from the OS clipboard via `tauri-plugin-clipboard-manager`.
#[tauri::command]
fn read_clipboard_text(app: tauri::AppHandle) -> Result<String, String> {
    app.clipboard()
        .read_text()
        .map_err(|e| format!("Failed to read clipboard text: {e}"))
}

/// Writes plain text directly to the OS clipboard via `tauri-plugin-clipboard-manager`.
#[tauri::command]
fn write_clipboard_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("Failed to write clipboard text: {e}"))
}

fn encode_base64(data: &[u8]) -> String {
    const CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((data.len() + 2) / 3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(CHARS[((n >> 18) & 0x3F) as usize] as char);
        out.push(CHARS[((n >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            CHARS[((n >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            CHARS[(n & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Captures a PNG screenshot (full active monitor or cropped logical/physical region) and saves it to Captures/.
#[tauri::command]
fn capture_screen_png(
    window: WebviewWindow,
    region: Option<CaptureRegion>,
) -> Result<CaptureScreenResult, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let monitor = active_monitor(&window)?
            .ok_or_else(|| "USE_WEBVIEW_CAPTURE".to_string())?;
        let mon_pos = monitor.position();
        let mon_size = monitor.size();
        let scale = monitor.scale_factor();

        let (cap_x, cap_y, cap_w, cap_h) = if let Some(r) = region {
            let rx = mon_pos.x + (r.x as f64 * scale).round() as i32;
            let ry = mon_pos.y + (r.y as f64 * scale).round() as i32;
            let rw = ((r.width.max(8) as f64) * scale).round() as i32;
            let rh = ((r.height.max(8) as f64) * scale).round() as i32;
            (rx, ry, rw.max(8), rh.max(8))
        } else {
            (
                mon_pos.x,
                mon_pos.y,
                (mon_size.width as i32).max(32),
                (mon_size.height as i32).max(32),
            )
        };

        let captures_dir = resolve_captures_dir(None);
        std::fs::create_dir_all(&captures_dir)
            .map_err(|e| format!("Failed to prepare Captures directory: {e}"))?;

        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let file_name = format!("screenshot-{ts}.png");
        let out_path = captures_dir.join(&file_name);
        let out_str = out_path.to_string_lossy().to_string();

        let was_visible = window.is_visible().unwrap_or(true);
        if was_visible {
            let _ = window.hide();
            std::thread::sleep(std::time::Duration::from_millis(140));
        }

        let ps_script = concat!(
            "Add-Type -AssemblyName System.Drawing; ",
            "$x = [int]$env:DKG_CAP_X; $y = [int]$env:DKG_CAP_Y; ",
            "$w = [int]$env:DKG_CAP_W; $h = [int]$env:DKG_CAP_H; ",
            "$bmp = New-Object System.Drawing.Bitmap($w, $h); ",
            "$g = [System.Drawing.Graphics]::FromImage($bmp); ",
            "$g.CopyFromScreen($x, $y, 0, 0, $bmp.Size); ",
            "$bmp.Save($env:DKG_CAP_OUT, [System.Drawing.Imaging.ImageFormat]::Png); ",
            "$g.Dispose(); $bmp.Dispose()"
        );

        let status = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", ps_script])
            .creation_flags(CREATE_NO_WINDOW)
            .env("DKG_CAP_X", cap_x.to_string())
            .env("DKG_CAP_Y", cap_y.to_string())
            .env("DKG_CAP_W", cap_w.to_string())
            .env("DKG_CAP_H", cap_h.to_string())
            .env("DKG_CAP_OUT", &out_str)
            .status();

        if was_visible {
            let _ = window.show();
        }

        match status {
            Ok(s) if s.success() => {
                let bytes = std::fs::read(&out_path)
                    .map_err(|e| format!("Failed to read captured PNG: {e}"))?;
                Ok(CaptureScreenResult {
                    path: out_str,
                    file_name,
                    base64_png: encode_base64(&bytes),
                })
            }
            _ => Err("USE_WEBVIEW_CAPTURE".to_string()),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (window, region);
        Err("USE_WEBVIEW_CAPTURE".to_string())
    }
}

fn resolve_captures_dir(path: Option<String>) -> PathBuf {
    if let Some(custom) = path {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    if let Ok(data_dir) = std::env::var("DKG_MINI_DATA_DIR") {
        let trimmed = data_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("Captures");
        }
    }

    #[cfg(target_os = "windows")]
    {
        PathBuf::from(r"H:\DKG-Mini-Runtime\data\Captures")
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(home) = std::env::var("HOME") {
            PathBuf::from(home).join(".dkg-mini").join("Captures")
        } else {
            std::env::temp_dir().join("dkg-mini-captures")
        }
    }
}

/// Ensures the Captures directory exists (or selects an existing capture file), opens it via the OS abstraction module, and returns its path.
#[tauri::command]
fn open_captures_folder(path: Option<String>) -> Result<String, String> {
    if let Some(ref raw) = path {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.is_file() {
                platform::open_folder(&candidate)?;
                return Ok(candidate.to_string_lossy().to_string());
            }
        }
    }
    let target_dir = resolve_captures_dir(path);
    std::fs::create_dir_all(&target_dir)
        .map_err(|e| format!("Failed to create Captures directory: {e}"))?;
    platform::open_folder(&target_dir)?;
    Ok(target_dir.to_string_lossy().to_string())
}

/// Displays a native desktop notification and emits a `notify-user` event to the webview.
#[tauri::command]
fn notify_user(app: tauri::AppHandle, title: String, body: String) -> Result<(), String> {
    let _ = app.emit(
        "notify-user",
        serde_json::json!({
            "title": title,
            "body": body,
        }),
    );

    if let Err(err) = app
        .notification()
        .builder()
        .title(&title)
        .body(&body)
        .show()
    {
        eprintln!("[dkg-mini] desktop notification error: {err}");
    }

    Ok(())
}

fn set_mode_from_shell(app: &tauri::AppHandle, mode: &str) {
    if let Ok(normalized) = normalize_window_mode(mode) {
        let state = app.state::<AppState>();
        if let Ok(mut guard) = state.window_mode.lock() {
            *guard = normalized.clone();
        }
        let side = state
            .dock_side
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "right".to_string());
        let custom_pos = state.custom_pos.lock().map(|g| *g).unwrap_or(None);
        let pill_size = state
            .pill_size
            .lock()
            .map(|g| *g)
            .unwrap_or((PILL_WIDTH, PILL_HEIGHT));

        if let Some(win) = app.get_webview_window("main") {
            let _ = apply_window_geometry(&win, &normalized, &side, custom_pos, pill_size);
            if normalized != "hidden" {
                let _ = win.set_focus();
            }
        }
        let _ = app.emit("window-mode-changed", normalized);
    }
}

fn toggle_from_shell(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let current_mode = state
        .window_mode
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "pill".to_string());

    if current_mode == "hidden" || current_mode == "micro" {
        set_mode_from_shell(app, "expanded");
        return;
    }

    let _ = app.emit("toggle-panel", ());
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn dock_from_tray(app: &tauri::AppHandle, side: &str) {
    if let Ok(normalized) = normalize_dock_side(side) {
        let state = app.state::<AppState>();
        let mode = state
            .window_mode
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "pill".to_string());
        if let Ok(mut guard) = state.dock_side.lock() {
            *guard = normalized.clone();
        }
        if let Ok(mut pos_guard) = state.custom_pos.lock() {
            *pos_guard = None;
        }
        let pill_size = state
            .pill_size
            .lock()
            .map(|g| *g)
            .unwrap_or((PILL_WIDTH, PILL_HEIGHT));
        if mode != "hidden" {
            if let Some(win) = app.get_webview_window("main") {
                let _ = apply_window_geometry(&win, &mode, &normalized, None, pill_size);
            }
        }
        let _ = app.emit("dock-side-changed", normalized);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let primary_shortcut = Shortcut::new(Some(Modifiers::ALT), Code::Space);
    let fallback_shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::Space);

    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed
                        && (*shortcut == primary_shortcut || *shortcut == fallback_shortcut)
                    {
                        toggle_from_shell(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            set_panel_expanded,
            set_window_mode,
            set_pill_compact_size,
            set_dock_side,
            start_window_drag,
            set_window_position,
            get_window_position,
            hide_to_tray,
            read_clipboard_text,
            write_clipboard_text,
            capture_screen_png,
            open_captures_folder,
            notify_user
        ])
        .setup(move |app| {
            // Position collapsed PocketBot pill cleanly on the right edge on startup.
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = apply_window_geometry(&main_win, "pill", "right", None, (PILL_WIDTH, PILL_HEIGHT));
            }

            // Register global shortcut: Alt+Space, falling back to Ctrl+Shift+Space.
            if app.global_shortcut().register(primary_shortcut).is_err() {
                if let Err(err) = app.global_shortcut().register(fallback_shortcut) {
                    eprintln!("[dkg-mini] failed to register fallback global shortcut: {err}");
                }
            }

            // Build system tray menu.
            let toggle_item = MenuItem::with_id(
                app,
                "toggle",
                "Show / Toggle Pocket Bot",
                true,
                None::<&str>,
            )?;
            let micro_item = MenuItem::with_id(
                app,
                "micro",
                "Minimize to Micro-Dot",
                true,
                None::<&str>,
            )?;
            let hide_item =
                MenuItem::with_id(app, "hide", "Hide to Tray", true, None::<&str>)?;
            let sep_modes = PredefinedMenuItem::separator(app)?;
            let dock_right_item =
                MenuItem::with_id(app, "dock_right", "Dock Right", true, None::<&str>)?;
            let dock_left_item =
                MenuItem::with_id(app, "dock_left", "Dock Left", true, None::<&str>)?;
            let sep_tools = PredefinedMenuItem::separator(app)?;
            let captures_item = MenuItem::with_id(
                app,
                "open_captures",
                "Open Captures Folder",
                true,
                None::<&str>,
            )?;
            let sep_quit = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

            let tray_menu = Menu::with_items(
                app,
                &[
                    &toggle_item,
                    &micro_item,
                    &hide_item,
                    &sep_modes,
                    &dock_right_item,
                    &dock_left_item,
                    &sep_tools,
                    &captures_item,
                    &sep_quit,
                    &quit_item,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("DKG Mini — Pocket Bot")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle_from_shell(app),
                    "micro" => set_mode_from_shell(app, "micro"),
                    "hide" => set_mode_from_shell(app, "hidden"),
                    "dock_right" => dock_from_tray(app, "right"),
                    "dock_left" => dock_from_tray(app, "left"),
                    "open_captures" => match open_captures_folder(None) {
                        Ok(path) => {
                            let _ = app.emit("open-captures", path);
                        }
                        Err(err) => {
                            eprintln!("[dkg-mini] open captures folder error: {err}");
                        }
                    },
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_from_shell(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }

            let _tray = tray_builder.build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running DKG Mini Tauri application");
}
