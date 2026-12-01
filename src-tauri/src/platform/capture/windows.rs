// SPDX-License-Identifier: GPL-3.0-or-later
//! Windows backend: GDI `CopyFromScreen` via PowerShell `System.Drawing`.
//! Coordinates and the output path are passed as environment variables, never
//! interpolated into the script.

use super::{CaptureError, PhysRect};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const SCRIPT: &str = concat!(
    "$ErrorActionPreference = 'Stop'; ",
    "Add-Type -AssemblyName System.Drawing; ",
    "try { ",
    "$q = [char]34; ",
    "$sig = '[System.Runtime.InteropServices.DllImport(' + $q + 'user32.dll' + $q + ')] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr c); [System.Runtime.InteropServices.DllImport(' + $q + 'user32.dll' + $q + ')] public static extern bool SetProcessDPIAware();'; ",
    "$dpi = Add-Type -Name 'DkgDpi' -Namespace 'DkgCap' -PassThru -MemberDefinition $sig; ",
    "if (-not $dpi::SetProcessDpiAwarenessContext([System.IntPtr]::new(-4))) { [void]$dpi::SetProcessDPIAware() } ",
    "} catch { }; ",
    "$x = [int]$env:DKG_CAP_X; $y = [int]$env:DKG_CAP_Y; ",
    "$w = [int]$env:DKG_CAP_W; $h = [int]$env:DKG_CAP_H; ",
    "$bmp = New-Object System.Drawing.Bitmap($w, $h); ",
    "$g = [System.Drawing.Graphics]::FromImage($bmp); ",
    "try { $g.CopyFromScreen($x, $y, 0, 0, $bmp.Size); ",
    "$bmp.Save($env:DKG_CAP_OUT, [System.Drawing.Imaging.ImageFormat]::Png) } ",
    "finally { $g.Dispose(); $bmp.Dispose() }"
);

pub fn capture_png(rect: PhysRect, out: &Path) -> Result<(), CaptureError> {
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .creation_flags(CREATE_NO_WINDOW)
        .env("DKG_CAP_X", rect.x.to_string())
        .env("DKG_CAP_Y", rect.y.to_string())
        .env("DKG_CAP_W", rect.width.max(1).to_string())
        .env("DKG_CAP_H", rect.height.max(1).to_string())
        .env("DKG_CAP_OUT", out.as_os_str())
        .output()
        .map_err(|e| CaptureError::Failed(format!("could not start PowerShell: {e}")))?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(CaptureError::Failed(
            stderr.trim().chars().take(300).collect(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::SCRIPT;

    #[test]
    fn capture_script_enables_dpi_awareness_without_double_quotes() {
        assert!(SCRIPT.contains("SetProcessDpiAwarenessContext"));
        assert!(SCRIPT.contains("SetProcessDPIAware"));
        assert!(SCRIPT.contains("CopyFromScreen"));
        assert!(
            !SCRIPT.contains('"'),
            "PowerShell -Command script must not contain literal double quotes"
        );
    }
}
