/**
 * Plain-language text for identity screens (#176). The raw technical message stays in the
 * caller's details or console, not in the main text.
 */

const NETWORK_ERROR = /fetch failed|failed to reach|econnrefused|enotfound|etimedout|network/i;
const TECHNICAL_PARSE_ERROR = /unexpected token|is not valid json|json|position \d+/i;

/** Text for an invite card that cannot be read. */
export function friendlyInviteCardError(raw: string): string {
  if (!raw || TECHNICAL_PARSE_ERROR.test(raw) || /invalid|malformed|damaged/i.test(raw)) {
    return 'This invite card is damaged. Ask for a new one.';
  }
  return 'This invite card cannot be read. Ask for a new one.';
}

/** Text for a failed account creation. Unknown messages keep their own plain wording. */
export function friendlyAccountError(raw: string): string {
  if (NETWORK_ERROR.test(raw)) {
    return "Can't reach the account service right now. Check your internet connection, then try again.";
  }
  if (TECHNICAL_PARSE_ERROR.test(raw)) {
    return 'Account creation failed. Try again in a moment.';
  }
  return raw || 'Account creation failed. Try again in a moment.';
}
