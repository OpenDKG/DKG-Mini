// SPDX-License-Identifier: GPL-3.0-or-later
use std::ffi::OsString;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

/// Strips Windows verbatim prefixes (`\\?\` / `\\?\UNC\`) that Explorer's CLI rejects.
pub(crate) fn plain_windows_path(path: &Path) -> OsString {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        return OsString::from(format!(r"\\{unc}"));
    }
    if let Some(local) = raw.strip_prefix(r"\\?\") {
        return OsString::from(local);
    }
    path.as_os_str().to_os_string()
}

pub(crate) fn explorer_select_raw_arg(path: &Path) -> String {
    let plain = plain_windows_path(path).to_string_lossy().replace('"', "");
    format!("/select,\"{plain}\"")
}

/// Opens the target directory in Windows Explorer.
pub fn open_folder(path: &Path) -> Result<(), String> {
    Command::new("explorer.exe")
        .arg(plain_windows_path(path))
        .spawn()
        .map_err(|e| format!("Failed to open folder in Windows Explorer: {e}"))?;
    Ok(())
}

/// Selects the item in its folder in Windows Explorer (`/select,`) without opening it.
pub fn reveal_item(path: &Path) -> Result<(), String> {
    Command::new("explorer.exe")
        .raw_arg(explorer_select_raw_arg(path))
        .spawn()
        .map_err(|e| format!("Failed to reveal item in Windows Explorer: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_verbatim_prefix_and_quotes_select_arg_for_spaces() {
        let p = Path::new(r"\\?\C:\Users\John Doe\Captures\video 1.webm");
        assert_eq!(
            plain_windows_path(p),
            OsString::from(r"C:\Users\John Doe\Captures\video 1.webm")
        );
        assert_eq!(
            explorer_select_raw_arg(p),
            r#"/select,"C:\Users\John Doe\Captures\video 1.webm""#
        );

        let unc = Path::new(r"\\?\UNC\server\share\cap.png");
        assert_eq!(
            plain_windows_path(unc),
            OsString::from(r"\\server\share\cap.png")
        );
    }
}
