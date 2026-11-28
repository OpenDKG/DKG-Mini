// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Plain-language text for identity screens (#176). Only exact known messages and error codes are
 * mapped. The raw error stays reachable for the user under a Details expander.
 */

const INVITE_PREFIX_ERROR = /^Invalid invite card URI prefix\b/;
const SERVICE_UNREACHABLE = /^Failed to reach OpenDKG Auth service \(|^Failed to fetch$/;
// These codes carry messages that are already written for the user.
const USER_READABLE_CODES = new Set(['INVALID_HANDLE', 'INVALID_EMAIL']);

export const NEUTRAL_ACCOUNT_ERROR = 'Account creation did not finish. Open Details to see the reason.';

/** Text for an invite card that cannot be read. */
export function friendlyInviteCardError(raw: string): string {
  if (INVITE_PREFIX_ERROR.test(raw)) {
    return 'This is not an invite card. Paste a link that starts with dkgmini://actor/.';
  }
  return 'This invite card is damaged. Ask for a new one.';
}

/** Text for a failed account creation. */
export function friendlyAccountError(raw: string, code?: string): string {
  if (SERVICE_UNREACHABLE.test(raw)) {
    return "Can't reach the account service right now. Check your internet connection, then try again.";
  }
  if (code && USER_READABLE_CODES.has(code) && raw) return raw;
  return NEUTRAL_ACCOUNT_ERROR;
}
