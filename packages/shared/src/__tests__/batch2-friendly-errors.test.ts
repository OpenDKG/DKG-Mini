import { describe, expect, it } from 'vitest';
import { friendlyAccountError, friendlyInviteCardError } from '../friendly-errors.js';

describe('friendly identity errors (#176)', () => {
  it('turns a damaged invite card into a next step', () => {
    expect(friendlyInviteCardError('Unexpected token g in JSON at position 0')).toBe(
      'This invite card is damaged. Ask for a new one.',
    );
    expect(friendlyInviteCardError('Invalid card')).toBe(
      'This invite card is damaged. Ask for a new one.',
    );
  });

  it('turns an unreachable account service into a plain message without the URL', () => {
    const msg = friendlyAccountError(
      'Failed to reach OpenDKG Auth service (https://auth.opendkg.org): fetch failed',
    );
    expect(msg).toBe(
      "Can't reach the account service right now. Check your internet connection, then try again.",
    );
    expect(msg).not.toMatch(/https?:\/\/|fetch failed/);
  });

  it('keeps a plain daemon message and hides JSON parse noise', () => {
    expect(friendlyAccountError('That @handle is taken')).toBe('That @handle is taken');
    expect(friendlyAccountError('Unexpected token < in JSON at position 0')).toBe(
      'Account creation failed. Try again in a moment.',
    );
  });
});
