use std::path::Path;
use std::process::Command;

/// Fallback folder opener for macOS (`open`) and Linux (`xdg-open`) for Phase 2 readiness.
pub fn open_folder(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let cmd = "open";
    #[cfg(not(target_os = "macos"))]
    let cmd = "xdg-open";

    Command::new(cmd)
        .arg(path)
        .spawn()
        .map_err(|e| format!("Failed to open folder with {cmd}: {e}"))?;
    Ok(())
}
