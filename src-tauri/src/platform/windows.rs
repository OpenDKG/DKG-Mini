use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Opens the target directory (or selects the target file) in Windows Explorer without flashing a console window.
pub fn open_folder(path: &Path) -> Result<(), String> {
    let mut cmd = Command::new("explorer.exe");
    if path.is_file() {
        cmd.arg(format!("/select,{}", path.to_string_lossy()));
    } else {
        cmd.arg(path);
    }
    cmd.creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Failed to open folder in Windows Explorer: {e}"))?;
    Ok(())
}
