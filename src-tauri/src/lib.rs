// SPDX-License-Identifier: GPL-3.0-or-later
mod autostart;
mod daemon;
mod paths;
mod platform;
mod session;
mod shortcut;
mod window_sync;

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_global_shortcut::ShortcutState;
use tauri_plugin_notification::NotificationExt;

const PILL_WIDTH: f64 = 76.0;
const PILL_HEIGHT: f64 = 128.0;
const MICRO_WIDTH: f64 = 44.0;
const MICRO_HEIGHT: f64 = 44.0;
const EXPANDED_WIDTH: f64 = 496.0;
const EXPANDED_HEIGHT: f64 = 696.0;
const DEFAULT_UI_SCALE: f64 = 1.12;
const EDGE_MARGIN_LOGICAL: f64 = 8.0;
const EXPANDED_SNAP_THRESHOLD_LOGICAL: f64 = 160.0;

/// Result of a native screenshot: the file is already in Captures/, so only its name crosses IPC (#60).
#[derive(Debug, Clone, Serialize)]
struct CaptureScreenResult {
    file_name: String,
    width: u32,
    height: u32,
    size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct PersistedWindowState {
    dock_side: String,
    snapped: bool,
    anchor_y_ratio: f64,
    custom_pos: Option<(i32, i32)>,
    /// Name of the monitor the window was last placed on, so a dock on a secondary
    /// monitor is restored there (#68). Older files have none.
    monitor: Option<String>,
}

impl Default for PersistedWindowState {
    fn default() -> Self {
        Self {
            dock_side: "right".to_string(),
            snapped: true,
            anchor_y_ratio: 0.5,
            custom_pos: None,
            monitor: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
struct WindowAnchorState {
    dock_side: String,
    snapped: bool,
    anchor_y_ratio: f64,
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn stamp_programmatic_move(state: Option<&AppState>) {
    if let Some(st) = state {
        st.last_programmatic_move_ms
            .store(now_epoch_ms(), Ordering::SeqCst);
    }
}

struct AppState {
    window_mode: Mutex<String>,
    dock_side: Mutex<String>,
    snapped: Mutex<bool>,
    anchor_y_ratio: Mutex<f64>,
    custom_pos: Mutex<Option<(i32, i32)>>,
    monitor: Mutex<Option<String>>,
    pill_size: Mutex<(f64, f64)>,
    ui_scale: Mutex<f64>,
    pre_overlay_mode: Mutex<String>,
    /// Wakes the one long-lived worker that snaps after a user drag (#68).
    moved_tx: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    last_programmatic_move_ms: AtomicU64,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            window_mode: Mutex::new("pill".to_string()),
            dock_side: Mutex::new("right".to_string()),
            snapped: Mutex::new(true),
            anchor_y_ratio: Mutex::new(0.5),
            custom_pos: Mutex::new(None),
            monitor: Mutex::new(None),
            pill_size: Mutex::new((PILL_WIDTH, PILL_HEIGHT)),
            ui_scale: Mutex::new(DEFAULT_UI_SCALE),
            pre_overlay_mode: Mutex::new("pill".to_string()),
            moved_tx: Mutex::new(None),
            last_programmatic_move_ms: AtomicU64::new(0),
        }
    }
}

/// The shared data directory (see `paths`). Resolved in `setup` before any window state is read.
fn resolve_data_dir() -> PathBuf {
    paths::resolved()
        .or_else(paths::env_override)
        .unwrap_or_else(|| std::env::temp_dir().join("dkg-mini"))
}

fn window_state_path() -> PathBuf {
    resolve_data_dir().join("window-state.json")
}

fn sanitize_anchor_y_ratio(ratio: f64) -> f64 {
    if ratio.is_finite() {
        ratio.clamp(0.0, 1.0)
    } else {
        0.5
    }
}

fn load_persisted_window_state() -> PersistedWindowState {
    let path = window_state_path();
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return PersistedWindowState::default();
    };
    let Ok(mut parsed) = serde_json::from_str::<PersistedWindowState>(&raw) else {
        return PersistedWindowState::default();
    };
    parsed.dock_side =
        normalize_dock_side(&parsed.dock_side).unwrap_or_else(|_| "right".to_string());
    parsed.anchor_y_ratio = sanitize_anchor_y_ratio(parsed.anchor_y_ratio);
    if parsed.snapped {
        parsed.custom_pos = None;
    }
    parsed
}

fn save_persisted_window_state(persisted: &PersistedWindowState) {
    let path = window_state_path();
    if let Some(parent) = path.parent() {
        if let Err(err) = std::fs::create_dir_all(parent) {
            eprintln!("[dkg-mini] failed to create data dir for window state: {err}");
            return;
        }
    }
    match serde_json::to_string_pretty(persisted) {
        Ok(json) => {
            if let Err(err) = std::fs::write(&path, json) {
                eprintln!("[dkg-mini] failed to persist window state: {err}");
            }
        }
        Err(err) => {
            eprintln!("[dkg-mini] failed to serialize window state: {err}");
        }
    }
}

fn snapshot_persisted_state(state: &AppState) -> PersistedWindowState {
    let dock_side = state
        .dock_side
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "right".to_string());
    let snapped = state.snapped.lock().map(|g| *g).unwrap_or(true);
    let anchor_y_ratio = state
        .anchor_y_ratio
        .lock()
        .map(|g| sanitize_anchor_y_ratio(*g))
        .unwrap_or(0.5);
    let custom_pos = state.custom_pos.lock().map(|g| *g).unwrap_or(None);
    let monitor = state.monitor.lock().ok().and_then(|g| g.clone());

    PersistedWindowState {
        dock_side,
        snapped,
        anchor_y_ratio,
        custom_pos,
        monitor,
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

/// Returns true for the transient fullscreen capture modes that restore a previous mode on exit.
fn is_overlay_mode(mode: &str) -> bool {
    matches!(mode, "capture_overlay" | "capture_picker")
}

/// Whether the startup background thread may still apply the initial (pill) window
/// placement. It waits up to 15 s for the daemon, by which time the UI may have
/// already shown the window or expanded it; applying the initial placement then
/// would clobber a visible / expanded window back to pill size, so skip it whenever
/// the window is already visible or the live mode is `"hidden"`.
fn should_apply_initial_window_placement(window_visible: bool, current_mode: &str) -> bool {
    !window_visible && current_mode != "hidden"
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

/// A monitor's name and work area `(x, y, width, height)` in physical pixels.
type MonitorArea = (Option<String>, (i32, i32, i32, i32));

/// Index of the monitor a window should be placed on: the one whose work area holds the
/// free position, else the saved monitor by name, else `None` (current or primary).
/// A free position on a monitor that is gone falls through to the primary, clamped.
fn pick_monitor(
    monitors: &[MonitorArea],
    custom_pos: Option<(i32, i32)>,
    saved_name: Option<&str>,
) -> Option<usize> {
    if let Some((x, y)) = custom_pos {
        return monitors
            .iter()
            .position(|(_, (mx, my, mw, mh))| x >= *mx && x < mx + mw && y >= *my && y < my + mh);
    }
    let name = saved_name?;
    monitors.iter().position(|(n, _)| n.as_deref() == Some(name))
}

/// The monitor to place the window on for `custom_pos` and the saved monitor name.
fn placement_monitor(
    window: &WebviewWindow,
    custom_pos: Option<(i32, i32)>,
    state: Option<&AppState>,
) -> Result<Option<tauri::Monitor>, String> {
    let saved = state.and_then(|s| s.monitor.lock().ok().and_then(|g| g.clone()));
    if custom_pos.is_some() || saved.is_some() {
        let monitors = window
            .available_monitors()
            .map_err(|e| format!("Failed to list monitors: {e}"))?;
        let rects: Vec<MonitorArea> = monitors
            .iter()
            .map(|m| {
                let wa = m.work_area();
                (
                    m.name().cloned(),
                    (wa.position.x, wa.position.y, wa.size.width as i32, wa.size.height as i32),
                )
            })
            .collect();
        if let Some(i) = pick_monitor(&rects, custom_pos, saved.as_deref()) {
            return Ok(monitors.into_iter().nth(i));
        }
        if custom_pos.is_some() {
            // Its monitor is gone: use the primary, never wherever the window happens to be.
            if let Some(primary) = window
                .primary_monitor()
                .map_err(|e| format!("Failed to query primary monitor: {e}"))?
            {
                return Ok(Some(primary));
            }
        }
    }
    active_monitor(window)
}

/// Remembers which monitor the window is on now, for the next start.
fn remember_monitor(window: &WebviewWindow, state: &AppState) {
    if let Ok(Some(m)) = window.current_monitor() {
        if let Ok(mut g) = state.monitor.lock() {
            *g = m.name().cloned();
        }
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

/// Where the pill sits on screen: dock edge, snap state, vertical anchor and an optional free position.
#[derive(Clone, Copy)]
struct DockPlacement<'a> {
    side: &'a str,
    snapped: bool,
    anchor_y_ratio: f64,
    custom_pos: Option<(i32, i32)>,
}

fn apply_window_geometry(
    window: &WebviewWindow,
    mode: &str,
    dock: DockPlacement<'_>,
    pill_size: (f64, f64),
    state: Option<&AppState>,
) -> Result<(), String> {
    let DockPlacement {
        side: dock_side,
        snapped,
        anchor_y_ratio,
        custom_pos,
    } = dock;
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
            stamp_programmatic_move(state);
            let pos_res = window
                .set_position(Position::Physical(PhysicalPosition::new(mon_pos.x, mon_pos.y)));
            stamp_programmatic_move(state);
            pos_res.map_err(|e| format!("Failed to position capture overlay: {e}"))?;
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
            let target_phys_w = ((900.0 * scale).round() as i32).min((wa_w - 24).max(640));
            let target_phys_h = ((680.0 * scale).round() as i32)
                .max((600.0 * scale).round() as i32)
                .min((wa_h - 24).max(600));
            let center_x = wa_x + ((wa_w - target_phys_w).max(0) / 2);
            let center_y = wa_y + ((wa_h - target_phys_h).max(0) / 2);
            window
                .set_size(Size::Physical(PhysicalSize::new(
                    target_phys_w as u32,
                    target_phys_h as u32,
                )))
                .map_err(|e| format!("Failed to size capture picker window: {e}"))?;
            stamp_programmatic_move(state);
            let pos_res = window
                .set_position(Position::Physical(PhysicalPosition::new(center_x, center_y)));
            stamp_programmatic_move(state);
            pos_res.map_err(|e| format!("Failed to position capture picker window: {e}"))?;
        }
        let _ = window.set_always_on_top(true);
        window
            .show()
            .map_err(|e| format!("Failed to show capture picker window: {e}"))?;
        let _ = window.set_focus();
        return Ok(());
    }

    let (mut target_w, mut target_h) = mode_logical_size(mode, pill_size);
    let free_pos = if snapped { None } else { custom_pos };
    let target_monitor = placement_monitor(window, free_pos, state)?;

    if mode == "expanded" {
        let ui_scale = state
            .and_then(|s| s.ui_scale.lock().ok().map(|g| *g))
            .unwrap_or(DEFAULT_UI_SCALE)
            .clamp(0.9, 1.35);
        target_w = (EXPANDED_WIDTH * ui_scale).round();
        target_h = (EXPANDED_HEIGHT * ui_scale).round();
        if let Some(monitor) = target_monitor.as_ref() {
            let scale = monitor.scale_factor().max(0.5);
            let wa = monitor.work_area();
            let max_w = ((wa.size.width as f64 / scale) * 0.90).floor().max(420.0);
            let max_h = ((wa.size.height as f64 / scale) * 0.90).floor().max(520.0);
            target_w = target_w.min(max_w);
            target_h = target_h.min(max_h);
        }
    }

    #[cfg(target_os = "linux")]
    {
        // GTK/X11 clamps non-resizable windows to >=200x200 and can keep stale 496x696 WM_NORMAL_HINTS
        // when shrinking (#188, #209). Unlock size hints around set_size, then re-lock at target size.
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(32.0, 32.0))));
        let _ = window.set_max_size(None::<Size>);
        let _ = window.set_resizable(true);
    }

    window
        .set_size(Size::Logical(LogicalSize::new(target_w, target_h)))
        .map_err(|e| format!("Failed to resize window: {e}"))?;

    #[cfg(target_os = "linux")]
    {
        let _ = window.set_min_size(Some(Size::Logical(LogicalSize::new(
            target_w.min(32.0),
            target_h.min(32.0),
        ))));
        let _ = window.set_max_size(Some(Size::Logical(LogicalSize::new(target_w, target_h))));
        let _ = window.set_resizable(false);
    }

    if let Some(monitor) = target_monitor {
        let scale = monitor.scale_factor();
        let phys_w = (target_w * scale).round() as i32;
        let phys_h = (target_h * scale).round() as i32;

        let (x, y) = match (!snapped, custom_pos) {
            (true, Some((cx, cy))) => clamp_to_work_area(cx, cy, phys_w, phys_h, &monitor),
            _ => {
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
                let ratio = sanitize_anchor_y_ratio(anchor_y_ratio);
                let anchored_y =
                    wa_y + (((wa_h - phys_h).max(0) as f64) * ratio).round() as i32;
                clamp_to_work_area(edge_x, anchored_y, phys_w, phys_h, &monitor)
            }
        };

        stamp_programmatic_move(state);
        let pos_res = window
            .set_position(Position::Physical(PhysicalPosition::new(x, y)));
        stamp_programmatic_move(state);
        pos_res.map_err(|e| format!("Failed to position window: {e}"))?;
    }

    let _ = window.set_always_on_top(true);
    window
        .show()
        .map_err(|e| format!("Failed to show window: {e}"))?;

    Ok(())
}

/// Resizes between the collapsed PocketBot pill and expanded sidecar panel (496x696),
/// preserving vertical anchor ratio and edge-snap state.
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
    let snapped = *state
        .snapped
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let anchor_y_ratio = *state
        .anchor_y_ratio
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let custom_pos = *state
        .custom_pos
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let pill_size = *state
        .pill_size
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;

    apply_window_geometry(
        &window,
        &mode,
        DockPlacement {
            side: &side,
            snapped,
            anchor_y_ratio,
            custom_pos,
        },
        pill_size,
        Some(&state),
    )
}

/// Switches window display mode between "expanded", "pill", "micro", "hidden", "capture_overlay", and "capture_picker".
/// Size and position are applied here, on the main thread, in call order. The returned
/// ticket goes to `wait_window_geometry`, which resolves once the window really has the new
/// size (#69).
#[tauri::command]
fn set_window_mode(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    mode: String,
    dock_side: Option<String>,
) -> Result<window_sync::ModeTicket, String> {
    let normalized_mode = normalize_window_mode(&mode)?;
    let normalized_side = match dock_side {
        Some(s) => Some(normalize_dock_side(&s)?),
        None => None,
    };

    let previous_mode = {
        let mut mode_guard = state
            .window_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        let previous = mode_guard.clone();
        *mode_guard = normalized_mode.clone();
        previous
    };

    // Snapshot the regular mode we are leaving so capture_overlay / capture_picker
    // always keep a clean restore target (mirrors the UI's preOverlayModeRef).
    if is_overlay_mode(&normalized_mode) {
        let mut pre_guard = state
            .pre_overlay_mode
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        let mut restore_target = pre_guard.clone();
        if is_overlay_mode(&restore_target) || normalize_window_mode(&restore_target).is_err() {
            // Never restore into an overlay or invalid mode; expand instead if state drifts.
            restore_target = "expanded".to_string();
        }
        if !is_overlay_mode(&previous_mode) {
            restore_target = previous_mode;
        }
        *pre_guard = restore_target;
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

    let snapped = *state
        .snapped
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let anchor_y_ratio = *state
        .anchor_y_ratio
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let custom_pos = *state
        .custom_pos
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let pill_size = *state
        .pill_size
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;

    window_sync::begin(&window, &normalized_mode, pill_size, || {
        apply_window_geometry(
            &window,
            &normalized_mode,
            DockPlacement {
                side: &active_side,
                snapped,
                anchor_y_ratio,
                custom_pos,
            },
            pill_size,
            Some(&state),
        )
    })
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
        let snapped = state.snapped.lock().map(|g| *g).unwrap_or(true);
        let anchor_y_ratio = state.anchor_y_ratio.lock().map(|g| *g).unwrap_or(0.5);
        let custom_pos = state.custom_pos.lock().map(|g| *g).unwrap_or(None);
        let prev_pos = window.outer_position().ok();

        window
            .set_size(Size::Logical(LogicalSize::new(clamped.0, clamped.1)))
            .map_err(|e| format!("Failed to resize window: {e}"))?;

        if let Some(monitor) = active_monitor(&window)? {
            let scale = monitor.scale_factor();
            let phys_w = (clamped.0 * scale).round() as i32;
            let phys_h = (clamped.1 * scale).round() as i32;

            let (next_x, next_y) = if snapped {
                let work_area = monitor.work_area();
                let wa_x = work_area.position.x;
                let wa_w = work_area.size.width as i32;
                let margin_x = (EDGE_MARGIN_LOGICAL * scale).round() as i32;
                let edge_x = if side == "left" {
                    wa_x + margin_x
                } else {
                    wa_x + wa_w - phys_w - margin_x
                };
                let prev_y = prev_pos
                    .map(|p| p.y)
                    .unwrap_or_else(|| {
                        let work_area = monitor.work_area();
                        let wa_y = work_area.position.y;
                        let wa_h = work_area.size.height as i32;
                        let ratio = sanitize_anchor_y_ratio(anchor_y_ratio);
                        wa_y + (((wa_h - phys_h).max(0) as f64) * ratio).round() as i32
                    });
                clamp_to_work_area(edge_x, prev_y, phys_w, phys_h, &monitor)
            } else {
                let (prev_x, prev_y) = prev_pos
                    .map(|p| (p.x, p.y))
                    .or(custom_pos)
                    .unwrap_or_else(|| {
                        let work_area = monitor.work_area();
                        let wa_x = work_area.position.x;
                        let wa_y = work_area.position.y;
                        let wa_w = work_area.size.width as i32;
                        let wa_h = work_area.size.height as i32;
                        let margin_x = (EDGE_MARGIN_LOGICAL * scale).round() as i32;
                        let edge_x = if side == "left" {
                            wa_x + margin_x
                        } else {
                            wa_x + wa_w - phys_w - margin_x
                        };
                        let ratio = sanitize_anchor_y_ratio(anchor_y_ratio);
                        let anchored_y =
                            wa_y + (((wa_h - phys_h).max(0) as f64) * ratio).round() as i32;
                        (edge_x, anchored_y)
                    });
                clamp_to_work_area(prev_x, prev_y, phys_w, phys_h, &monitor)
            };

            stamp_programmatic_move(Some(&state));
            let pos_res = window
                .set_position(Position::Physical(PhysicalPosition::new(next_x, next_y)));
            stamp_programmatic_move(Some(&state));
            pos_res.map_err(|e| format!("Failed to position window: {e}"))?;

            if !snapped {
                if let Ok(mut pos_guard) = state.custom_pos.lock() {
                    *pos_guard = Some((next_x, next_y));
                }
            }
        }

        let _ = window.set_always_on_top(true);
        let _ = window.show();
    }

    Ok(())
}

/// Docks the sidecar window to the active monitor's "right" or "left" work-area edge, preserving `anchor_y_ratio`.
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
        let mut snapped_guard = state
            .snapped
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *snapped_guard = true;
    }
    {
        let mut pos_guard = state
            .custom_pos
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pos_guard = None;
    }
    let anchor_y_ratio = *state
        .anchor_y_ratio
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let pill_size = *state
        .pill_size
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;

    save_persisted_window_state(&snapshot_persisted_state(&state));

    if mode != "hidden" && !is_overlay_mode(&mode) {
        apply_window_geometry(
            &window,
            &mode,
            DockPlacement {
                side: &normalized,
                snapped: true,
                anchor_y_ratio,
                custom_pos: None,
            },
            pill_size,
            Some(&state),
        )?;
    }

    Ok(())
}

fn perform_snap_after_drag(
    window: &WebviewWindow,
    state: &AppState,
) -> Result<WindowAnchorState, String> {
    let pos = window
        .outer_position()
        .map_err(|e| format!("Failed to get window position: {e}"))?;
    let size = window
        .outer_size()
        .map_err(|e| format!("Failed to get window size: {e}"))?;
    let monitor = active_monitor(window)?
        .ok_or_else(|| "No active monitor available".to_string())?;

    let scale = monitor.scale_factor();
    let work_area = monitor.work_area();
    let wa_x = work_area.position.x;
    let wa_y = work_area.position.y;
    let wa_w = work_area.size.width as i32;
    let wa_h = work_area.size.height as i32;
    let win_w = size.width as i32;

    let mode = state
        .window_mode
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?
        .clone();
    let prev_dock_side = state
        .dock_side
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?
        .clone();
    let pill_size = *state
        .pill_size
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;

    let (_, target_h) = mode_logical_size(&mode, pill_size);
    let expected_h = (target_h * scale).round() as i32;
    let anchor_y_ratio =
        ((pos.y - wa_y) as f64 / (wa_h - expected_h).max(1) as f64).clamp(0.0, 1.0);
    let center_x = pos.x + (win_w / 2);
    let wa_mid_x = wa_x + (wa_w / 2);

    let (next_dock_side, next_snapped, next_custom_pos) = if mode == "pill" || mode == "micro" {
        let side = if center_x < wa_mid_x {
            "left"
        } else {
            "right"
        };
        (side.to_string(), true, None)
    } else if mode == "expanded" {
        let dist_left = (pos.x - wa_x) as f64;
        let dist_right = ((wa_x + wa_w) - (pos.x + win_w)) as f64;
        let threshold = EXPANDED_SNAP_THRESHOLD_LOGICAL * scale;
        let snap_left =
            dist_left <= threshold || (prev_dock_side == "right" && center_x < wa_mid_x);
        let snap_right =
            dist_right <= threshold || (prev_dock_side == "left" && center_x >= wa_mid_x);

        if snap_left && snap_right {
            let side = if dist_left <= dist_right {
                "left"
            } else {
                "right"
            };
            (side.to_string(), true, None)
        } else if snap_left {
            ("left".to_string(), true, None)
        } else if snap_right {
            ("right".to_string(), true, None)
        } else {
            (prev_dock_side.clone(), false, Some((pos.x, pos.y)))
        }
    } else {
        (prev_dock_side.clone(), false, Some((pos.x, pos.y)))
    };

    {
        let mut side_guard = state
            .dock_side
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *side_guard = next_dock_side.clone();
    }
    {
        let mut snapped_guard = state
            .snapped
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *snapped_guard = next_snapped;
    }
    {
        let mut ratio_guard = state
            .anchor_y_ratio
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *ratio_guard = anchor_y_ratio;
    }
    {
        let mut pos_guard = state
            .custom_pos
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pos_guard = next_custom_pos;
    }

    remember_monitor(window, state);
    save_persisted_window_state(&snapshot_persisted_state(state));

    if next_dock_side != prev_dock_side {
        let _ = window
            .app_handle()
            .emit("dock-side-changed", next_dock_side.clone());
    }

    if next_snapped {
        stamp_programmatic_move(Some(state));
        apply_window_geometry(
            window,
            &mode,
            DockPlacement {
                side: &next_dock_side,
                snapped: true,
                anchor_y_ratio,
                custom_pos: None,
            },
            pill_size,
            Some(state),
        )?;
    }

    Ok(WindowAnchorState {
        dock_side: next_dock_side,
        snapped: next_snapped,
        anchor_y_ratio,
    })
}

/// Snaps the window to the nearest left/right edge after dragging (always for pill/micro, within threshold for expanded)
/// and persists the vertical `anchor_y_ratio` and dock state.
#[tauri::command]
fn snap_after_drag(
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
) -> Result<WindowAnchorState, String> {
    perform_snap_after_drag(&window, &state)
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

/// Moves the window to explicit physical coordinates (clamped to the active monitor work area) and persists `custom_pos` and `anchor_y_ratio`.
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
    let ((clamped_x, clamped_y), next_ratio) = if let Some(monitor) = active_monitor(&window)? {
        let scale = monitor.scale_factor();
        let phys_w = (target_w * scale).round() as i32;
        let phys_h = (target_h * scale).round() as i32;
        let clamped = clamp_to_work_area(x, y, phys_w, phys_h, &monitor);
        let work_area = monitor.work_area();
        let wa_y = work_area.position.y;
        let wa_h = work_area.size.height as i32;
        let ratio = ((clamped.1 - wa_y) as f64 / (wa_h - phys_h).max(1) as f64).clamp(0.0, 1.0);
        (clamped, Some(ratio))
    } else {
        ((x, y), None)
    };

    stamp_programmatic_move(Some(&state));
    let pos_res = window
        .set_position(Position::Physical(PhysicalPosition::new(
            clamped_x, clamped_y,
        )));
    stamp_programmatic_move(Some(&state));
    pos_res.map_err(|e| format!("Failed to set window position: {e}"))?;

    {
        let mut snapped_guard = state
            .snapped
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *snapped_guard = false;
    }
    {
        let mut pos_guard = state
            .custom_pos
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *pos_guard = Some((clamped_x, clamped_y));
    }
    if let Some(ratio) = next_ratio {
        let mut ratio_guard = state
            .anchor_y_ratio
            .lock()
            .map_err(|_| "State lock poisoned".to_string())?;
        *ratio_guard = ratio;
    }

    remember_monitor(&window, &state);
    save_persisted_window_state(&snapshot_persisted_state(&state));

    Ok(())
}

/// Returns whether the OS cursor is currently inside the window's outer bounds inflated by `padding_logical`.
#[tauri::command]
fn is_cursor_inside_window(
    window: WebviewWindow,
    padding_logical: Option<f64>,
) -> Result<bool, String> {
    // Wayland has no global cursor position (tao returns (0,0), so this always said
    // "outside"); the compositor's pointer focus is the truth there (#62).
    if let Some(inside) = session::wayland_pointer_inside(&window) {
        return Ok(inside);
    }
    let cursor = window
        .cursor_position()
        .map_err(|e| format!("Failed to get cursor position: {e}"))?;
    let pos = window
        .outer_position()
        .map_err(|e| format!("Failed to get window position: {e}"))?;
    let size = window
        .outer_size()
        .map_err(|e| format!("Failed to get window size: {e}"))?;
    let scale = active_monitor(&window)?
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    let pad = padding_logical
        .filter(|p| p.is_finite())
        .unwrap_or(8.0)
        .max(0.0)
        * scale;

    let min_x = (pos.x as f64) - pad;
    let min_y = (pos.y as f64) - pad;
    let max_x = (pos.x as f64) + (size.width as f64) + pad;
    let max_y = (pos.y as f64) + (size.height as f64) + pad;

    Ok(cursor.x >= min_x && cursor.x <= max_x && cursor.y >= min_y && cursor.y <= max_y)
}

fn is_allowed_external_url(url: &str) -> bool {
    if url.is_empty()
        || url.len() > 4096
        || url
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "\"`^<>|{}\\".contains(c))
    {
        return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    match parsed.scheme() {
        "https" => parsed.host_str().is_some(),
        "http" => matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")),
        _ => false,
    }
}

/// Opens an http(s) URL in the user's default system browser (validated; no shell involved).
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let url = url.trim().to_string();
    if !is_allowed_external_url(&url) {
        return Err(
            "URL not allowed: only https:// or local http://127.0.0.1 / http://localhost".to_string(),
        );
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url.as_str()])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("failed to open browser: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("failed to open browser: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("failed to open browser: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn get_autostart_enabled() -> Result<bool, String> {
    autostart::is_enabled()
}

#[tauri::command]
fn set_autostart_enabled(enabled: bool) -> Result<bool, String> {
    autostart::set_enabled(enabled)
}

const SILENT_TRAY_FILE: &str = "silent-tray";

fn read_silent_tray_pref(app: &tauri::AppHandle) -> bool {
    if std::env::args().any(|a| a == "--silent" || a == "--headless") {
        return true;
    }
    if matches!(
        std::env::var("DKG_MINI_SILENT_TRAY").ok().as_deref(),
        Some("1" | "true" | "TRUE" | "yes")
    ) {
        return true;
    }
    let path = paths::data_dir(app).join(SILENT_TRAY_FILE);
    matches!(
        std::fs::read_to_string(path).ok().as_deref().map(str::trim),
        Some("1" | "true")
    )
}

#[tauri::command]
fn get_silent_tray_mode(app: tauri::AppHandle) -> bool {
    read_silent_tray_pref(&app)
}

#[tauri::command]
fn set_silent_tray_mode(app: tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    let path = paths::data_dir(&app).join(SILENT_TRAY_FILE);
    if enabled {
        std::fs::write(&path, "1\n")
            .map_err(|e| format!("Failed to save silent tray preference: {e}"))?;
    } else if path.exists() {
        std::fs::remove_file(&path)
            .map_err(|e| format!("Failed to clear silent tray preference: {e}"))?;
    }
    Ok(enabled)
}

#[tauri::command]
fn set_ui_scale(app: tauri::AppHandle, scale: f64) -> Result<(), String> {
    let clamped = if scale.is_finite() {
        scale.clamp(0.9, 1.35)
    } else {
        DEFAULT_UI_SCALE
    };
    let state = app.state::<AppState>();
    if let Ok(mut g) = state.ui_scale.lock() {
        *g = clamped;
    }
    let current_mode = state
        .window_mode
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "pill".to_string());
    if current_mode == "expanded" {
        if let Some(window) = app.get_webview_window("main") {
            let dock_side = state
                .dock_side
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| "right".to_string());
            let snapped = state.snapped.lock().map(|g| *g).unwrap_or(true);
            let anchor_y_ratio = state.anchor_y_ratio.lock().map(|g| *g).unwrap_or(0.5);
            let custom_pos = state.custom_pos.lock().map(|g| *g).unwrap_or(None);
            let pill_size = state
                .pill_size
                .lock()
                .map(|g| *g)
                .unwrap_or((PILL_WIDTH, PILL_HEIGHT));
            let _ = apply_window_geometry(
                &window,
                &current_mode,
                DockPlacement {
                    side: &dock_side,
                    snapped,
                    anchor_y_ratio,
                    custom_pos,
                },
                pill_size,
                Some(&state),
            );
        }
    }
    Ok(())
}

/// Exits the desktop application cleanly.
#[tauri::command]
fn quit_app(app: tauri::AppHandle) -> Result<(), String> {
    app.exit(0);
    Ok(())
}

/// Returns the current dock side, snap state, and vertical anchor ratio.
#[tauri::command]
fn get_window_anchor_state(state: tauri::State<'_, AppState>) -> Result<WindowAnchorState, String> {
    let dock_side = state
        .dock_side
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?
        .clone();
    let snapped = *state
        .snapped
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;
    let anchor_y_ratio = *state
        .anchor_y_ratio
        .lock()
        .map_err(|_| "State lock poisoned".to_string())?;

    Ok(WindowAnchorState {
        dock_side,
        snapped,
        anchor_y_ratio: sanitize_anchor_y_ratio(anchor_y_ratio),
    })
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

/// `{ url, token }` of the bundled daemon once it is healthy (waits up to 20 s).
#[tauri::command]
async fn daemon_connection(
    supervisor: tauri::State<'_, daemon::Supervisor>,
) -> Result<daemon::Connection, String> {
    let supervisor = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        supervisor.wait_connection(std::time::Duration::from_secs(20))
    })
    .await
    .map_err(|e| format!("daemon_unavailable: {e}"))?
}

/// Current daemon lifecycle state (`starting`, `running`, `restarting`, `failed`, `stopped`).
#[tauri::command]
fn daemon_status(supervisor: tauri::State<'_, daemon::Supervisor>) -> daemon::Status {
    supervisor.status()
}

/// Writes plain text directly to the OS clipboard via `tauri-plugin-clipboard-manager`.
#[tauri::command]
fn write_clipboard_text(app: tauri::AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|e| format!("Failed to write clipboard text: {e}"))
}

/// Reserves a fresh `screenshot-<ms>[-n].png` in `dir` without replacing an existing file.
fn reserve_capture_file(dir: &std::path::Path) -> Result<(String, PathBuf), String> {
    let ts = now_epoch_ms();
    for n in 1..1000u32 {
        let file_name = if n == 1 {
            format!("screenshot-{ts}.png")
        } else {
            format!("screenshot-{ts}-{n}.png")
        };
        let path = dir.join(&file_name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(_) => return Ok((file_name, path)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Failed to create capture file: {e}")),
        }
    }
    Err("No free capture file name".to_string())
}

/// Takes a native screenshot of the window's monitor (or `region` of it, in
/// monitor fractions) and writes the PNG into Captures/.
///
/// Async, so Tauri runs it on its async runtime instead of the main thread;
/// the blocking OS capture runs in `spawn_blocking` (#60). Returns
/// `USE_WEBVIEW_CAPTURE` when this OS has no native backend or it failed, so
/// the UI can fall back to `getDisplayMedia`. With `keep_hidden` the window
/// stays hidden on success because the caller is about to change its mode.
#[tauri::command]
async fn capture_screen(
    window: WebviewWindow,
    region: Option<platform::capture::NormalizedRegion>,
    keep_hidden: Option<bool>,
) -> Result<CaptureScreenResult, String> {
    use platform::capture::{capture_png, region_to_rect, CaptureError, PhysRect};

    if !platform::capture::SUPPORTED {
        return Err("USE_WEBVIEW_CAPTURE".to_string());
    }
    let monitor = active_monitor(&window)?.ok_or_else(|| "USE_WEBVIEW_CAPTURE".to_string())?;
    let mon_rect = PhysRect {
        x: monitor.position().x,
        y: monitor.position().y,
        width: monitor.size().width,
        height: monitor.size().height,
    };
    let rect = region_to_rect(region.as_ref(), mon_rect);

    let dir = paths::captures_dir(window.app_handle());
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to prepare Captures directory: {e}"))?;
    let (file_name, out_path) = reserve_capture_file(&dir)?;

    let was_visible = window.is_visible().unwrap_or(true);
    if was_visible {
        let _ = window.hide();
    }
    let job_path = out_path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        // Give the compositor time to drop the hidden window from the screen.
        std::thread::sleep(std::time::Duration::from_millis(140));
        capture_png(rect, &job_path)
    })
    .await
    .map_err(|e| CaptureError::Failed(format!("capture task failed: {e}")))
    .and_then(|r| r);

    match result {
        Ok(()) => {
            if was_visible && !keep_hidden.unwrap_or(false) {
                let _ = window.show();
            }
            let size_bytes = std::fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
            Ok(CaptureScreenResult {
                file_name,
                width: rect.width,
                height: rect.height,
                size_bytes,
            })
        }
        Err(err) => {
            if was_visible {
                let _ = window.show();
            }
            let _ = std::fs::remove_file(&out_path);
            eprintln!("[dkg-mini] {err}");
            Err("USE_WEBVIEW_CAPTURE".to_string())
        }
    }
}

/// Opens the Captures folder, or reveals (selects, never opens) one entry inside it.
/// `path` is a name in Captures or an absolute path under it; anything else is refused.
/// Only the Captures folder itself is ever created.
#[tauri::command]
fn open_captures_folder(app: tauri::AppHandle, path: Option<String>) -> Result<String, String> {
    let captures = paths::captures_dir(&app);
    std::fs::create_dir_all(&captures)
        .map_err(|e| format!("Failed to create Captures directory: {e}"))?;
    match path.as_deref().map(str::trim).filter(|p| !p.is_empty()) {
        None => {
            platform::open_folder(&captures)?;
            Ok(captures.to_string_lossy().into_owned())
        }
        Some(raw) => {
            let target = paths::capture_target(&captures, raw)?;
            if target == captures {
                platform::open_folder(&target)?;
            } else {
                platform::reveal_item(&target)?;
            }
            Ok(target.to_string_lossy().into_owned())
        }
    }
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
        let snapped = state.snapped.lock().map(|g| *g).unwrap_or(true);
        let anchor_y_ratio = state.anchor_y_ratio.lock().map(|g| *g).unwrap_or(0.5);
        let custom_pos = state.custom_pos.lock().map(|g| *g).unwrap_or(None);
        let pill_size = state
            .pill_size
            .lock()
            .map(|g| *g)
            .unwrap_or((PILL_WIDTH, PILL_HEIGHT));

        if let Some(win) = app.get_webview_window("main") {
            // window-mode-changed goes out once the resize is applied, not before (#69).
            window_sync::shell_change(&win, &normalized, pill_size, || {
                apply_window_geometry(
                    &win,
                    &normalized,
                    DockPlacement {
                        side: &side,
                        snapped,
                        anchor_y_ratio,
                        custom_pos,
                    },
                    pill_size,
                    Some(&state),
                )
            });
            if normalized != "hidden" {
                let _ = win.set_focus();
            }
        } else {
            let _ = app.emit("window-mode-changed", normalized);
        }
    }
}

fn toggle_from_shell(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let current_mode = state
        .window_mode
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "pill".to_string());

    if is_overlay_mode(&current_mode) {
        let restore_target = state
            .pre_overlay_mode
            .lock()
            .ok()
            .map(|g| g.clone())
            .and_then(|candidate| normalize_window_mode(&candidate).ok())
            .filter(|mode| !is_overlay_mode(mode))
            .unwrap_or_else(|| "expanded".to_string());
        set_mode_from_shell(app, &restore_target);
        return;
    }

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
        if let Ok(mut snapped_guard) = state.snapped.lock() {
            *snapped_guard = true;
        }
        if let Ok(mut pos_guard) = state.custom_pos.lock() {
            *pos_guard = None;
        }
        let anchor_y_ratio = state.anchor_y_ratio.lock().map(|g| *g).unwrap_or(0.5);
        let pill_size = state
            .pill_size
            .lock()
            .map(|g| *g)
            .unwrap_or((PILL_WIDTH, PILL_HEIGHT));

        save_persisted_window_state(&snapshot_persisted_state(&state));

        if mode != "hidden" {
            if let Some(win) = app.get_webview_window("main") {
                let _ = apply_window_geometry(
                    &win,
                    &mode,
                    DockPlacement {
                        side: &normalized,
                        snapped: true,
                        anchor_y_ratio,
                        custom_pos: None,
                    },
                    pill_size,
                    Some(&state),
                );
            }
        }
        let _ = app.emit("dock-side-changed", normalized);
    }
}

/// Snaps after a user drag: waits until Moved events stop for 180 ms (and, on Windows,
/// the mouse button is up), then runs `perform_snap_after_drag` once. One thread for the
/// app's lifetime instead of one per Moved event (#68).
fn snap_worker(app: tauri::AppHandle, rx: std::sync::mpsc::Receiver<()>) {
    use std::sync::mpsc::RecvTimeoutError;
    use std::time::Duration;
    while rx.recv().is_ok() {
        loop {
            match rx.recv_timeout(Duration::from_millis(180)) {
                Ok(()) => continue,
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            #[cfg(target_os = "windows")]
            {
                #[link(name = "user32")]
                extern "system" {
                    fn GetAsyncKeyState(vKey: i32) -> i16;
                }
                // Still dragging with the left button down: wait (up to 15 s) for release.
                let mut waited = 0;
                while unsafe { GetAsyncKeyState(0x01) } < 0 && waited < 300 {
                    std::thread::sleep(Duration::from_millis(50));
                    waited += 1;
                }
            }
            match rx.recv_timeout(Duration::from_millis(40)) {
                Ok(()) => continue,
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        while rx.try_recv().is_ok() {}
        let state = app.state::<AppState>();
        if let Some(win) = app.get_webview_window("main") {
            if let Err(err) = perform_snap_after_drag(&win, &state) {
                eprintln!("[dkg-mini] snap after drag failed: {err}");
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must be the first plugin: a second launch focuses this instance and exits.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .manage(AppState::default())
        .manage(daemon::Supervisor::default())
        .manage(shortcut::State::default())
        .manage(window_sync::ModeSeq::default())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                // Only the one shortcut from `shortcut::apply` is ever registered.
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_from_shell(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            daemon_connection,
            daemon_status,
            shortcut::global_shortcut_status,
            shortcut::set_global_shortcut,
            window_sync::wait_window_geometry,
            open_external_url,
            set_panel_expanded,
            set_window_mode,
            set_pill_compact_size,
            set_dock_side,
            snap_after_drag,
            start_window_drag,
            set_window_position,
            get_window_position,
            is_cursor_inside_window,
            quit_app,
            get_window_anchor_state,
            hide_to_tray,
            read_clipboard_text,
            write_clipboard_text,
            capture_screen,
            open_captures_folder,
            notify_user,
            get_autostart_enabled,
            set_autostart_enabled,
            get_silent_tray_mode,
            set_silent_tray_mode,
            set_ui_scale
        ])
        .setup(move |app| {
            // One data dir for shell and daemon (migrates old locations once), then the daemon.
            let data_dir = paths::data_dir(app.handle());
            app.state::<daemon::Supervisor>()
                .start(app.handle(), data_dir);

            // Restore persisted dock side, snap state, and Y anchor ratio for the initial pill.
            let persisted = load_persisted_window_state();
            {
                let state = app.state::<AppState>();
                if let Ok(mut side_guard) = state.dock_side.lock() {
                    *side_guard = persisted.dock_side.clone();
                }
                if let Ok(mut snapped_guard) = state.snapped.lock() {
                    *snapped_guard = persisted.snapped;
                }
                if let Ok(mut ratio_guard) = state.anchor_y_ratio.lock() {
                    *ratio_guard = persisted.anchor_y_ratio;
                }
                if let Ok(mut pos_guard) = state.custom_pos.lock() {
                    *pos_guard = persisted.custom_pos;
                };
                if let Ok(mut monitor_guard) = state.monitor.lock() {
                    *monitor_guard = persisted.monitor.clone();
                }
                // One worker snaps after user drags; Moved events only wake it.
                let (tx, rx) = std::sync::mpsc::channel();
                if let Ok(mut g) = state.moved_tx.lock() {
                    *g = Some(tx);
                }
                let handle = app.handle().clone();
                std::thread::Builder::new()
                    .name("dkg-mini-snap".into())
                    .spawn(move || snap_worker(handle, rx))?;
            }
            // Show the pill once the daemon is healthy (or after 15 s, so a broken daemon
            // still gets a visible app that can report it).
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let _ = handle
                    .state::<daemon::Supervisor>()
                    .wait_connection(std::time::Duration::from_secs(15));
                let Some(main_win) = handle.get_webview_window("main") else {
                    return;
                };
                // While we waited for the daemon the UI may already have shown the
                // window or expanded it; never clobber that back to pill size.
                let already_visible = main_win.is_visible().unwrap_or(false);
                let state = handle.state::<AppState>();
                let current_mode = state
                    .window_mode
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_else(|_| "pill".to_string());
                // Silent / background-only tray mode (#240): keep daemon + MCP + sync running
                // without showing the floating edge pill until the user clicks the tray or shortcut.
                if read_silent_tray_pref(&handle) {
                    if let Ok(mut mode_guard) = state.window_mode.lock() {
                        *mode_guard = "hidden".to_string();
                    }
                    return;
                }
                if !should_apply_initial_window_placement(already_visible, &current_mode) {
                    return;
                }
                let dock_side = state
                    .dock_side
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_else(|_| persisted.dock_side.clone());
                let snapped = state
                    .snapped
                    .lock()
                    .map(|g| *g)
                    .unwrap_or(persisted.snapped);
                let anchor_y_ratio = state
                    .anchor_y_ratio
                    .lock()
                    .map(|g| *g)
                    .unwrap_or(persisted.anchor_y_ratio);
                let custom_pos = state
                    .custom_pos
                    .lock()
                    .map(|g| *g)
                    .unwrap_or(persisted.custom_pos);
                let pill_size = state
                    .pill_size
                    .lock()
                    .map(|g| *g)
                    .unwrap_or((PILL_WIDTH, PILL_HEIGHT));
                if let Err(err) = apply_window_geometry(
                    &main_win,
                    &current_mode,
                    DockPlacement {
                        side: &dock_side,
                        snapped,
                        anchor_y_ratio,
                        custom_pos,
                    },
                    pill_size,
                    Some(&state),
                ) {
                    eprintln!("[dkg-mini] initial window placement failed: {err}");
                }
                // The window starts hidden; never leave it that way because placement failed.
                let _ = main_win.show();
            });

            // Saved or default (Ctrl+Shift+Space) global shortcut, with fallback and a message.
            shortcut::init(app.handle());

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
            let shortcut_label = MenuItem::with_id(
                app,
                "shortcut_label",
                shortcut::label(shortcut::current(app.handle()).as_ref()),
                false,
                None::<&str>,
            )?;
            let shortcut_choices = shortcut::CHOICES
                .iter()
                .map(|choice| {
                    CheckMenuItem::with_id(
                        app,
                        format!("shortcut:{choice}"),
                        *choice,
                        true,
                        false,
                        None::<&str>,
                    )
                    .map(|item| (choice.to_string(), item))
                })
                .collect::<Result<Vec<_>, _>>()?;
            let shortcut_menu = Submenu::with_id(app, "shortcut", "Shortcut", true)?;
            shortcut_menu.append(&shortcut_label)?;
            shortcut_menu.append(&PredefinedMenuItem::separator(app)?)?;
            for (_, item) in &shortcut_choices {
                shortcut_menu.append(item)?;
            }
            shortcut::attach_tray(
                app.handle(),
                shortcut::TrayItems {
                    label: shortcut_label,
                    choices: shortcut_choices,
                },
            );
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
                    &shortcut_menu,
                    &sep_quit,
                    &quit_item,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("DKG Sidekick — Pocket Bot")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle_from_shell(app),
                    "micro" => set_mode_from_shell(app, "micro"),
                    "hide" => set_mode_from_shell(app, "hidden"),
                    "dock_right" => dock_from_tray(app, "right"),
                    "dock_left" => dock_from_tray(app, "left"),
                    "open_captures" => match open_captures_folder(app.clone(), None) {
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
                    id if id.starts_with("shortcut:") => {
                        if let Err(err) =
                            shortcut::set_global_shortcut(app.clone(), id["shortcut:".len()..].to_string())
                        {
                            eprintln!("[dkg-mini] {err}");
                        }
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
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Moved(_) = event {
                if window.label() != "main" {
                    return;
                }
                let app = window.app_handle();
                let state = app.state::<AppState>();
                if now_epoch_ms().saturating_sub(
                    state.last_programmatic_move_ms.load(Ordering::SeqCst),
                ) < 450
                {
                    return;
                }
                let mode = state
                    .window_mode
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                if matches!(
                    mode.as_str(),
                    "hidden" | "capture_overlay" | "capture_picker"
                ) {
                    return;
                }

                if let Ok(guard) = state.moved_tx.lock() {
                    if let Some(tx) = guard.as_ref() {
                        let _ = tx.send(());
                    }
                };
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building DKG Sidekick Tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // Stop the daemon before the process ends, so nothing is orphaned.
                app.state::<daemon::Supervisor>().stop();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{is_allowed_external_url, pick_monitor, should_apply_initial_window_placement};

    #[test]
    fn picks_the_monitor_that_holds_a_free_position() {
        let mons = [
            (Some("primary".to_string()), (0, 0, 1920, 1040)),
            (Some("right".to_string()), (1920, -200, 2560, 1400)),
        ];
        assert_eq!(pick_monitor(&mons, Some((2500, 300)), Some("primary")), Some(1));
        assert_eq!(pick_monitor(&mons, Some((100, 100)), None), Some(0));
        // Monitor 2 unplugged: no match, caller falls back to the primary and clamps.
        assert_eq!(pick_monitor(&mons[..1], Some((2500, 300)), None), None);
        // Docked (no free position): restore on the saved monitor by name.
        assert_eq!(pick_monitor(&mons, None, Some("right")), Some(1));
        assert_eq!(pick_monitor(&mons, None, Some("gone")), None);
        assert_eq!(pick_monitor(&mons, None, None), None);
    }

    #[test]
    fn allows_valid_https_and_local_http_urls() {
        assert!(is_allowed_external_url(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc"
        ));
        assert!(is_allowed_external_url(
            "http://127.0.0.1:43110/api/mail/oauth/callback"
        ));
        assert!(is_allowed_external_url("http://localhost:5173/"));
    }

    #[test]
    fn rejects_spoofed_hosts_userinfo_and_unsafe_schemes() {
        assert!(!is_allowed_external_url("http://localhost.evil.com"));
        assert!(!is_allowed_external_url("http://127.0.0.1.evil.com"));
        assert!(!is_allowed_external_url("http://localhost@evil.com/"));
        assert!(!is_allowed_external_url(
            "https://user:pass@accounts.google.com"
        ));
        assert!(!is_allowed_external_url("file:///C:/Windows/win.ini"));
        assert!(!is_allowed_external_url("javascript:alert(1)"));
        assert!(!is_allowed_external_url("http://example.com"));
    }

    #[test]
    fn initial_placement_skips_visible_or_hidden_window() {
        // Hidden window in a regular mode: the startup thread still places it.
        assert!(should_apply_initial_window_placement(false, "pill"));
        assert!(should_apply_initial_window_placement(false, "expanded"));
        assert!(should_apply_initial_window_placement(false, "micro"));
        // Explicitly hidden, or already visible: never clobber the live geometry.
        assert!(!should_apply_initial_window_placement(false, "hidden"));
        assert!(!should_apply_initial_window_placement(true, "pill"));
        assert!(!should_apply_initial_window_placement(true, "expanded"));
    }
}
