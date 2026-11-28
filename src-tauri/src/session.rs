// SPDX-License-Identifier: GPL-3.0-or-later
//! What the desktop session lets the shell see.
//!
//! On Wayland a client cannot read the global cursor position (tao reports (0,0)) or its
//! own window position, and X11 key grabs only see X11 clients. The compositor still tells
//! GTK which surface has pointer focus, so "is the pointer over this window" stays
//! answerable there.

use tauri::WebviewWindow;

/// True when GTK runs on a Wayland display (not X11 or XWayland).
#[cfg(target_os = "linux")]
pub(crate) fn is_wayland() -> bool {
    use gtk::gdk::prelude::DisplayExtManual;
    gtk::gdk::Display::default().is_some_and(|d| d.backend().is_wayland())
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn is_wayland() -> bool {
    false
}

/// Whether the pointer is over `window`, from the compositor's pointer focus. `None` when
/// the session is not Wayland, so the caller compares cursor and window bounds instead.
/// GTK calls: main thread only (sync Tauri commands run there).
#[cfg(target_os = "linux")]
pub(crate) fn wayland_pointer_inside(window: &WebviewWindow) -> Option<bool> {
    use gtk::prelude::{DeviceExt, SeatExt, WidgetExt};
    if !is_wayland() {
        return None;
    }
    let ours = window.gtk_window().ok()?.window()?;
    let display = gtk::gdk::Display::default()?;
    let pointer = display.default_seat()?.pointer()?;
    let (under, _, _) = pointer.window_at_position();
    Some(under.is_some_and(|w| w.toplevel() == ours))
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn wayland_pointer_inside(_window: &WebviewWindow) -> Option<bool> {
    None
}
