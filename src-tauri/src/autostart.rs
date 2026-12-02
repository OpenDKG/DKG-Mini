// SPDX-License-Identifier: GPL-3.0-or-later
//! Cross-platform sign-in autostart support (#151, #234):
//! - Windows: HKCU\Software\Microsoft\Windows\CurrentVersion\Run ("DKG Sidekick")
//! - macOS:   ~/Library/LaunchAgents/org.opendkg.sidekick.plist
//! - Linux:   ~/.config/autostart/dkg-mini.desktop

#[cfg(any(target_os = "linux", target_os = "macos", test))]
use std::path::Path;

#[cfg(any(target_os = "linux", test))]
fn render_linux_desktop_entry(exe: &Path) -> String {
    let escaped = exe.display().to_string().replace('"', "\\\"");
    format!(
        "[Desktop Entry]\nType=Application\nVersion=1.0\nName=DKG Sidekick\nComment=OriginTrail DKG Sidekick Pocket Bot\nExec=\"{escaped}\"\nTerminal=false\nX-GNOME-Autostart-enabled=true\n"
    )
}

#[cfg(any(target_os = "macos", test))]
fn render_macos_launch_agent(exe: &Path) -> String {
    let escaped = exe
        .display()
        .to_string()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>org.opendkg.sidekick</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>{escaped}</string>\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n</dict>\n</plist>\n"
    )
}

#[cfg(target_os = "windows")]
pub fn is_enabled() -> Result<bool, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
            "/v",
            "DKG Sidekick",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Failed to query Windows autostart registry key: {e}"))?;
    Ok(out.status.success())
}

#[cfg(target_os = "windows")]
pub fn set_enabled(enabled: bool) -> Result<bool, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    if enabled {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Failed to resolve current executable path: {e}"))?;
        let quoted = format!("\"{}\"", exe.display());
        let out = std::process::Command::new("reg")
            .args([
                "add",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "DKG Sidekick",
                "/t",
                "REG_SZ",
                "/d",
                &quoted,
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed to enable Windows autostart: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "reg add failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        // Clean up any pre-rebrand "DKG Mini" Run key so it does not linger (#234).
        let _ = std::process::Command::new("reg")
            .args([
                "delete",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "DKG Mini",
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        Ok(true)
    } else {
        let out = std::process::Command::new("reg")
            .args([
                "delete",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "DKG Sidekick",
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("Failed to disable Windows autostart: {e}"))?;
        // Exit code 1 when the value is already absent is still disabled.
        let _ = out;
        let _ = std::process::Command::new("reg")
            .args([
                "delete",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                "/v",
                "DKG Mini",
                "/f",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        Ok(false)
    }
}

#[cfg(target_os = "linux")]
fn linux_desktop_path() -> Result<std::path::PathBuf, String> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".config")))
        .ok_or_else(|| "Unable to determine user config directory".to_string())?;
    Ok(base.join("autostart").join("dkg-mini.desktop"))
}

#[cfg(target_os = "linux")]
pub fn is_enabled() -> Result<bool, String> {
    Ok(linux_desktop_path()?.exists())
}

#[cfg(target_os = "linux")]
pub fn set_enabled(enabled: bool) -> Result<bool, String> {
    let path = linux_desktop_path()?;
    if enabled {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Failed to resolve current executable path: {e}"))?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create autostart directory: {e}"))?;
        }
        std::fs::write(&path, render_linux_desktop_entry(&exe))
            .map_err(|e| format!("Failed to write autostart desktop entry: {e}"))?;
        Ok(true)
    } else {
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|e| format!("Failed to remove autostart desktop entry: {e}"))?;
        }
        Ok(false)
    }
}

#[cfg(target_os = "macos")]
fn macos_plist_path() -> Result<std::path::PathBuf, String> {
    let home = std::env::var_os("HOME")
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "Unable to determine HOME directory".to_string())?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join("org.opendkg.sidekick.plist"))
}

#[cfg(target_os = "macos")]
fn macos_legacy_plist_path() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME").map(|h| {
        std::path::PathBuf::from(h)
            .join("Library")
            .join("LaunchAgents")
            .join("org.origintrail.dkgmini.plist")
    })
}

#[cfg(target_os = "macos")]
pub fn is_enabled() -> Result<bool, String> {
    Ok(macos_plist_path()?.exists())
}

#[cfg(target_os = "macos")]
pub fn set_enabled(enabled: bool) -> Result<bool, String> {
    let path = macos_plist_path()?;
    if enabled {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Failed to resolve current executable path: {e}"))?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create LaunchAgents directory: {e}"))?;
        }
        std::fs::write(&path, render_macos_launch_agent(&exe))
            .map_err(|e| format!("Failed to write LaunchAgent plist: {e}"))?;
        if let Some(legacy) = macos_legacy_plist_path() {
            let _ = std::fs::remove_file(legacy);
        }
        Ok(true)
    } else {
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|e| format!("Failed to remove LaunchAgent plist: {e}"))?;
        }
        if let Some(legacy) = macos_legacy_plist_path() {
            let _ = std::fs::remove_file(legacy);
        }
        Ok(false)
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub fn is_enabled() -> Result<bool, String> {
    Ok(false)
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub fn set_enabled(_enabled: bool) -> Result<bool, String> {
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn renders_valid_linux_desktop_entry() {
        let content = render_linux_desktop_entry(&PathBuf::from("/usr/bin/dkg-mini"));
        assert!(content.contains("[Desktop Entry]"));
        assert!(content.contains("Exec=\"/usr/bin/dkg-mini\""));
        assert!(content.contains("X-GNOME-Autostart-enabled=true"));
    }

    #[test]
    fn renders_valid_macos_launch_agent_plist() {
        let content = render_macos_launch_agent(&PathBuf::from(
            "/Applications/DKG Mini.app/Contents/MacOS/dkg-mini",
        ));
        assert!(content.contains("<string>org.opendkg.sidekick</string>"));
        assert!(content.contains("<string>/Applications/DKG Mini.app/Contents/MacOS/dkg-mini</string>"));
        assert!(content.contains("<key>RunAtLoad</key>"));
    }
}
