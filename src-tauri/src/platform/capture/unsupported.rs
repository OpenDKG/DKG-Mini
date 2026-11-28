// SPDX-License-Identifier: GPL-3.0-or-later
//! Placeholder for macOS and Linux until their native backends exist.

use super::{CaptureError, PhysRect};
use std::path::Path;

pub fn capture_png(_rect: PhysRect, _out: &Path) -> Result<(), CaptureError> {
    Err(CaptureError::Unsupported)
}
