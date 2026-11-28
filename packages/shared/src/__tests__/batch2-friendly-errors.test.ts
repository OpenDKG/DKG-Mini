// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { decodeInviteCard } from '../identity.js';
import { NEUTRAL_ACCOUNT_ERROR, friendlyAccountError, friendlyInviteCardError } from '../friendly-errors.js';

function decodeError(input: string): string {
  try {
    decodeInviteCard(input);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected the card to be rejected');
}

describe('friendly identity errors (#176)', () => {
  it('says a damaged card is damaged', () => {
    expect(friendlyInviteCardError(decodeError('dkgmini://actor/garbage'))).toBe(
      'This invite card is damaged. Ask for a new one.',
    );
  });

  it('says text that is not a card is not a card', () => {
    expect(friendlyInviteCardError(decodeError('hello there'))).toBe(
      'This is not an invite card. Paste a link that starts with dkgmini://actor/.',
    );
  });

  it('turns an unreachable account service into a plain message without the URL', () => {
    const msg = friendlyAccountError(
      'Failed to reach OpenDKG Auth service (https://auth.opendkg.org): fetch failed',
    );
    expect(msg).toMatch(/^Can't reach the account service/);
    expect(msg).not.toMatch(/https?:\/\/|fetch failed/);
  });

  it('does not guess from words such as "JSON" or "network"', () => {
    expect(friendlyAccountError('Content-Type must be application/json')).toBe(NEUTRAL_ACCOUNT_ERROR);
    expect(friendlyAccountError('That network name is reserved')).toBe(NEUTRAL_ACCOUNT_ERROR);
  });

  it('keeps messages whose error code marks them as written for the user', () => {
    expect(friendlyAccountError('Invalid email address', 'INVALID_EMAIL')).toBe('Invalid email address');
  });
});
