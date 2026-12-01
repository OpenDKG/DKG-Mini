// SPDX-License-Identifier: GPL-3.0-or-later
//! The global show/hide shortcut (#67).
//!
//! Alt+Space is the window menu on Windows, GNOME, KDE and openbox, and PowerToys Run's
//! default, so it is never taken by default. The user's choice is kept in
//! `<data_dir>/shell-settings.json`. If the chosen combination is held by another app, the
//! next free one from `CHOICES` is used and the user is told so (desktop notification,
//! tray menu label, `global-shortcut-changed` event). Wayland gives X11 key grabs no
//! events from Wayland apps, so there the shortcut is reported as unavailable instead of
//! pretending to work.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::menu::{CheckMenuItem, MenuItem};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
use tauri_plugin_notification::NotificationExt;

pub(crate) const DEFAULT: &str = "Ctrl+Shift+Space";
pub(crate) const OFF: &str = "Off";
/// What the tray offers, in fallback order. Alt+Space is opt-in only and never a fallback.
pub(crate) const CHOICES: &[&str] = &[DEFAULT, "Ctrl+Alt+Space", "Alt+Shift+Space", "Alt+Space", OFF];
const FALLBACKS: &[&str] = &[DEFAULT, "Ctrl+Alt+Space", "Alt+Shift+Space"];
pub(crate) const EVENT: &str = "global-shortcut-changed";
const SETTINGS_FILE: &str = "shell-settings.json";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    /// The user's choice (`"Off"` allowed).
    pub requested: String,
    /// What is registered now, if anything.
    pub active: Option<String>,
    /// Text for the user when `active` differs from `requested` or nothing works.
    pub message: Option<String>,
    /// False on Wayland, where no global shortcut can be registered.
    pub supported: bool,
    pub choices: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    global_shortcut: Option<String>,
}

/// Tray items that mirror the status; filled in when the tray is built.
pub(crate) struct TrayItems {
    pub label: MenuItem<tauri::Wry>,
    pub choices: Vec<(String, CheckMenuItem<tauri::Wry>)>,
}

#[derive(Default)]
pub(crate) struct State {
    status: Mutex<Option<Status>>,
    pub tray: Mutex<Option<TrayItems>>,
}

fn settings_path() -> PathBuf {
    crate::resolve_data_dir().join(SETTINGS_FILE)
}

fn load_requested() -> String {
    std::fs::read_to_string(settings_path())
        .ok()
        .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
        .and_then(|s| s.global_shortcut)
        .filter(|s| s == OFF || parse(s).is_some())
        .unwrap_or_else(|| DEFAULT.to_string())
}

fn save_requested(requested: &str) {
    let path = settings_path();
    let mut settings = std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    settings["globalShortcut"] = serde_json::Value::String(requested.to_string());
    if let Ok(json) = serde_json::to_string_pretty(&settings) {
        if let Err(err) = std::fs::write(&path, json) {
            eprintln!("[dkg-mini] failed to save {SETTINGS_FILE}: {err}");
        }
    }
}

fn parse(accelerator: &str) -> Option<Shortcut> {
    accelerator.parse::<Shortcut>().ok()
}

/// Picks what to register: the request if `try_register` accepts it, else the first free
/// fallback. Pure, so the fallback rules are unit-tested without a desktop.
fn choose(
    requested: &str,
    supported: bool,
    mut try_register: impl FnMut(&str) -> Result<(), String>,
) -> Status {
    let base = |active: Option<String>, message: Option<String>| Status {
        requested: requested.to_string(),
        active,
        message,
        supported,
        choices: CHOICES.iter().map(|s| s.to_string()).collect(),
    };
    if !supported {
        return base(
            None,
            Some(
                "Global shortcuts are not available in this Wayland session. Open DKG Sidekick from its tray icon."
                    .to_string(),
            ),
        );
    }
    if requested == OFF {
        return base(None, None);
    }
    let first_err = match try_register(requested) {
        Ok(()) => return base(Some(requested.to_string()), None),
        Err(err) => err,
    };
    eprintln!("[dkg-mini] global shortcut {requested} not registered: {first_err}");
    for candidate in FALLBACKS.iter().filter(|c| **c != requested) {
        if try_register(candidate).is_ok() {
            return base(
                Some(candidate.to_string()),
                Some(format!(
                    "{requested} is used by another app, so DKG Sidekick uses {candidate}. Change it in the tray menu under Shortcut."
                )),
            );
        }
    }
    base(
        None,
        Some(format!(
            "{requested} and the other shortcuts are used by other apps. Open DKG Sidekick from its tray icon, or pick another shortcut in the tray menu."
        )),
    )
}

/// Registers the saved (or default) shortcut at startup.
pub(crate) fn init(app: &AppHandle) {
    apply(app, &load_requested());
}

/// Registers `requested`, falls back if needed, updates tray and UI, and tells the user
/// when the result is not what they asked for.
pub(crate) fn apply(app: &AppHandle, requested: &str) -> Status {
    let gs = app.global_shortcut();
    if let Err(err) = gs.unregister_all() {
        eprintln!("[dkg-mini] failed to clear global shortcuts: {err}");
    }
    let status = choose(requested, !crate::session::is_wayland(), |accel| {
        let shortcut = parse(accel).ok_or_else(|| format!("invalid shortcut {accel}"))?;
        gs.register(shortcut).map_err(|e| e.to_string())
    });

    let state = app.state::<State>();
    let previous = state
        .status
        .lock()
        .ok()
        .and_then(|mut g| g.replace(status.clone()));
    update_tray(&state, &status);
    let _ = app.emit(EVENT, &status);
    // A conflict is worth a notification; "unsupported on Wayland" is not, on every launch.
    if let Some(message) = status.message.as_ref().filter(|_| status.supported) {
        if previous.as_ref().and_then(|p| p.message.as_ref()) != Some(message) {
            eprintln!("[dkg-mini] {message}");
            if let Err(err) = app
                .notification()
                .builder()
                .title("DKG Sidekick shortcut")
                .body(message)
                .show()
            {
                eprintln!("[dkg-mini] desktop notification error: {err}");
            }
        }
    }
    status
}

/// Tray label for the current status.
pub(crate) fn label(status: Option<&Status>) -> String {
    match status {
        Some(Status { active: Some(a), .. }) => format!("Shortcut: {a}"),
        Some(Status { supported: false, .. }) => "Shortcut: not available on Wayland".to_string(),
        Some(Status { requested, .. }) if requested == OFF => "Shortcut: off".to_string(),
        Some(_) => "Shortcut: none free".to_string(),
        None => "Shortcut".to_string(),
    }
}

fn update_tray(state: &State, status: &Status) {
    if let Ok(guard) = state.tray.lock() {
        if let Some(items) = guard.as_ref() {
            let _ = items.label.set_text(label(Some(status)));
            for (choice, item) in &items.choices {
                let _ = item.set_checked(*choice == status.requested);
                let _ = item.set_enabled(status.supported);
            }
        }
    }
}

pub(crate) fn current(app: &AppHandle) -> Option<Status> {
    app.state::<State>().status.lock().ok().and_then(|g| g.clone())
}

/// Sets the tray items once the tray exists and syncs them with the status.
pub(crate) fn attach_tray(app: &AppHandle, items: TrayItems) {
    let state = app.state::<State>();
    if let Ok(mut guard) = state.tray.lock() {
        *guard = Some(items);
    }
    if let Some(status) = current(app) {
        update_tray(&state, &status);
    }
}

/// The active shortcut and any conflict message, for Settings.
#[tauri::command]
pub(crate) fn global_shortcut_status(app: AppHandle) -> Option<Status> {
    current(&app)
}

/// Changes and saves the shortcut (`"Off"` disables it). Returns the resulting status.
#[tauri::command]
pub(crate) fn set_global_shortcut(app: AppHandle, shortcut: String) -> Result<Status, String> {
    let requested = shortcut.trim();
    if requested != OFF && parse(requested).is_none() {
        return Err(format!("Not a valid shortcut: {requested}"));
    }
    save_requested(requested);
    Ok(apply(&app, requested))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_choice_parses() {
        for c in CHOICES.iter().filter(|c| **c != OFF) {
            assert!(parse(c).is_some(), "{c} must parse");
        }
        assert!(!FALLBACKS.contains(&"Alt+Space"), "Alt+Space is never a fallback");
        assert_eq!(DEFAULT, "Ctrl+Shift+Space");
    }

    #[test]
    fn uses_request_when_free() {
        let s = choose(DEFAULT, true, |_| Ok(()));
        assert_eq!(s.active.as_deref(), Some(DEFAULT));
        assert!(s.message.is_none());
    }

    #[test]
    fn falls_back_and_says_so_when_taken() {
        let s = choose("Alt+Space", true, |a| if a == "Alt+Space" { Err("taken".into()) } else { Ok(()) });
        assert_eq!(s.active.as_deref(), Some(DEFAULT));
        let msg = s.message.unwrap();
        assert!(msg.contains("Alt+Space") && msg.contains(DEFAULT), "{msg}");

        let s = choose(DEFAULT, true, |a| if a == DEFAULT { Err("taken".into()) } else { Ok(()) });
        assert_eq!(s.active.as_deref(), Some("Ctrl+Alt+Space"));
    }

    #[test]
    fn reports_when_nothing_is_free_or_supported() {
        let s = choose(DEFAULT, true, |_| Err("taken".into()));
        assert!(s.active.is_none() && s.message.is_some());
        assert_eq!(label(Some(&s)), "Shortcut: none free");

        let mut called = false;
        let s = choose(DEFAULT, false, |_| {
            called = true;
            Ok(())
        });
        assert!(!called, "never registers on Wayland");
        assert!(s.active.is_none() && !s.supported && s.message.is_some());
    }

    #[test]
    fn off_registers_nothing() {
        let s = choose(OFF, true, |_| panic!("must not register"));
        assert!(s.active.is_none() && s.message.is_none());
        assert_eq!(label(Some(&s)), "Shortcut: off");
    }
}
