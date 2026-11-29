// SPDX-License-Identifier: GPL-3.0-or-later
import crypto from 'node:crypto';
import {
  AgentRuntimeSchema,
  normalizeDueAt,
  ParseIntentResultSchema,
  StickyColorSchema,
  type AgentRuntime,
  type ChecklistStep,
  type ParseIntentRequest,
  type ParseIntentResult,
  type StickyColor,
  type WorkspaceMode,
} from '@dkg-mini/shared';
import type { AiProviderKind, DaemonConfig } from '../config.js';

export type FetchLike = typeof fetch;

export interface ParseIntentOptions {
  config: DaemonConfig;
  aiProviderOverride?: AiProviderKind;
  opencodeUrlOverride?: string;
  ollamaHostOverride?: string;
  ollamaModelOverride?: string;
  fetchFn?: FetchLike;
  opencodeCliRunner?: (prompt: string, timeoutMs: number) => Promise<string>;
  now?: Date;
}

const SYSTEM_PROMPT = `You are a workspace intent parser for a cozy sidecar assistant.
Convert the user's free-form message into a strict JSON object matching this shape:
{
  "mode": "note" | "sticky" | "reminder" | "plan" | "message" | "handoff",
  "title": "short concise title (max 100 chars)",
  "body": "full cleaned body text",
  "dueAt": "optional ISO-8601 timestamp if reminder or deadline",
  "recipientHandle": "optional @handle if addressed to someone or @team",
  "recipientKind": "optional 'self' | 'team' | 'human' | 'agent'",
  "targetAgent": "optional 'opencode' | 'antigravity' | 'claude-code' | 'ollama' | 'custom' | 'any'",
  "checklist": [{"id": "step_1", "text": "...", "done": false}],
  "stickyColor": "optional 'sun' | 'peach' | 'mint' | 'sky' | 'rose' | 'lavender'",
  "handoffInstructions": "optional detailed instructions if mode is handoff"
}
Return ONLY valid JSON, no markdown fences.`;

const AGENT_MENTION_RE = /@(?:[a-z0-9][a-z0-9._-]{1,31}\/[a-z0-9][a-z0-9._-]{1,31}|agent:[a-z0-9][a-z0-9._-]{1,31})/i;
const HUMAN_MENTION_RE = /@[a-z0-9][a-z0-9._-]{1,31}/i;
const STICKY_COLOR_TAG_RE = /#(sun|peach|mint|sky|rose|lavender)\b/i;

export function extractJsonObject(rawText: string): unknown {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Provider response did not contain a JSON object');
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

export function parseRelativeDueAt(text: string, now: Date): string | undefined {
  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\b/);
  if (isoMatch) {
    const parsed = new Date(isoMatch[1]);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  }

  const inSeconds = text.match(/\b(?:in|za)\s+(\d+)\s*(?:s|sec|secs|sek|sekundi|sekunde|second|seconds)\b/i);
  if (inSeconds) {
    const secs = Number.parseInt(inSeconds[1], 10);
    return new Date(now.getTime() + secs * 1_000).toISOString();
  }

  const inMinutes = text.match(/\b(?:in|za)\s+(\d+)\s*(?:m|min|mins|minut|minuta|minute|minutes)\b/i);
  if (inMinutes) {
    const mins = Number.parseInt(inMinutes[1], 10);
    return new Date(now.getTime() + mins * 60_000).toISOString();
  }

  const inHours = text.match(/\b(?:in|za)\s+(\d+)\s*(?:h|hr|hrs|sat|sata|sati|hour|hours)\b/i);
  if (inHours) {
    const hrs = Number.parseInt(inHours[1], 10);
    return new Date(now.getTime() + hrs * 3_600_000).toISOString();
  }

  const tomorrowMatch = text.match(
    /\b(?:tomorrow|sutra)(?:\s+(?:at|u))?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm|h)?\b/i,
  );
  if (tomorrowMatch) {
    let hour = Number.parseInt(tomorrowMatch[1], 10);
    const minute = tomorrowMatch[2] ? Number.parseInt(tomorrowMatch[2], 10) : 0;
    const meridiem = tomorrowMatch[3]?.toLowerCase();
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    const target = new Date(now);
    target.setDate(target.getDate() + 1);
    target.setHours(hour, minute, 0, 0);
    return target.toISOString();
  }

  if (/\b(?:tomorrow|sutra)\b/i.test(text)) {
    const target = new Date(now);
    target.setDate(target.getDate() + 1);
    target.setHours(9, 0, 0, 0);
    return target.toISOString();
  }

  const atTimeMatch = text.match(/\b(?:at|u)\s+(\d{1,2}):(\d{2})\s*(am|pm)?\b/i);
  if (atTimeMatch) {
    let hour = Number.parseInt(atTimeMatch[1], 10);
    const minute = Number.parseInt(atTimeMatch[2], 10);
    const meridiem = atTimeMatch[3]?.toLowerCase();
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    const target = new Date(now);
    target.setHours(hour, minute, 0, 0);
    if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return target.toISOString();
  }

  return undefined;
}

interface ExtractedChecklist {
  steps: ChecklistStep[];
  /** Set when the list was written on one line after a heading: the plan's title. */
  title?: string;
}

const PLAN_PREFIX_RE = /\b(?:plan|checklist|steps|to-?do)\s*:/i;

function newStep(text: string, done = false): ChecklistStep {
  return { id: `step_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`, text, done };
}

/** Drops list punctuation and the "..." that ends an example such as the composer's placeholder. */
function cleanStep(raw: string): string {
  return raw.trim().replace(/(?:\s*(?:\u2026|\.{2,}|[;,.]))+$/, '').trim();
}

function listTitle(heading: string): string {
  const cleaned = heading
    .replace(/^\/plan\b/i, '')
    .replace(/[\s:\-\u2013\u2014]+$/, '')
    .trim();
  if (!cleaned) return 'Checklist';
  const capitalized = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  return capitalized.length <= 96 ? capitalized : `${capitalized.slice(0, 93).trim()}...`;
}

/** "1. A 2. B 3. C" on one line. Only markers that count up from 1 split the text. */
function splitInlineNumbered(line: string): { heading: string; parts: string[] } | undefined {
  const marker = /(^|\s)(\d{1,2})[.)]\s+(?=\S)/g;
  const found: Array<{ start: number; end: number }> = [];
  for (let match = marker.exec(line); match; match = marker.exec(line)) {
    if (Number(match[2]) === found.length + 1) {
      found.push({ start: match.index + match[1].length, end: match.index + match[0].length });
    }
  }
  if (found.length < 2) return undefined;
  const parts = found
    .map((m, i) => cleanStep(line.slice(m.end, found[i + 1]?.start ?? line.length)))
    .filter(Boolean);
  return parts.length >= 2 ? { heading: line.slice(0, found[0].start).trim(), parts } : undefined;
}

function extractChecklist(text: string, preferredMode?: WorkspaceMode): ExtractedChecklist | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // One-line lists are read only when a plan is being written, so that ordinary notes
  // such as "Meeting: agreed; ship Friday" stay notes.
  const planIntent =
    preferredMode === 'plan' || /^\/plan\b/i.test(text) || PLAN_PREFIX_RE.test(text);

  if (lines.length === 1) {
    const numbered = splitInlineNumbered(lines[0]);
    if (numbered && (planIntent || numbered.heading === '')) {
      return { steps: numbered.parts.map((p) => newStep(p)), title: listTitle(numbered.heading) };
    }
  }

  const steps: ChecklistStep[] = [];
  for (const line of lines) {
    const bulletMatch = line.match(/^(?:[-*]\s*(?:\[([ xX])\]\s*)?|(\d+)[.)]\s+)(.+)$/);
    if (bulletMatch) {
      const done = (bulletMatch[1] ?? '').toLowerCase() === 'x';
      const stepText = bulletMatch[3].trim();
      if (stepText) steps.push(newStep(stepText, done));
    }
  }

  if (steps.length > 0) return { steps };

  const afterPrefix = text.match(/^(.*?(?:plan|checklist|steps))\s*:\s*(.+)$/i);
  if (afterPrefix) {
    const parts = afterPrefix[2]
      .split(/[;,]/)
      .map(cleanStep)
      .filter((s) => s.length > 1);
    if (parts.length >= 2) {
      return {
        steps: parts.map((p) => newStep(p)),
        ...(lines.length === 1 ? { title: listTitle(afterPrefix[1]) } : {}),
      };
    }
  }

  if (planIntent && lines.length === 1) {
    // "Release: tag; build; publish", or just "tag; build; publish". Commas stay inside steps.
    const titled = lines[0].match(/^([^;]*?):\s+(.+)$/);
    const list = titled ? titled[2] : lines[0].replace(/^\/plan\b/i, '');
    const parts = list.split(';').map(cleanStep).filter(Boolean);
    if (parts.length >= 2) {
      return { steps: parts.map((p) => newStep(p)), title: listTitle(titled ? titled[1] : '') };
    }
  }

  return undefined;
}

function detectTargetAgentRuntime(text: string, handle?: string): AgentRuntime | undefined {
  const combined = `${handle ?? ''} ${text}`.toLowerCase();
  if (combined.includes('opencode')) return 'opencode';
  if (combined.includes('antigravity')) return 'antigravity';
  if (combined.includes('claude-code') || combined.includes('claude code')) return 'claude-code';
  if (combined.includes('ollama')) return 'ollama';
  return undefined;
}

function deriveTitle(text: string): string {
  const firstLine = text.split(/\r?\n/)[0]?.trim() || text.trim();
  const cleaned = firstLine
    .replace(/^\/(?:note|sticky|remind|reminder|plan|msg|message|mail|handoff)\s+/i, '')
    .trim();
  if (cleaned.length <= 96) return cleaned || 'Untitled';
  return `${cleaned.slice(0, 93).trim()}...`;
}

export function deriveReminderTitle(text: string): string {
  const firstLine = text.split(/\r?\n/)[0]?.trim() || text.trim();
  let cleaned = firstLine
    .replace(/^\/(?:remind|reminder)\s+/i, '')
    .replace(
      /^(?:please\s+)?(?:remind\s+me|set\s+a?\s*reminder|reminder\s+for|reminder|podseti\s+me|podsetnik\s+za|podsetnik)\b[\s:,-]*/i,
      '',
    )
    .trim();

  const timePatterns: RegExp[] = [
    /\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi,
    /\b(?:in|za)\s+\d+\s*(?:s|sec|secs|sek|sekundi|sekunde|second|seconds|m|min|mins|minut|minuta|minute|minutes|h|hr|hrs|sat|sata|sati|hour|hours)\b/gi,
    /\b(?:tomorrow|sutra)(?:\s+(?:at|u)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm|h)?)?\b/gi,
    /\b(?:at|u)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm|h)\b/gi,
    /\b(?:at|u)\s+\d{1,2}:\d{2}\b/gi,
  ];
  for (const re of timePatterns) {
    cleaned = cleaned.replace(re, ' ');
  }

  cleaned = cleaned
    .trim()
    .replace(/^(?:to|that|about|da|za)\b[\s:,-]*/i, '')
    .replace(/[\s:,-]+(?:to|about|at|in|za|u)$/i, '')
    .replace(/^[\s:,-]+|[\s:,-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return deriveTitle(text);
  }
  const capitalized = cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  if (capitalized.length <= 96) return capitalized;
  return `${capitalized.slice(0, 93).trim()}...`;
}

export function parseIntentHeuristic(
  request: ParseIntentRequest,
  now: Date = new Date(),
): ParseIntentResult {
  const text = request.text.trim();
  const lower = text.toLowerCase();

  let recipientHandle = request.recipient?.handle;
  let recipientKind = request.recipient?.kind;

  if (!recipientHandle) {
    const agentMatch = text.match(AGENT_MENTION_RE);
    if (agentMatch) {
      recipientHandle = agentMatch[0].toLowerCase();
      recipientKind = 'agent';
    } else {
      const humanMatch = text.match(HUMAN_MENTION_RE);
      if (humanMatch) {
        const mention = humanMatch[0].toLowerCase();
        if (mention === '@team') {
          recipientHandle = '@team';
          recipientKind = 'team';
        } else {
          recipientHandle = mention;
          recipientKind = 'human';
        }
      }
    }
  }

  const dueAt = parseRelativeDueAt(text, now);
  const extracted = extractChecklist(text, request.preferredMode);
  const checklist = extracted?.steps;
  const colorMatch = text.match(STICKY_COLOR_TAG_RE);
  const stickyColor: StickyColor | undefined = colorMatch
    ? StickyColorSchema.parse(colorMatch[1].toLowerCase())
    : undefined;

  const targetAgent = detectTargetAgentRuntime(text, recipientHandle);

  const hasExplicitCommand = (cmd: string) =>
    lower.startsWith(`/${cmd} `) || lower === `/${cmd}`;

  let mode: WorkspaceMode = request.preferredMode ?? 'note';

  if (
    hasExplicitCommand('handoff') ||
    /\b(?:handoff|delegate|assign to agent)\b/i.test(text) ||
    (recipientKind === 'agent' &&
      /\b(?:fix|implement|write|add|run|test|refactor|review|build|check|debug)\b/i.test(text))
  ) {
    mode = 'handoff';
  } else if (
    hasExplicitCommand('remind') ||
    hasExplicitCommand('reminder') ||
    /\b(?:remind|reminder|podseti|alarm|don't forget)\b/i.test(text) ||
    (dueAt !== undefined && !request.preferredMode)
  ) {
    mode = 'reminder';
  } else if (
    hasExplicitCommand('plan') ||
    checklist !== undefined ||
    /\b(?:plan:|checklist:|roadmap:|milestones:)\b/i.test(text)
  ) {
    mode = 'plan';
  } else if (
    hasExplicitCommand('sticky') ||
    stickyColor !== undefined ||
    /\b(?:sticky|pinboard|pin this)\b/i.test(text)
  ) {
    mode = 'sticky';
  } else if (
    hasExplicitCommand('msg') ||
    hasExplicitCommand('message') ||
    hasExplicitCommand('mail') ||
    /\b(?:send|mail|message|dm|tell)\b/i.test(text) ||
    (recipientKind === 'human' && !request.preferredMode) ||
    (recipientKind === 'team' && !request.preferredMode)
  ) {
    mode = 'message';
  }

  const resolvedTargetAgent =
    mode === 'handoff' ? (targetAgent ?? AgentRuntimeSchema.parse('opencode')) : targetAgent;

  return ParseIntentResultSchema.parse({
    mode,
    title:
      (mode === 'plan' ? extracted?.title : undefined) ??
      (mode === 'reminder' ? deriveReminderTitle(text) : deriveTitle(text)),
    body: text,
    ...(dueAt ? { dueAt } : {}),
    ...(recipientHandle ? { recipientHandle } : {}),
    ...(recipientKind ? { recipientKind } : {}),
    ...(resolvedTargetAgent ? { targetAgent: resolvedTargetAgent } : {}),
    ...(checklist ? { checklist } : {}),
    ...(mode === 'sticky' ? { stickyColor: stickyColor ?? 'sun' } : {}),
    ...(mode === 'handoff' ? { handoffInstructions: text } : {}),
    providerUsed: 'heuristic',
  });
}

async function callOpenCodeParser(
  request: ParseIntentRequest,
  opencodeUrl: string,
  fetchFn: FetchLike,
): Promise<ParseIntentResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const sessionRes = await fetchFn(`${opencodeUrl}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'dkg-mini-intent-parse' }),
      signal: controller.signal,
    });
    if (!sessionRes.ok) {
      throw new Error(`OpenCode session failed with HTTP ${sessionRes.status}`);
    }
    const sessionData = (await sessionRes.json()) as { id?: string };
    if (!sessionData.id) {
      throw new Error('OpenCode session response missing id');
    }

    const prompt = `${SYSTEM_PROMPT}\n\nPreferred mode: ${request.preferredMode ?? 'auto'}\nInput: ${request.text}`;
    const msgRes = await fetchFn(`${opencodeUrl}/session/${sessionData.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parts: [{ type: 'text', text: prompt }],
      }),
      signal: controller.signal,
    });
    if (!msgRes.ok) {
      throw new Error(`OpenCode message failed with HTTP ${msgRes.status}`);
    }
    const msgData = (await msgRes.json()) as {
      parts?: Array<{ type?: string; text?: string }>;
      content?: string;
    };
    const rawText =
      msgData.parts?.map((p) => p.text ?? '').join('\n').trim() || msgData.content || '';
    const parsed = extractJsonObject(rawText) as Record<string, unknown>;
    return ParseIntentResultSchema.parse({
      ...parsed,
      providerUsed: 'opencode',
    });
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenRouterParser(
  request: ParseIntentRequest,
  apiKey: string,
  fetchFn: FetchLike,
): Promise<ParseIntentResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetchFn('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'openai/gpt-4o-mini',
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: `Preferred mode: ${request.preferredMode ?? 'auto'}\nInput: ${request.text}`,
          },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`);
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const rawText = data.choices?.[0]?.message?.content ?? '';
    const parsed = extractJsonObject(rawText) as Record<string, unknown>;
    return ParseIntentResultSchema.parse({ ...parsed, providerUsed: 'openrouter' });
  } finally {
    clearTimeout(timer);
  }
}

async function callAnthropicParser(
  request: ParseIntentRequest,
  apiKey: string,
  fetchFn: FetchLike,
): Promise<ParseIntentResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetchFn('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-3-5-haiku-latest',
        max_tokens: 600,
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: `Preferred mode: ${request.preferredMode ?? 'auto'}\nInput: ${request.text}`,
          },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
    const data = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    const rawText = data.content?.map((c) => c.text ?? '').join('\n') ?? '';
    const parsed = extractJsonObject(rawText) as Record<string, unknown>;
    return ParseIntentResultSchema.parse({ ...parsed, providerUsed: 'anthropic' });
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiParser(
  request: ParseIntentRequest,
  apiKey: string,
  fetchFn: FetchLike,
): Promise<ParseIntentResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `${SYSTEM_PROMPT}\n\nPreferred mode: ${request.preferredMode ?? 'auto'}\nInput: ${request.text}`,
              },
            ],
          },
        ],
        generationConfig: { responseMimeType: 'application/json' },
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    const parsed = extractJsonObject(rawText) as Record<string, unknown>;
    return ParseIntentResultSchema.parse({ ...parsed, providerUsed: 'gemini' });
  } finally {
    clearTimeout(timer);
  }
}

async function callOllamaParser(
  request: ParseIntentRequest,
  ollamaHost: string,
  ollamaModel: string,
  fetchFn: FetchLike,
): Promise<ParseIntentResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchFn(`${ollamaHost}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ollamaModel,
        stream: false,
        format: 'json',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          {
            role: 'user',
            content: `Preferred mode: ${request.preferredMode ?? 'auto'}\nInput: ${request.text}`,
          },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string }; response?: string };
    const rawText = data.message?.content ?? data.response ?? '';
    const parsed = extractJsonObject(rawText) as Record<string, unknown>;
    return ParseIntentResultSchema.parse({ ...parsed, providerUsed: 'ollama' });
  } finally {
    clearTimeout(timer);
  }
}

export function inferApiProviderFromKey(apiKey: string): 'openrouter' | 'anthropic' | 'gemini' | undefined {
  if (!apiKey) return undefined;
  if (apiKey.startsWith('sk-or-')) return 'openrouter';
  if (apiKey.startsWith('sk-ant-')) return 'anthropic';
  if (apiKey.startsWith('AIza')) return 'gemini';
  return 'openrouter';
}

const DUE_AT_NOT_UNDERSTOOD =
  'The reminder time was not understood, so the item was saved without a due time.';

/**
 * Applies the one reading rule (normalizeDueAt) to whatever time a provider returned.
 * An unreadable time is dropped with a warning; the save itself never fails (#113 review, B1).
 */
function finalizeParsedDueAt(
  result: ParseIntentResult,
  request: ParseIntentRequest,
): ParseIntentResult {
  if (!result.dueAt) return result;
  const normalized = normalizeDueAt(result.dueAt, {
    utcOffsetMinutes: request.utcOffsetMinutes,
  });
  if (normalized) return normalized === result.dueAt ? result : { ...result, dueAt: normalized };
  const { dueAt: _unreadable, ...rest } = result;
  return { ...rest, dueAtWarning: DUE_AT_NOT_UNDERSTOOD };
}

export async function parseIntent(
  request: ParseIntentRequest,
  options: ParseIntentOptions,
): Promise<ParseIntentResult> {
  return finalizeParsedDueAt(await parseIntentWithProvider(request, options), request);
}

async function parseIntentWithProvider(
  request: ParseIntentRequest,
  options: ParseIntentOptions,
): Promise<ParseIntentResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const provider = options.aiProviderOverride ?? options.config.aiProvider;
  const opencodeUrl = options.opencodeUrlOverride ?? options.config.opencodeUrl;
  const ollamaHost = options.ollamaHostOverride ?? options.config.ollamaHost;
  const ollamaModel = options.ollamaModelOverride ?? options.config.ollamaModel;
  const apiKey = options.config.aiProviderApiKey;
  const now = options.now ?? new Date();

  if (provider === 'heuristic') {
    return parseIntentHeuristic(request, now);
  }

  const attempts: Array<() => Promise<ParseIntentResult>> = [];

  const callOpenCodeWithDiscovery = async () => {
    const { discoverLocalOpenCodeUrl, runOpenCodeCliPrompt } = await import(
      './opencode-discovery.js'
    );
    const resolvedUrl = await discoverLocalOpenCodeUrl(opencodeUrl, {
      fetchFn,
      allowProcessScan: !options.fetchFn,
    });
    try {
      return await callOpenCodeParser(request, resolvedUrl, fetchFn);
    } catch (err) {
      if (!options.opencodeCliRunner && options.fetchFn) {
        throw err;
      }
      const prompt = `${SYSTEM_PROMPT}\n\nPreferred mode: ${request.preferredMode ?? 'auto'}\nInput: ${request.text}`;
      const rawText = options.opencodeCliRunner
        ? await options.opencodeCliRunner(prompt, 35_000)
        : await runOpenCodeCliPrompt(prompt, { timeoutMs: 35_000 });
      const parsed = extractJsonObject(rawText) as Record<string, unknown>;
      return ParseIntentResultSchema.parse({
        ...parsed,
        providerUsed: 'opencode',
      });
    }
  };

  if (provider === 'opencode') {
    attempts.push(callOpenCodeWithDiscovery);
  } else if (provider === 'openrouter') {
    if (apiKey) attempts.push(() => callOpenRouterParser(request, apiKey, fetchFn));
  } else if (provider === 'anthropic') {
    if (apiKey) attempts.push(() => callAnthropicParser(request, apiKey, fetchFn));
  } else if (provider === 'gemini') {
    if (apiKey) attempts.push(() => callGeminiParser(request, apiKey, fetchFn));
  } else if (provider === 'ollama') {
    attempts.push(() => callOllamaParser(request, ollamaHost, ollamaModel, fetchFn));
  } else {
    // 'auto': ban-safe order -> opencode serve -> configured API key -> local ollama -> heuristic
    attempts.push(callOpenCodeWithDiscovery);
    const inferred = inferApiProviderFromKey(apiKey);
    if (inferred === 'openrouter') {
      attempts.push(() => callOpenRouterParser(request, apiKey, fetchFn));
    } else if (inferred === 'anthropic') {
      attempts.push(() => callAnthropicParser(request, apiKey, fetchFn));
    } else if (inferred === 'gemini') {
      attempts.push(() => callGeminiParser(request, apiKey, fetchFn));
    }
    attempts.push(() => callOllamaParser(request, ollamaHost, ollamaModel, fetchFn));
  }

  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch {
      // Try next ban-safe provider before falling back to heuristic
    }
  }

  return parseIntentHeuristic(request, now);
}
