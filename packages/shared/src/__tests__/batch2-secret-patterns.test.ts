// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { isSensitiveClipboardText } from '../microtools.js';

// All values are made up. They are assembled in pieces so that code scanners do not take them for real keys.
const fake = (...parts: string[]) => parts.join('');

describe('clipboard secret filter (#23)', () => {
  it.each([
    ['12-word recovery phrase', 'able acid aged also alto amid arch area army atom aunt auto'],
    ['numbered recovery phrase', '1. able 2. acid 3. aged 4. also 5. alto 6. amid 7. arch 8. area 9. army 10. atom 11. aunt 12. auto'],
    ['BIP39-style mnemonic', 'abandon ability able about above absent absorb abstract absurd abuse access accident'],
    ['Google API key', fake('AI', 'za', 'A1b2'.repeat(8), 'xyz')],
    ['restricted payment key', fake('rk_', 'live_', 'a1B2c3D4e5F6')],
    ['environment secret', fake('AWS_SECRET_', 'ACCESS_KEY = ', 'abcd1234EFGH5678ijkl')],
    ['PEM body without header', fake('MIIEvQIB', 'ADANBgkqhkiG9w0B'.repeat(4))],
    ['space-split hex key', `${'a1b2c3d4'.repeat(4)} ${'e5f6a7b8'.repeat(4)}`],
    ['short bearer token', fake('Bear', 'er ', 'ab12cd34ef')],
    ['card number', '4111 1111 1111 1111'],
    ['code next to "code"', 'Your verification code is 482913'],
    ['code before "OTP"', '482913 is your OTP'],
  ])('hides a %s', (_name, value) => {
    expect(isSensitiveClipboardText(value)).toBe(true);
  });

  it.each([
    ['12-word sentence', 'we will meet at the office after lunch to review our plan'],
    ['12 short words in a sentence', 'please send the final draft and notes before noon this coming friday'],
    ['phone number', '+381 64 123 4567'],
    ['long international phone number', '+44 20 7946 0958 1234'],
    ['order number', 'Order number 100234567891'],
    ['16-digit order number failing Luhn', 'Order 4111 1111 1111 1112'],
    ['zip code', 'zip code 110000'],
    ['bearer wording', 'the bearer instrument was signed'],
    ['plain key label', 'Key: remember to call tomorrow'],
    ['web link', 'https://example.org/docs/getting-started'],
    ['shopping list', 'milk bread eggs butter apples rice'],
  ])('keeps a %s', (_name, value) => {
    expect(isSensitiveClipboardText(value)).toBe(false);
  });
});
