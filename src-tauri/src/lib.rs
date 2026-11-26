mod platform;

use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, LogicalSize, Manager, PhysicalPosition, Position, Size, WebviewWindow,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

const PILL_WIDTH: f64 = 76.0;
const PILL_HEIGHT: f64 = 128.0;
const MICRO_WIDTH: f64 = 44.0;
const MICRO_HEIGHT: f64 = 44.0;
const EXPANDED_WIDTH: f64 = 450.0;
const EXPANDED_HEIGHT: f64 = 660.0;
const EDGE_MARGIN_LOGICAL: f64 = 8.0;

struct AppState {
    window_mode: Mutex<String>,
    dock_side: Mutex<String>,
    custom_pos: Mutex<Option<(i32, i32)>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            window_mode: Mutex::new("pill".to_string()),
            dock_side: Mutex::new("right".to_string()),
            custom_pos: Mutex::new(None),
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
        other => Err(format!(
            "Invalid window_mode '{other}': expected 'expanded', 'pill', 'micro', or 'hidden'"
        )),
    }
}

fn mode_logical_size(mode: &str) -> (f64, f64) {
    match mode {
        "expanded" => (EXPANDED_WIDTH, EXPANDED_HEIGHT),
        "micro" => (MICRO_WIDTH, MICRO_HEIGHT),
        _ => (PILL_WIDTH, PILL_HEIGHT),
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
) -> Result<(), String> {
    if mode == "hidden" {
        window
            .hide()
            .map_err(|e| format!("Failed to hide window: {e}"))?;
        return Ok(());
    }

    let (target_w, target_h) = mode_logical_size(mode);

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

    window
        .show()
        .map_err(|e| format!("Failed to show window: {e}"))?;

    Ok(())
}

/// Resizes between the collapsed PocketBot pill (76x128) and expanded sidecar panel (450x660),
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

    apply_window_geometry(&window, &mode, &side, custom_pos)
}

/// Switches window display mode between "expanded" (450x660), "pill" (76x128), "micro" (44x44), and "hidden".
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

    apply_window_geometry(&window, &normalized_mode, &active_side, custom_pos)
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

    if mode != "hidden" {
        apply_window_geometry(&window, &mode, &normalized, None)?;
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

    let (target_w, target_h) = mode_logical_size(&mode);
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

/// Ensures the Captures directory exists, opens it via the OS abstraction module, and returns its path.
#[tauri::command]
fn open_captures_folder(path: Option<String>) -> Result<String, String> {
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

        if let Some(win) = app.get_webview_window("main") {
            let _ = apply_window_geometry(&win, &normalized, &side, custom_pos);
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
        if mode != "hidden" {
            if let Some(win) = app.get_webview_window("main") {
                let _ = apply_window_geometry(&win, &mode, &normalized, None);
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
            set_dock_side,
            start_window_drag,
            set_window_position,
            get_window_position,
            hide_to_tray,
            read_clipboard_text,
            open_captures_folder,
            notify_user
        ])
        .setup(move |app| {
            // Position collapsed PocketBot pill cleanly on the right edge on startup.
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = apply_window_geometry(&main_win, "pill", "right", None);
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
