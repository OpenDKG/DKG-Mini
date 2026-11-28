// SPDX-License-Identifier: GPL-3.0-or-later
//! Tells the UI when a mode change has really reached the native window (#69).
//!
//! `set_window_mode` applies size and position on the main thread, in call order, and
//! returns a sequence number. `wait_window_geometry(seq)` resolves once the window has the
//! new size (on Linux that is GTK's configure event, not the request), settled at another
//! size, or after `TIMEOUT`. The UI mounts content for the new mode only then, so no frame
//! shows the panel in the pill-sized window or the pill in the panel-sized one.
//! Shell-started changes (tray, shortcut) emit `window-mode-changing` before the resize and
//! `window-mode-changed` plus `window-geometry-applied` after it.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{Emitter, Manager, WebviewWindow};

pub(crate) const EVENT_CHANGING: &str = "window-mode-changing";
pub(crate) const EVENT_APPLIED: &str = "window-geometry-applied";
const TIMEOUT: Duration = Duration::from_millis(400);
const POLL: Duration = Duration::from_millis(16);
/// Polls in a row at an unchanged non-target size that count as "settled elsewhere"
/// (a window manager that enforces a minimum size, #188).
const STABLE_POLLS: u32 = 3;

/// The latest mode change: a newer one supersedes older waits.
#[derive(Default)]
pub(crate) struct ModeSeq {
    seq: AtomicU64,
    pending: Mutex<Option<Pending>>,
}

#[derive(Clone)]
struct Pending {
    seq: u64,
    mode: String,
    target: Option<(u32, u32)>,
    before: (u32, u32),
}

impl ModeSeq {
    fn next(&self) -> u64 {
        self.seq.fetch_add(1, Ordering::SeqCst) + 1
    }
    fn current(&self) -> u64 {
        self.seq.load(Ordering::SeqCst)
    }
}

fn inner(window: &WebviewWindow) -> (u32, u32) {
    window
        .inner_size()
        .map(|s| (s.width, s.height))
        .unwrap_or_default()
}

/// Runs `apply` (main thread, in call order) as change number `seq` and remembers what to
/// wait for. Returns the ticket for `wait_window_geometry`.
pub(crate) fn begin<E>(
    window: &WebviewWindow,
    mode: &str,
    pill_size: (f64, f64),
    apply: impl FnOnce() -> Result<(), E>,
) -> Result<ModeTicket, E> {
    let seqs = window.state::<ModeSeq>();
    let seq = seqs.next();
    let before = inner(window);
    apply()?;
    let pending = Pending {
        seq,
        mode: mode.to_string(),
        target: target_size(window, mode, pill_size),
        before,
    };
    if let Ok(mut g) = seqs.pending.lock() {
        *g = Some(pending);
    }
    Ok(ModeTicket {
        mode: mode.to_string(),
        seq,
    })
}

/// The window as it is after a mode change. Width/height logical, x/y physical.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowGeometry {
    pub mode: String,
    pub width: f64,
    pub height: f64,
    pub x: i32,
    pub y: i32,
    pub scale_factor: f64,
    /// True when the window reached the requested size; false on timeout, when the window
    /// manager settled at another size, or when a newer change superseded this one.
    pub applied: bool,
    /// `"ui"` for `set_window_mode` calls, `"shell"` for tray and shortcut changes.
    pub source: &'static str,
    pub seq: u64,
}

/// What `set_window_mode` returns: pass `seq` to `wait_window_geometry`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModeTicket {
    pub mode: String,
    pub seq: u64,
}

#[derive(Debug, PartialEq)]
enum Poll {
    Done(bool),
    Wait,
}

/// One poll step: reached the target (±1 px), settled elsewhere, or keep waiting.
fn judge(target: Option<(u32, u32)>, before: (u32, u32), now: (u32, u32), stable: u32) -> Poll {
    let Some((tw, th)) = target else {
        return Poll::Done(true);
    };
    if now.0.abs_diff(tw) <= 1 && now.1.abs_diff(th) <= 1 {
        return Poll::Done(true);
    }
    if now != before && stable >= STABLE_POLLS {
        return Poll::Done(false);
    }
    Poll::Wait
}

fn read_back(
    window: &WebviewWindow,
    mode: &str,
    applied: bool,
    source: &'static str,
    seq: u64,
) -> WindowGeometry {
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window.inner_size().unwrap_or_default();
    let pos = window.outer_position().unwrap_or_default();
    WindowGeometry {
        mode: mode.to_string(),
        width: (size.width as f64 / scale).round(),
        height: (size.height as f64 / scale).round(),
        x: pos.x,
        y: pos.y,
        scale_factor: scale,
        applied,
        source,
        seq,
    }
}

/// Physical target size for `mode`, or `None` for modes with no fixed size to wait for.
fn target_size(window: &WebviewWindow, mode: &str, pill_size: (f64, f64)) -> Option<(u32, u32)> {
    if matches!(mode, "hidden" | "capture_overlay" | "capture_picker") {
        return None;
    }
    let (w, h) = crate::mode_logical_size(mode, pill_size);
    let scale = window.scale_factor().ok()?;
    Some(((w * scale).round() as u32, (h * scale).round() as u32))
}

/// Waits (off the main thread) until change `seq` reached the window, then emits
/// `window-geometry-applied` and returns the read-back geometry.
pub(crate) async fn settle(window: WebviewWindow, seq: u64, source: &'static str) -> WindowGeometry {
    let app = window.app_handle().clone();
    let pending = app
        .state::<ModeSeq>()
        .pending
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .filter(|p| p.seq == seq);
    let Some(Pending {
        mode, target, before, ..
    }) = pending
    else {
        return read_back(&window, "", false, source, seq);
    };
    let started = Instant::now();
    let mut last = before;
    let mut stable = 0;
    let applied = loop {
        if app.state::<ModeSeq>().current() != seq {
            // Superseded: the newer call reports. Do not emit for this one.
            return read_back(&window, &mode, false, source, seq);
        }
        let now = inner(&window);
        stable = if now == last { stable + 1 } else { 0 };
        last = now;
        match judge(target, before, now, stable) {
            Poll::Done(applied) => break applied,
            Poll::Wait if started.elapsed() >= TIMEOUT => break false,
            Poll::Wait => tokio::time::sleep(POLL).await,
        }
    };
    let geometry = read_back(&window, &mode, applied, source, seq);
    let _ = app.emit(EVENT_APPLIED, &geometry);
    geometry
}

/// Resolves when change `seq` from `set_window_mode` has reached the native window.
#[tauri::command]
pub(crate) async fn wait_window_geometry(
    window: WebviewWindow,
    seq: u64,
) -> Result<WindowGeometry, String> {
    Ok(settle(window, seq, "ui").await)
}

/// A mode change the shell starts itself (tray, shortcut): announce, apply, and emit
/// `window-mode-changed` only once the window has the new size.
pub(crate) fn shell_change(
    window: &WebviewWindow,
    mode: &str,
    pill_size: (f64, f64),
    apply: impl FnOnce() -> Result<(), String>,
) {
    let app = window.app_handle().clone();
    let _ = app.emit(EVENT_CHANGING, serde_json::json!({ "mode": mode }));
    match begin(window, mode, pill_size, apply) {
        Ok(ticket) => {
            let window = window.clone();
            tauri::async_runtime::spawn(async move {
                let geometry = settle(window, ticket.seq, "shell").await;
                if geometry.seq == app.state::<ModeSeq>().current() {
                    let _ = app.emit("window-mode-changed", ticket.mode);
                }
            });
        }
        Err(err) => {
            eprintln!("[dkg-mini] {mode} placement failed: {err}");
            let _ = app.emit("window-mode-changed", mode);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn done_when_target_reached_within_a_pixel() {
        assert_eq!(judge(Some((496, 696)), (76, 128), (497, 696), 0), Poll::Done(true));
        assert_eq!(judge(None, (76, 128), (76, 128), 0), Poll::Done(true));
    }

    #[test]
    fn waits_while_unchanged_then_settles_elsewhere_only_after_a_change() {
        // Not resized yet: keep waiting (the timeout ends it).
        assert_eq!(judge(Some((76, 128)), (496, 696), (496, 696), 10), Poll::Wait);
        // Resized, but the WM keeps a 200x200 minimum (#188): done once stable.
        assert_eq!(judge(Some((76, 128)), (496, 696), (200, 200), 1), Poll::Wait);
        assert_eq!(judge(Some((76, 128)), (496, 696), (200, 200), STABLE_POLLS), Poll::Done(false));
    }

    #[test]
    fn newer_change_supersedes() {
        let seqs = ModeSeq::default();
        let first = seqs.next();
        let second = seqs.next();
        assert!(second > first);
        assert_eq!(seqs.current(), second);
    }
}
