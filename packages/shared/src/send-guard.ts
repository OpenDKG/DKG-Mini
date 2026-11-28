// SPDX-License-Identifier: GPL-3.0-or-later
import type { MicroToolResult } from './microtools.js';

/**
 * Whether the composer must refuse to send (#142). Only a slash command may pass a block:
 * instant results such as `2+2` would otherwise be sent as an ordinary message.
 */
export function isComposerSendBlocked(
  blockedHint: string | undefined,
  microTool: MicroToolResult | null | undefined,
): boolean {
  return Boolean(blockedHint) && microTool?.kind !== 'command';
}
