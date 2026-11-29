// SPDX-License-Identifier: GPL-3.0-or-later
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Opens the target directory in Windows Explorer without flashing a console window.
pub fn open_folder(path: &Path) -> Result<(), String> {
    Command::new("explorer.exe")
        .arg(path)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Failed to open folder in Windows Explorer: {e}"))?;
    Ok(())
}

/// Selects the item in its folder in Windows Explorer (`/select,`) without opening it.
pub fn reveal_item(path: &Path) -> Result<(), String> {
    Command::new("explorer.exe")
        .arg(format!("/select,{}", path.to_string_lossy()))
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Failed to reveal item in Windows Explorer: {e}"))?;
    Ok(())
}
