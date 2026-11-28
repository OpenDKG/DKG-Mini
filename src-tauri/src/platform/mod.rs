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
