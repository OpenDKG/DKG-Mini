// SPDX-License-Identifier: GPL-3.0-or-later
pub mod capture;

#[cfg(target_os = "windows")]
pub mod windows;

#[cfg(not(target_os = "windows"))]
pub mod fallback;

use std::path::Path;

/// Opens a directory in the host OS file manager.
pub fn open_folder(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        windows::open_folder(path)
    }
    #[cfg(not(target_os = "windows"))]
    {
        fallback::open_folder(path)
    }
}

/// Shows `path` selected in the OS file manager without opening or launching it.
pub fn reveal_item(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        windows::reveal_item(path)
    }
    #[cfg(not(target_os = "windows"))]
    {
        fallback::reveal_item(path)
    }
}
