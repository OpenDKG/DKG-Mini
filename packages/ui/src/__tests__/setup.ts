// SPDX-License-Identifier: GPL-3.0-or-later
import { MotionGlobalConfig } from 'motion/react';

// The test DOM has no real animation engine: let motion jump straight to final values.
MotionGlobalConfig.skipAnimations = true;
