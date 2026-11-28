// SPDX-License-Identifier: GPL-3.0-or-later
/** Extra clipboard secret rules (#23). Each rule has a matching and a non-matching test. */

const TOKEN_PATTERNS: RegExp[] = [
  /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/,
  /\bsk-(?:ant|or|proj)-[A-Za-z0-9_-]{10,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  // Environment-style assignments such as AWS_SECRET_ACCESS_KEY = value.
  /\b(?:[A-Z][A-Z0-9]*_)+(?:SECRET|KEY|TOKEN)(?:_[A-Z0-9]+)*\s*[:=]\s*["']?[^\s"']{8,}/,
  // Short bearer tokens; a digit is required so ordinary phrases pass.
  /\bBearer\s+(?=[A-Za-z._~+/=-]*\d)[A-Za-z0-9._~+/=-]{8,}/i,
];

// Words that are common in sentences and are not in the app's recovery word list.
const SENTENCE_WORDS = new Set([
  'the', 'and', 'for', 'are', 'was', 'with', 'but', 'not', 'has', 'had', 'were', 'been', 'they',
  'them', 'their', 'its', 'our',
]);
const MNEMONIC_LENGTHS = new Set([12, 15, 18, 21, 24]);

/** A recovery phrase by shape: 12-24 short lowercase words, none of them sentence filler. */
function looksLikeRecoveryPhrase(text: string): boolean {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((w) => !/^\d{1,2}[.)]?$/.test(w));
  if (!MNEMONIC_LENGTHS.has(words.length)) return false;
  return words.every((w) => /^[a-z]{3,8}$/.test(w) && !SENTENCE_WORDS.has(w));
}

/** Lines of base64 key material pasted without the BEGIN line. */
function looksLikeKeyBody(text: string): boolean {
  return text
    .split(/\r?\n/)
    .some((line) => {
      const v = line.trim();
      return /^[A-Za-z0-9+/]{60,}={0,2}$/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v);
    });
}

/** A 32-byte hex key that was split by spaces or line breaks. */
function looksLikeSplitHexKey(text: string): boolean {
  const runs = text.match(/\b(?:0x)?[0-9a-fA-F]{4,}(?:\s+[0-9a-fA-F]{4,})+\b/g) ?? [];
  return runs.some((run) => {
    const joined = run.replace(/^0x/i, '').replace(/\s+/g, '');
    return joined.length === 64 && /[a-fA-F]/.test(joined) && /\d/.test(joined);
  });
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Card numbers: 13-19 digits starting 2-6 that pass the Luhn check. "+" numbers are phones. */
function containsCardNumber(text: string): boolean {
  const runs = text.matchAll(/(?<![\w+])\d(?:[ -]?\d){12,18}(?!\w)/g);
  for (const match of runs) {
    const digits = match[0].replace(/[ -]/g, '');
    if (/^[2-6]/.test(digits) && passesLuhn(digits)) return true;
  }
  return false;
}

const CODE_AFTER_WORD =
  /(?<!\b(?:zip|postal|post|area|error|status|country)[ -])\b(?:code|otp|passcode|pin)\b[^\n\d]{0,20}(?<!\d)\d{3}[ -]?\d{3}(?!\d)/i;
const CODE_BEFORE_WORD = /(?<!\d)\d{6}(?!\d)[^\n\d]{0,30}\b(?:code|otp|passcode)\b/i;

export function matchesExtraSecretRules(text: string): boolean {
  return (
    TOKEN_PATTERNS.some((re) => re.test(text)) ||
    looksLikeRecoveryPhrase(text) ||
    looksLikeKeyBody(text) ||
    looksLikeSplitHexKey(text) ||
    containsCardNumber(text) ||
    CODE_AFTER_WORD.test(text) ||
    CODE_BEFORE_WORD.test(text)
  );
}
