// SPDX-License-Identifier: GPL-3.0-or-later
import { matchesExtraSecretRules } from './secret-patterns.js';

export type MicroToolKind = 'math' | 'conversion' | 'timezone' | 'command';

export type MicroToolCommand = 'open_captures' | 'clear_history' | 'hide_tray' | 'mini_dot' | 'toggle_focus';

export interface MicroToolResult {
  kind: MicroToolKind;
  title: string;
  value: string;
  detail?: string;
  command?: MicroToolCommand;
  commandArg?: string;
}

const SENSITIVE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk|pk)_(?:live|test|proj)_[A-Za-z0-9_-]{12,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/,
  /(?:password|passwd|passphrase|secret|api[_-]?key|token)\s*[:=]\s*\S{4,}/i,
];

/**
 * Filters out credentials, private keys, JWTs, and API tokens so clipboard history never leaks secrets.
 */
export function isSensitiveClipboardText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (SENSITIVE_PATTERNS.some((re) => re.test(trimmed))) return true;
  if (matchesExtraSecretRules(trimmed)) return true;
  // Single long unbroken high-entropy token (e.g. 40+ chars without whitespace or path/url cues)
  if (
    trimmed.length >= 40 &&
    !/\s/.test(trimmed) &&
    !/^https?:\/\//i.test(trimmed) &&
    !/^[a-z]:\\/i.test(trimmed) &&
    /[A-Za-z]/.test(trimmed) &&
    /[0-9]/.test(trimmed)
  ) {
    return true;
  }
  return false;
}

type Token =
  | { type: 'num'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: '+' | '-' | '*' | '/' | '%' | '^' }
  | { type: 'paren'; value: '(' | ')' }
  | { type: 'comma' };

function tokenizeMath(expr: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < expr.length && expr[i + 1] >= '0' && expr[i + 1] <= '9')) {
      let end = i + 1;
      let dotCount = ch === '.' ? 1 : 0;
      while (end < expr.length && ((expr[end] >= '0' && expr[end] <= '9') || expr[end] === '.')) {
        if (expr[end] === '.') dotCount += 1;
        if (dotCount > 1) return null;
        end += 1;
      }
      const num = Number(expr.slice(i, end));
      if (!Number.isFinite(num)) return null;
      tokens.push({ type: 'num', value: num });
      i = end;
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      let end = i + 1;
      while (end < expr.length && /[a-zA-Z0-9_]/.test(expr[end])) end += 1;
      tokens.push({ type: 'ident', value: expr.slice(i, end).toLowerCase() });
      i = end;
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: 'paren', value: ch });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' });
      i += 1;
      continue;
    }
    return null;
  }
  return tokens;
}

function evaluateMathTokens(tokens: Token[]): number | null {
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseExpr = (): number | null => parseAddSub();

  const parseAddSub = (): number | null => {
    let left = parseMulDiv();
    if (left === null) return null;
    while (true) {
      const tok = peek();
      if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
        consume();
        const right = parseMulDiv();
        if (right === null) return null;
        left = tok.value === '+' ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): number | null => {
    let left = parsePow();
    if (left === null) return null;
    while (true) {
      const tok = peek();
      if (tok?.type === 'op' && (tok.value === '*' || tok.value === '/' || tok.value === '%')) {
        consume();
        const right = parsePow();
        if (right === null) return null;
        if (tok.value === '*') left *= right;
        else if (tok.value === '/') {
          if (right === 0) return null;
          left /= right;
        } else {
          if (right === 0) return null;
          left %= right;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parsePow = (): number | null => {
    const base = parseUnary();
    if (base === null) return null;
    const tok = peek();
    if (tok?.type === 'op' && tok.value === '^') {
      consume();
      const exp = parsePow();
      if (exp === null) return null;
      return Math.pow(base, exp);
    }
    return base;
  };

  const parseUnary = (): number | null => {
    const tok = peek();
    if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
      consume();
      const val = parseUnary();
      if (val === null) return null;
      return tok.value === '-' ? -val : val;
    }
    return parsePrimary();
  };

  const parsePrimary = (): number | null => {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === 'num') {
      consume();
      return tok.value;
    }
    if (tok.type === 'paren' && tok.value === '(') {
      consume();
      const inner = parseExpr();
      const close = consume();
      if (inner === null || close?.type !== 'paren' || close.value !== ')') return null;
      return inner;
    }
    if (tok.type === 'ident') {
      consume();
      if (tok.value === 'pi') return Math.PI;
      if (tok.value === 'e') return Math.E;
      const open = peek();
      if (open?.type !== 'paren' || open.value !== '(') return null;
      consume();
      const args: number[] = [];
      if (peek()?.type !== 'paren') {
        while (true) {
          const arg = parseExpr();
          if (arg === null) return null;
          args.push(arg);
          if (peek()?.type === 'comma') {
            consume();
          } else {
            break;
          }
        }
      }
      const close = consume();
      if (close?.type !== 'paren' || close.value !== ')') return null;
      if (tok.value === 'sqrt' && args.length === 1 && args[0] >= 0) return Math.sqrt(args[0]);
      if (tok.value === 'abs' && args.length === 1) return Math.abs(args[0]);
      if (tok.value === 'round' && args.length === 1) return Math.round(args[0]);
      if (tok.value === 'floor' && args.length === 1) return Math.floor(args[0]);
      if (tok.value === 'ceil' && args.length === 1) return Math.ceil(args[0]);
      if (tok.value === 'min' && args.length >= 1) return Math.min(...args);
      if (tok.value === 'max' && args.length >= 1) return Math.max(...args);
      return null;
    }
    return null;
  };

  const result = parseExpr();
  if (result === null || pos !== tokens.length || !Number.isFinite(result)) return null;
  return result;
}

const EUR_RATES: Record<string, number> = {
  EUR: 1,
  RSD: 117.1,
  USD: 1.08,
  GBP: 0.85,
  CHF: 0.94,
  JPY: 164.5,
};

const LENGTH_TO_METERS: Record<string, number> = {
  m: 1,
  km: 1000,
  cm: 0.01,
  mm: 0.001,
  mi: 1609.344,
  ft: 0.3048,
  in: 0.0254,
};

const MASS_TO_KG: Record<string, number> = {
  kg: 1,
  g: 0.001,
  lb: 0.45359237,
  lbs: 0.45359237,
  oz: 0.0283495231,
};

const DATA_TO_MB: Record<string, number> = {
  kb: 1 / 1024,
  mb: 1,
  gb: 1024,
  tb: 1024 * 1024,
};

const TIMEZONE_MAP: Record<string, { zone: string; label: string }> = {
  utc: { zone: 'UTC', label: 'UTC' },
  gmt: { zone: 'UTC', label: 'GMT / UTC' },
  belgrade: { zone: 'Europe/Belgrade', label: 'Belgrade' },
  beograd: { zone: 'Europe/Belgrade', label: 'Belgrade' },
  london: { zone: 'Europe/London', label: 'London' },
  berlin: { zone: 'Europe/Berlin', label: 'Berlin' },
  paris: { zone: 'Europe/Paris', label: 'Paris' },
  'new york': { zone: 'America/New_York', label: 'New York' },
  nyc: { zone: 'America/New_York', label: 'New York' },
  sf: { zone: 'America/Los_Angeles', label: 'San Francisco' },
  'san francisco': { zone: 'America/Los_Angeles', label: 'San Francisco' },
  tokyo: { zone: 'Asia/Tokyo', label: 'Tokyo' },
  singapore: { zone: 'Asia/Singapore', label: 'Singapore' },
};

function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return Number(n.toFixed(4)).toString();
}

export function evaluateMicroTool(input: string): MicroToolResult | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 1. Slash commands
  if (trimmed.startsWith('/')) {
    const [cmdRaw, ...rest] = trimmed.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const arg = rest.join(' ').trim() || undefined;
    if (cmd === '/captures') {
      return {
        kind: 'command',
        title: 'Open Captures Folder',
        value: 'Open Captures',
        detail: 'Opens your Captures folder',
        command: 'open_captures',
      };
    }
    if (cmd === '/clear') {
      return {
        kind: 'command',
        title: 'Clear Chat History',
        value: arg ? `Clear ${arg}` : 'Clear active recipient',
        detail: 'Deletes stored messages/handoffs for target',
        command: 'clear_history',
        commandArg: arg,
      };
    }
    if (cmd === '/hide') {
      return {
        kind: 'command',
        title: 'Hide to System Tray',
        value: 'Hide Pocket Bot',
        detail: 'Restore anytime with Alt+Space or tray icon',
        command: 'hide_tray',
      };
    }
    if (cmd === '/mini') {
      return {
        kind: 'command',
        title: 'Minimize to Micro-Dot',
        value: 'Micro-Dot Mode',
        detail: 'Shrinks pill into subtle floating orb',
        command: 'mini_dot',
      };
    }
    if (cmd === '/focus') {
      return {
        kind: 'command',
        title: 'Toggle Focus / DND Mode',
        value: 'Focus Mode',
        detail: 'Mutes non-critical sounds and ambient alerts',
        command: 'toggle_focus',
      };
    }
    return null;
  }

  // 2. Timezone queries ("time in Tokyo", "time Belgrade")
  const tzMatch = trimmed.match(/^(?:time|clock|vreme)(?:\s+in|\s+u)?\s+([a-zA-Z\s]+)\??$/i);
  if (tzMatch) {
    const cityKey = tzMatch[1].trim().toLowerCase();
    const tz = TIMEZONE_MAP[cityKey];
    if (tz) {
      const formatted = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz.zone,
        hour: '2-digit',
        minute: '2-digit',
        weekday: 'short',
        day: '2-digit',
        month: 'short',
      }).format(new Date());
      return {
        kind: 'timezone',
        title: `${tz.label} Time`,
        value: formatted,
        detail: tz.zone,
      };
    }
  }

  // 3. Currency & Unit Conversions ("250 EUR in RSD", "72 F in C", "10 km to mi")
  const convMatch = trimmed.match(/^(-?\d+(?:\.\d+)?)\s*°?\s*([a-zA-Z]+)\s+(?:in|to|u)\s+°?\s*([a-zA-Z]+)$/i);
  if (convMatch) {
    const amount = Number(convMatch[1]);
    const fromRaw = convMatch[2];
    const toRaw = convMatch[3];
    const fromUpper = fromRaw.toUpperCase();
    const toUpper = toRaw.toUpperCase();
    const fromLower = fromRaw.toLowerCase();
    const toLower = toRaw.toLowerCase();

    if (EUR_RATES[fromUpper] && EUR_RATES[toUpper]) {
      const inEur = amount / EUR_RATES[fromUpper];
      const out = inEur * EUR_RATES[toUpper];
      return {
        kind: 'conversion',
        title: `${amount} ${fromUpper} → ${toUpper}`,
        value: `${out.toFixed(2)} ${toUpper}`,
        detail: 'Approx offline reference rate',
      };
    }

    if ((fromUpper === 'C' || fromUpper === 'F') && (toUpper === 'C' || toUpper === 'F') && fromUpper !== toUpper) {
      const out = fromUpper === 'C' ? (amount * 9) / 5 + 32 : ((amount - 32) * 5) / 9;
      return {
        kind: 'conversion',
        title: `${amount}°${fromUpper} → °${toUpper}`,
        value: `${formatNumber(out)}°${toUpper}`,
      };
    }

    if (LENGTH_TO_METERS[fromLower] && LENGTH_TO_METERS[toLower]) {
      const out = (amount * LENGTH_TO_METERS[fromLower]) / LENGTH_TO_METERS[toLower];
      return {
        kind: 'conversion',
        title: `${amount} ${fromLower} → ${toLower}`,
        value: `${formatNumber(out)} ${toLower}`,
      };
    }

    if (MASS_TO_KG[fromLower] && MASS_TO_KG[toLower]) {
      const out = (amount * MASS_TO_KG[fromLower]) / MASS_TO_KG[toLower];
      return {
        kind: 'conversion',
        title: `${amount} ${fromLower} → ${toLower}`,
        value: `${formatNumber(out)} ${toLower}`,
      };
    }

    if (DATA_TO_MB[fromLower] && DATA_TO_MB[toLower]) {
      const out = (amount * DATA_TO_MB[fromLower]) / DATA_TO_MB[toLower];
      return {
        kind: 'conversion',
        title: `${amount} ${fromUpper} → ${toUpper}`,
        value: `${formatNumber(out)} ${toUpper}`,
      };
    }
  }

  // 4. Safe local math evaluation (only triggers when expression contains an operator or math function)
  const cleanMath = trimmed.replace(/^=\s*/, '');
  const hasOperatorOrFunc =
    /[+\-*/%^()]/.test(cleanMath) || /\b(?:sqrt|abs|round|floor|ceil|min|max)\s*\(/i.test(cleanMath);
  if (hasOperatorOrFunc && /^[0-9a-zA-Z_.,+\-*/%^()\s]+$/.test(cleanMath)) {
    const tokens = tokenizeMath(cleanMath);
    if (tokens && tokens.length > 0) {
      const evaluated = evaluateMathTokens(tokens);
      if (evaluated !== null) {
        return {
          kind: 'math',
          title: 'Instant Math',
          value: formatNumber(evaluated),
          detail: `${cleanMath} = ${formatNumber(evaluated)}`,
        };
      }
    }
  }

  return null;
}
