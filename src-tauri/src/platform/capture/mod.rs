// SPDX-License-Identifier: GPL-3.0-or-later
//! Native screen capture, one backend per OS.
//!
//! A backend writes a PNG straight to disk; pixels never cross the IPC
//! boundary and the file is stored once (the daemon only references it).
//! Backends block, so callers must run them off the main thread.
//!
//! - Windows: GDI `CopyFromScreen` through PowerShell `System.Drawing`.
//! - macOS (ScreenCaptureKit) and Linux (xdg-desktop-portal Screenshot) are
//!   not built yet; they slot in as new files here. Until then `capture_png`
//!   returns `CaptureError::Unsupported` and the UI falls back to
//!   `getDisplayMedia`.

use serde::Deserialize;
use std::path::Path;

#[cfg(target_os = "windows")]
mod windows;

#[cfg(not(target_os = "windows"))]
mod unsupported;

/// Whether this build has a native capture backend.
pub const SUPPORTED: bool = cfg!(target_os = "windows");

/// A rectangle in virtual-desktop physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PhysRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// A selection in 0..1 fractions of the monitor the overlay covered.
/// Produced by `normalizeSelection` in `packages/ui/src/lib/capture.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct NormalizedRegion {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug)]
pub enum CaptureError {
    /// No backend on this OS yet.
    #[allow(dead_code)]
    Unsupported,
    Failed(String),
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CaptureError::Unsupported => write!(f, "native capture is not supported on this OS"),
            CaptureError::Failed(msg) => write!(f, "native capture failed: {msg}"),
        }
    }
}

fn clamp01(v: f64) -> f64 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// Maps a selection onto `monitor`. `None` means the whole monitor.
/// Same rounding and clamping as `regionToPixels` in the UI, so the native and
/// webview paths crop identically at any DPI and on monitors with a negative
/// origin.
pub fn region_to_rect(region: Option<&NormalizedRegion>, monitor: PhysRect) -> PhysRect {
    let Some(r) = region else {
        return monitor;
    };
    let fw = i64::from(monitor.width.max(1));
    let fh = i64::from(monitor.height.max(1));
    let x0 = clamp01(r.x);
    let y0 = clamp01(r.y);
    let x1 = clamp01(r.x + r.width.max(0.0));
    let y1 = clamp01(r.y + r.height.max(0.0));
    let x = ((x0 * fw as f64).round() as i64).clamp(0, fw - 1);
    let y = ((y0 * fh as f64).round() as i64).clamp(0, fh - 1);
    let right = ((x1 * fw as f64).round() as i64).max(x + 1).min(fw);
    let bottom = ((y1 * fh as f64).round() as i64).max(y + 1).min(fh);
    PhysRect {
        x: monitor.x + x as i32,
        y: monitor.y + y as i32,
        width: (right - x) as u32,
        height: (bottom - y) as u32,
    }
}

/// Writes a PNG of `rect` to `out`. Blocking.
pub fn capture_png(rect: PhysRect, out: &Path) -> Result<(), CaptureError> {
    #[cfg(target_os = "windows")]
    {
        windows::capture_png(rect, out)
    }
    #[cfg(not(target_os = "windows"))]
    {
        unsupported::capture_png(rect, out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MON_150: PhysRect = PhysRect {
        x: 0,
        y: 0,
        width: 2880,
        height: 1620,
    };

    #[test]
    fn whole_monitor_without_region() {
        assert_eq!(region_to_rect(None, MON_150), MON_150);
    }

    #[test]
    fn maps_fractions_at_150_percent() {
        // 192x108 CSS px at (960,540) on a 1920x1080 CSS overlay.
        let r = NormalizedRegion {
            x: 0.5,
            y: 0.5,
            width: 0.1,
            height: 0.1,
        };
        assert_eq!(
            region_to_rect(Some(&r), MON_150),
            PhysRect {
                x: 1440,
                y: 810,
                width: 288,
                height: 162
            }
        );
    }

    #[test]
    fn keeps_secondary_monitor_origin_including_negative() {
        let left = PhysRect {
            x: -2560,
            y: -200,
            width: 2560,
            height: 1440,
        };
        let r = NormalizedRegion {
            x: 0.25,
            y: 0.5,
            width: 0.25,
            height: 0.25,
        };
        assert_eq!(
            region_to_rect(Some(&r), left),
            PhysRect {
                x: -1920,
                y: 520,
                width: 640,
                height: 360
            }
        );
    }

    #[test]
    fn clamps_to_monitor_and_keeps_one_pixel() {
        let r = NormalizedRegion {
            x: 0.99,
            y: -0.5,
            width: 5.0,
            height: 0.0,
        };
        let px = region_to_rect(
            Some(&r),
            PhysRect {
                x: 10,
                y: 20,
                width: 100,
                height: 100,
            },
        );
        assert_eq!(
            px,
            PhysRect {
                x: 109,
                y: 20,
                width: 1,
                height: 1
            }
        );
        // A NaN start also makes the end NaN: the crop collapses to one safe pixel.
        let nan = NormalizedRegion {
            x: f64::NAN,
            y: 0.0,
            width: 0.5,
            height: 0.5,
        };
        assert_eq!(
            region_to_rect(
                Some(&nan),
                PhysRect {
                    x: 0,
                    y: 0,
                    width: 100,
                    height: 100
                }
            ),
            PhysRect {
                x: 0,
                y: 0,
                width: 1,
                height: 50
            }
        );
    }

    #[test]
    fn native_support_flag_matches_backend() {
        assert_eq!(SUPPORTED, cfg!(target_os = "windows"));
        if !SUPPORTED {
            let out = std::env::temp_dir().join("dkg-mini-capture-unsupported.png");
            assert!(matches!(
                capture_png(MON_150, &out),
                Err(CaptureError::Unsupported)
            ));
        }
    }
}
