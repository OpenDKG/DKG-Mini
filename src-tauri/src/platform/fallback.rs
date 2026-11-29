// SPDX-License-Identifier: GPL-3.0-or-later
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

/// Reveals an item without opening it: `open -R` on macOS (never launches `.app` or
/// `.command`); on Linux the parent folder, since `xdg-open <file>` would open the file.
pub fn reveal_item(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(path)
            .spawn()
            .map_err(|e| format!("Failed to reveal item with open -R: {e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let parent = path
            .parent()
            .ok_or_else(|| format!("No parent folder for {}", path.display()))?;
        open_folder(parent)
    }
}
