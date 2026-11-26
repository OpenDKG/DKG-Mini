use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, LogicalSize, Manager, PhysicalPosition, Position, Size, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

const COLLAPSED_WIDTH: f64 = 72.0;
const COLLAPSED_HEIGHT: f64 = 124.0;
const EXPANDED_WIDTH: f64 = 450.0;
const EXPANDED_HEIGHT: f64 = 660.0;
const EDGE_MARGIN_LOGICAL: f64 = 8.0;

struct AppState {
    expanded: Mutex<bool>,
    dock_side: Mutex<String>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            expanded: Mutex::new(false),
            dock_side: Mutex::new("right".to_string()),
        }
    }
}

fn normalize_dock_side(side: &str) -> Result<String, String> {
    match side.trim().to_ascii_lowercase().as_str() {
        "right" => Ok("right".to_string()),
        "left" => Ok("left".to_string()),
        other => Err(format!("Invalid dock_side '{other}': expected 'right' or 'left'")),
    }
}

fn apply_window_geometry(
    window: &WebviewWindow,
    expanded: bool,
    dock_side: &str,
) -> Result<(), String> {
    let (target_w, target_h) = if expanded {
        (EXPANDED_WIDTH, EXPANDED_HEIGHT)
    } else {
        (COLLAPSED_WIDTH, COLLAPSED_HEIGHT)
    };

    window
        .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
        .map_err(|e| format!("Failed to resize window: {e}"))?;

    let monitor = match window
        .current_monitor()
        .map_err(|e| format!("Failed to query current monitor: {e}"))?
    {
        Some(m) => Some(m),
        None => window
            .primary_monitor()
            .map_err(|e| format!("Failed to query primary monitor: {e}"))?,
    };

    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let work_area = monitor.work_area();
        let wa_x = work_area.position.x;
        let wa_y = work_area.position.y;
        let wa_w = work_area.size.width as i32;
        let wa_h = work_area.size.height as i32;

        let phys_w = (target_w * scale).round() as i32;
        let phys_h = (target_h * scale).round() as i32;
        let margin_x = (EDGE_MARGIN_LOGICAL * scale).round() as i32;

        let x = if dock_side == "left" {
            wa_x + margin_x
        } else {
            wa_x + wa_w - phys_w - margin_x
        };
        let y = wa_y + ((wa_h - phys_h).max(0) / 2);

        window
            .set_position(Position::Physical(PhysicalPosition::new(x, y)))
            .map_err(|e| format!("Failed to position window: {e}"))?;
    }

    Ok(())
}

/// Resizes between the collapsed PocketBot pill (72x124) and expanded sidecar panel (450x660),
/// anchored to the active monitor's left or right work-area edge.
#[tauri::command]
fn set_panel_expanded(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    expanded: bool,
    dock_side: String,
) -> Result<(), String> {
    let side = normalize_dock_side(&dock_side)?;
    {
        let mut exp_guard = state
            .expanded
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *exp_guard = expanded;
    }
    {
        let mut side_guard = state
            .dock_side
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *side_guard = side.clone();
    }

    apply_window_geometry(&window, expanded, &side)
}

/// Docks the sidecar window to the active monitor's "right" or "left" work-area edge.
#[tauri::command]
fn set_dock_side(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    side: String,
) -> Result<(), String> {
    let normalized = normalize_dock_side(&side)?;
    let expanded = {
        let guard = state
            .expanded
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *guard
    };
    {
        let mut side_guard = state
            .dock_side
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *side_guard = normalized.clone();
    }

    apply_window_geometry(&window, expanded, &normalized)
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

fn dock_from_tray(app: &tauri::AppHandle, side: &str) {
    if let Ok(normalized) = normalize_dock_side(side) {
        let state = app.state::<AppState>();
        let expanded = state
            .expanded
            .lock()
            .map(|g| *g)
            .unwrap_or(false);
        if let Ok(mut guard) = state.dock_side.lock() {
            *guard = normalized.clone();
        }
        if let Some(win) = app.get_webview_window("main") {
            let _ = apply_window_geometry(&win, expanded, &normalized);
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
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed
                        && (*shortcut == primary_shortcut || *shortcut == fallback_shortcut)
                    {
                        let _ = app.emit("toggle-panel", ());
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            set_panel_expanded,
            set_dock_side,
            notify_user
        ])
        .setup(move |app| {
            // Position collapsed PocketBot pill cleanly on the right edge on startup.
            if let Some(main_win) = app.get_webview_window("main") {
                let _ = apply_window_geometry(&main_win, false, "right");
            }

            // Register global shortcut: Alt+Space, falling back to Ctrl+Shift+Space.
            if app.global_shortcut().register(primary_shortcut).is_err() {
                if let Err(err) = app.global_shortcut().register(fallback_shortcut) {
                    eprintln!("[dkg-mini] failed to register fallback global shortcut: {err}");
                }
            }

            // Build system tray menu.
            let toggle_item =
                MenuItem::with_id(app, "toggle", "Toggle Pocket Bot", true, None::<&str>)?;
            let dock_right_item =
                MenuItem::with_id(app, "dock_right", "Dock Right", true, None::<&str>)?;
            let dock_left_item =
                MenuItem::with_id(app, "dock_left", "Dock Left", true, None::<&str>)?;
            let separator = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

            let tray_menu = Menu::with_items(
                app,
                &[
                    &toggle_item,
                    &dock_right_item,
                    &dock_left_item,
                    &separator,
                    &quit_item,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("DKG Mini — Pocket Bot")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => {
                        let _ = app.emit("toggle-panel", ());
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "dock_right" => dock_from_tray(app, "right"),
                    "dock_left" => dock_from_tray(app, "left"),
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
                        let app = tray.app_handle();
                        let _ = app.emit("toggle-panel", ());
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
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
