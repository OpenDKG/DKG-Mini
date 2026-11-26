import crypto from 'node:crypto';
import {
  AiAssistResponseSchema,
  StickyColorSchema,
  type AiAssistRequest,
  type AiAssistResponse,
  type AiAssistTone,
  type ChecklistStep,
  type StickyColor,
} from '@dkg-mini/shared';
import type { AiProviderKind, DaemonConfig } from '../config.js';
import {
  extractJsonObject,
  inferApiProviderFromKey,
  parseRelativeDueAt,
  type FetchLike,
} from './parser.js';

export interface AiAssistOptions {
  config: DaemonConfig;
  aiProviderOverride?: AiProviderKind;
  opencodeUrlOverride?: string;
  ollamaHostOverride?: string;
  ollamaModelOverride?: string;
  apiKeyOverride?: string;
  fetchFn?: FetchLike;
  now?: Date;
}

const SYSTEM_PROMPT = `You are a workspace AI writing and structuring assistant for DKG Mini.
Reply ONLY with a single valid JSON object (no markdown fences, no extra text) matching this shape:
{
  "title": "optional concise title",
  "subject": "optional email subject (required when mode is 'message')",
  "text": "required generated or refined text",
  "checklist": [{"id": "step_1", "text": "actionable step", "done": false}],
  "stickyColor": "optional 'sun' | 'peach' | 'mint' | 'sky' | 'rose' | 'lavender'",
  "dueAt": "optional ISO-8601 timestamp"
}

Language rule:
- Match the user's language (e.g., Serbian or English) unless action is "translate" with a targetLanguage.

Mode rules:
- message: Populate "subject", "title" (matching subject), and a complete ready-to-send email in "text" (greeting, crisp paragraphs, sign-off). For action "reply", respond directly to the provided context and preserve a "Re: ..." subject.
- sticky: Populate a concise "title" (<= 48 chars), 1-3 short lines in "text", and "stickyColor" ('sun' | 'peach' | 'mint' | 'sky' | 'rose' | 'lavender').
- plan: Populate a clear "title", short summary in "text", and "checklist" array of 3-6 actionable { "id", "text", "done": false } steps.
- reminder: Populate a clean "title", short "text", and ISO-8601 "dueAt" if a time expression is present.
- note: Populate a structured "title" and refined/summarized/expanded "text".
- handoff: Populate a clear "title" and a structured, sandbox-safe delegation spec in "text" (Objective, Steps, Verification, Safety Guardrails - no destructive commands).`;

const SERBIAN_DIACRITIC_RE = /[čćžšđČĆŽŠĐ]/;
const SERBIAN_WORD_RE =
  /\b(?:podseti|podsetnik|sutra|danas|večeras|veceras|ujutru|za\s+\d+\s*(?:s|sec|sek|sekundi|m|min|minut|minuta|h|sat|sata|sati)|u\s+\d{1,2}:\d{2}|zdravo|pozdrav|poštovani|postovani|srdačan|srdacan|hvala|molim|treba|uraditi|uradi|napravi|napiši|napisi|odgovori|odgovor|hitno|ideja|sastanak|izveštaj|izvestaj|projekat|zadatak|proveri|pošalji|posalji|beleška|beleska|lepljiva|sažmi|sazmi|proširi|prosiri|poboljšaj|poboljsaj|prevedi|srpski|engleski|molba|potvrda|obaveštenje|obavestenje|mejl|poruka)\b/i;

const STICKY_TAG_RE = /#(sun|peach|mint|sky|rose|lavender)\b/i;

function makeStepId(): string {
  return `step_${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

function detectSerbian(text: string): boolean {
  return SERBIAN_DIACRITIC_RE.test(text) || SERBIAN_WORD_RE.test(text);
}

function resolveTargetLanguage(request: AiAssistRequest, combinedText: string): 'sr' | 'en' | 'other' {
  const raw = (request.targetLanguage ?? '').trim().toLowerCase();
  if (raw) {
    if (raw === 'sr' || raw.includes('serb') || raw.includes('srps')) return 'sr';
    if (raw === 'en' || raw.includes('engl')) return 'en';
    return 'other';
  }
  if (/\b(?:to|na|in)\s+(?:serbian|srpski|srpskom)\b/i.test(request.prompt)) return 'sr';
  if (/\b(?:to|na|in)\s+(?:english|engleski|engleskom)\b/i.test(request.prompt)) return 'en';
  return detectSerbian(combinedText) ? 'en' : 'sr';
}

function capitalizeFirst(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function ensureSentenceEnding(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (/[.!?…]$/.test(trimmed)) return trimmed;
  return `${trimmed}.`;
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 3)).trim()}...`;
}

function stripLeadingCommand(text: string): string {
  return text
    .replace(
      /^(?:\/(?:note|sticky|remind|reminder|plan|msg|message|mail|handoff)\s+|(?:draft|write|create|make|compose|polish|improve|shorten|expand|translate|reply(?:\s+to)?|napiši|napisi|napravi|sastavi|odgovori(?:\s+na)?|podseti(?:\s+me)?(?:\s+da)?|remind(?:\s+me)?(?:\s+to)?)\s*[:\-]?\s*)/i,
      '',
    )
    .trim();
}

function deriveCleanTitle(raw: string, maxLen = 80, fallback = 'Untitled'): string {
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || raw.trim();
  const stripped = stripLeadingCommand(firstLine)
    .replace(STICKY_TAG_RE, '')
    .replace(/^[:\-–—,\s]+|[:\-–—,\s]+$/g, '')
    .trim();
  const chosen = capitalizeFirst(stripped || firstLine || fallback);
  return truncateText(chosen, maxLen);
}

function splitSentences(text: string): string[] {
  return text
    .replace(/\r?\n+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function inferStickyColor(text: string): StickyColor {
  const tagMatch = text.match(STICKY_TAG_RE);
  if (tagMatch) {
    return StickyColorSchema.parse(tagMatch[1].toLowerCase());
  }
  const lower = text.toLowerCase();
  if (/\b(?:urgent|hitno|asap|critical|alert|deadline|rok|važno|vazno|blocker)\b/i.test(lower)) {
    return 'rose';
  }
  if (/\b(?:idea|ideja|brainstorm|concept|spark|predlog|zamisl)\b/i.test(lower)) {
    return 'sun';
  }
  if (/\b(?:done|health|zdravlje|gym|water|habit|completed|završeno|zavrseno|success)\b/i.test(lower)) {
    return 'mint';
  }
  if (/\b(?:code|link|url|http|api|bug|deploy|git|doc|docs|kod|server|build|test)\b/i.test(lower)) {
    return 'sky';
  }
  if (/\b(?:personal|lično|licno|home|kuća|kuca|family|porodica|call|pozovi|buy|kupi)\b/i.test(lower)) {
    return 'lavender';
  }
  return 'peach';
}

function parseChecklistSteps(text: string): ChecklistStep[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const bulletSteps: ChecklistStep[] = [];
  for (const line of lines) {
    const match = line.match(/^(?:[-*•]\s*(?:\[([ xX])\]\s*)?|(\d+)[.)]\s+)(.+)$/);
    if (match) {
      const done = (match[1] ?? '').toLowerCase() === 'x';
      const stepText = match[3].trim();
      if (stepText) {
        bulletSteps.push({ id: makeStepId(), text: capitalizeFirst(stepText), done });
      }
    }
  }
  if (bulletSteps.length >= 2) {
    return bulletSteps.slice(0, 6);
  }

  const cleaned = stripLeadingCommand(text).replace(/^(?:plan|checklist|steps|koraci)\s*:\s*/i, '');
  const delimited = cleaned
    .split(/[;\n]/)
    .flatMap((chunk) => (chunk.includes(',') ? chunk.split(',') : [chunk]))
    .map((part) => part.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((part) => part.length > 2);

  if (delimited.length >= 2) {
    return delimited.slice(0, 6).map((part) => ({
      id: makeStepId(),
      text: capitalizeFirst(part),
      done: false,
    }));
  }

  return [];
}

function generateDefaultChecklist(topic: string, isSerbian: boolean): ChecklistStep[] {
  const cleanTopic = truncateText(stripLeadingCommand(topic) || topic, 64);
  const templates = isSerbian
    ? [
        `Definiši cilj, obim i ključne zahteve za: ${cleanTopic}`,
        `Pripremi potrebne resurse i početni nacrt za: ${cleanTopic}`,
        `Realizuj glavne zadatke i prati napredak za: ${cleanTopic}`,
        `Proveri rezultate, testiraj i finalizuj: ${cleanTopic}`,
      ]
    : [
        `Define scope, requirements, and success criteria for ${cleanTopic}`,
        `Gather resources and draft initial outline for ${cleanTopic}`,
        `Execute core implementation tasks for ${cleanTopic}`,
        `Review, verify, and finalize ${cleanTopic}`,
      ];
  return templates.map((text) => ({ id: makeStepId(), text, done: false }));
}

function extractContextMeta(context?: string): {
  senderName?: string;
  subject?: string;
  bodySummary?: string;
} {
  if (!context?.trim()) return {};
  const fromMatch = context.match(/^From:\s*(.+)$/im);
  const subjectMatch = context.match(/^Subject:\s*(.+)$/im);

  let senderName: string | undefined;
  if (fromMatch) {
    const rawFrom = fromMatch[1].trim();
    const angleIdx = rawFrom.indexOf('<');
    if (angleIdx > 0) {
      senderName = rawFrom.slice(0, angleIdx).replace(/["']/g, '').trim();
    } else if (rawFrom.includes('@')) {
      senderName = rawFrom.split('@')[0].replace(/[._-]+/g, ' ').trim();
    } else {
      senderName = rawFrom;
    }
    if (senderName) {
      senderName = senderName.split(/\s+/)[0];
      senderName = capitalizeFirst(senderName);
    }
  }

  const subject = subjectMatch?.[1]?.trim();
  const strippedBody = context
    .replace(/^(?:From|To|Subject|Date):.*$/gim, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    senderName: senderName || undefined,
    subject: subject || undefined,
    bodySummary: strippedBody ? truncateText(strippedBody, 140) : undefined,
  };
}

function getEmailGreetingAndSignoff(
  tone: AiAssistTone,
  isSerbian: boolean,
  recipientName?: string,
): { greeting: string; signOff: string } {
  const nameSuffix = recipientName ? ` ${recipientName}` : '';
  if (isSerbian) {
    switch (tone) {
      case 'professional':
        return {
          greeting: recipientName ? `Poštovani/a ${recipientName},` : 'Poštovani,',
          signOff: 'Srdačan pozdrav,',
        };
      case 'friendly':
        return { greeting: `Zdravo${nameSuffix},`, signOff: 'Lep pozdrav,' };
      case 'casual':
        return { greeting: `Ćao${nameSuffix},`, signOff: 'Pozdrav,' };
      case 'technical':
        return { greeting: `Pozdrav${nameSuffix},`, signOff: 'Pozdrav,' };
      case 'concise':
      default:
        return { greeting: `Zdravo${nameSuffix},`, signOff: 'Hvala unapred,' };
    }
  }

  switch (tone) {
    case 'professional':
      return {
        greeting: recipientName ? `Dear ${recipientName},` : 'Dear Team,',
        signOff: 'Best regards,',
      };
    case 'friendly':
      return {
        greeting: `Hi ${recipientName || 'there'},`,
        signOff: 'Warm regards,',
      };
    case 'casual':
      return {
        greeting: `Hey ${recipientName || 'there'},`,
        signOff: 'Cheers,',
      };
    case 'technical':
      return {
        greeting: `Hello ${recipientName || 'Team'},`,
        signOff: 'Best,',
      };
    case 'concise':
    default:
      return {
        greeting: `Hi ${recipientName || 'there'},`,
        signOff: 'Thanks,',
      };
  }
}

function transformGeneralText(
  request: AiAssistRequest,
  sourceText: string,
  isSerbian: boolean,
): string {
  const cleaned = sourceText.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();

  if (request.action === 'shorten') {
    const sentences = splitSentences(cleaned);
    if (sentences.length > 1) {
      const topTwo = sentences.slice(0, 2).join(' ');
      return truncateText(topTwo, 220);
    }
    return truncateText(cleaned, 180);
  }

  if (request.action === 'expand') {
    const base = ensureSentenceEnding(capitalizeFirst(cleaned));
    const bullets = splitSentences(cleaned)
      .slice(0, 3)
      .map((s) => `- ${ensureSentenceEnding(capitalizeFirst(s))}`);
    if (isSerbian) {
      return [
        base,
        '',
        'Ključne tačke:',
        ...(bullets.length > 0 ? bullets : [`- ${base}`]),
        '- Definiši sledeće korake i odgovorne osobe.',
      ].join('\n');
    }
    return [
      base,
      '',
      'Key Points:',
      ...(bullets.length > 0 ? bullets : [`- ${base}`]),
      '- Confirm next actions, owners, and timeline.',
    ].join('\n');
  }

  if (request.action === 'translate') {
    const target = resolveTargetLanguage(request, cleaned);
    const bodyToTranslate = request.currentBody?.trim() || cleaned;
    return offlineTranslatePhrase(bodyToTranslate, target, request.targetLanguage);
  }

  // 'improve', 'draft', 'custom'
  const sentences = splitSentences(cleaned);
  if (sentences.length > 0) {
    return sentences.map((s) => ensureSentenceEnding(capitalizeFirst(s))).join(' ');
  }
  return ensureSentenceEnding(capitalizeFirst(cleaned));
}

const EN_TO_SR_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bhello\b/gi, 'Zdravo'],
  [/\bhi\b/gi, 'Zdravo'],
  [/\bthank you\b/gi, 'Hvala vam'],
  [/\bthanks\b/gi, 'Hvala'],
  [/\bplease\b/gi, 'molim'],
  [/\btomorrow\b/gi, 'sutra'],
  [/\btoday\b/gi, 'danas'],
  [/\bmeeting\b/gi, 'sastanak'],
  [/\bproject\b/gi, 'projekat'],
  [/\bupdate\b/gi, 'ažuriranje'],
  [/\bstatus\b/gi, 'status'],
  [/\bcheck\b/gi, 'proveri'],
  [/\breply\b/gi, 'odgovor'],
  [/\breminder\b/gi, 'podsetnik'],
  [/\bbest regards\b/gi, 'Srdačan pozdrav'],
  [/\bwarm regards\b/gi, 'Lep pozdrav'],
];

const SR_TO_EN_REPLACEMENTS: Array<[RegExp, string]> = [
  [/\bzdravo\b/gi, 'Hello'],
  [/\bpoštovani\b/gi, 'Dear'],
  [/\bpostovani\b/gi, 'Dear'],
  [/\bsrdačan pozdrav\b/gi, 'Best regards'],
  [/\bsrdacan pozdrav\b/gi, 'Best regards'],
  [/\blep pozdrav\b/gi, 'Warm regards'],
  [/\bhvala unapred\b/gi, 'Thanks in advance'],
  [/\bhvala\b/gi, 'Thank you'],
  [/\bmolim\b/gi, 'please'],
  [/\bsutra\b/gi, 'tomorrow'],
  [/\bdanas\b/gi, 'today'],
  [/\bsastanak\b/gi, 'meeting'],
  [/\bprojekat\b/gi, 'project'],
  [/\bproveri\b/gi, 'check'],
  [/\bpodsetnik\b/gi, 'reminder'],
  [/\bhitno\b/gi, 'urgent'],
];

function offlineTranslatePhrase(
  text: string,
  target: 'sr' | 'en' | 'other',
  rawTargetLanguage?: string,
): string {
  let result = text.trim();
  if (target === 'sr') {
    for (const [pattern, replacement] of EN_TO_SR_REPLACEMENTS) {
      result = result.replace(pattern, replacement);
    }
    return capitalizeFirst(result);
  }
  if (target === 'en') {
    for (const [pattern, replacement] of SR_TO_EN_REPLACEMENTS) {
      result = result.replace(pattern, replacement);
    }
    return capitalizeFirst(result);
  }
  const label = rawTargetLanguage?.trim() || 'target language';
  return `[${label}] ${capitalizeFirst(result)}`;
}

function cleanReminderTitle(prompt: string): string {
  const withoutTime = prompt
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi, '')
    .replace(
      /\b(?:in|za)\s+\d+\s*(?:s|sec|secs|sek|sekundi|sekunde|second|seconds|m|min|mins|minut|minuta|minute|minutes|h|hr|hrs|sat|sata|sati|hour|hours)\b/gi,
      '',
    )
    .replace(
      /\b(?:tomorrow|sutra)(?:\s+(?:at|u))?\s*\d{1,2}(?::\d{2})?\s*(?:am|pm|h)?\b/gi,
      '',
    )
    .replace(/\b(?:tomorrow|sutra)\b/gi, '')
    .replace(/\b(?:at|u)\s+\d{1,2}:\d{2}\s*(?:am|pm)?\b/gi, '')
    .replace(
      /^(?:\/?remind(?:er)?\s*(?:me\s*)?(?:to\s*)?|podseti\s*(?:me\s*)?(?:da\s*)?|podsetnik\s*:?\s*)/i,
      '',
    )
    .replace(/^[\s,:\-–]+|[\s,:\-–]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return capitalizeFirst(withoutTime || stripLeadingCommand(prompt) || prompt.trim());
}

function sanitizeHandoffText(text: string): string {
  return text
    .replace(/\brm\s+-rf\b/gi, '[blocked-destructive-delete]')
    .replace(/\bgit\s+push\s+--force\b/gi, '[blocked-force-push]')
    .replace(/\bdel\s+\/f\b/gi, '[blocked-force-delete]')
    .replace(/\bformat\s+[a-z]:/gi, '[blocked-disk-format]')
    .replace(/\bshutdown\b/gi, '[blocked-shutdown]');
}

function buildMessageHeuristic(request: AiAssistRequest, isSerbian: boolean): AiAssistResponse {
  const isReply = request.action === 'reply' || Boolean(request.context?.trim());
  const ctxMeta = extractContextMeta(request.context);
  const sourceBody = request.currentBody?.trim() || '';
  const promptClean = stripLeadingCommand(request.prompt) || request.prompt.trim();

  let subject = request.currentTitle?.trim() || '';
  if (isReply) {
    const baseSubj = ctxMeta.subject || subject || deriveCleanTitle(promptClean, 64, 'Your message');
    subject = /^re:/i.test(baseSubj) ? baseSubj : `Re: ${baseSubj}`;
  } else if (!subject) {
    subject = deriveCleanTitle(promptClean, 72, isSerbian ? 'Nova poruka' : 'Quick update');
  }

  if (
    !isReply &&
    sourceBody &&
    (request.action === 'improve' ||
      request.action === 'shorten' ||
      request.action === 'expand' ||
      request.action === 'translate')
  ) {
    const transformed = transformGeneralText(request, sourceBody, isSerbian);
    const hasGreeting = /^(?:hi|hello|dear|hey|zdravo|poštovani|postovani|pozdrav|ćao|cao)\b/i.test(
      transformed,
    );
    const { greeting, signOff } = getEmailGreetingAndSignoff(request.tone, isSerbian);
    const text =
      hasGreeting || request.action === 'shorten'
        ? transformed
        : `${greeting}\n\n${transformed}\n\n${signOff}`;

    return AiAssistResponseSchema.parse({
      title: subject,
      subject,
      text,
      providerUsed: 'heuristic',
    });
  }

  const { greeting, signOff } = getEmailGreetingAndSignoff(
    request.tone,
    isSerbian,
    ctxMeta.senderName,
  );

  const paragraphs: string[] = [];
  if (isReply) {
    const ackLine = isSerbian
      ? 'Hvala na poruci i prosleđenim informacijama.'
      : 'Thank you for reaching out and sharing the details.';
    paragraphs.push(ackLine);
  } else if (request.tone === 'friendly') {
    paragraphs.push(isSerbian ? 'Nadam se da ste dobro.' : 'Hope you are doing well.');
  }

  const coreParagraph = ensureSentenceEnding(capitalizeFirst(promptClean));
  paragraphs.push(coreParagraph);

  if (request.action === 'expand' && sourceBody) {
    paragraphs.push(ensureSentenceEnding(capitalizeFirst(sourceBody)));
  }

  if (request.tone === 'professional' || isReply) {
    paragraphs.push(
      isSerbian
        ? 'Javite ukoliko su potrebne dodatne informacije ili izmene.'
        : 'Please let me know if you need any additional details or adjustments.',
    );
  }

  const text = `${greeting}\n\n${paragraphs.join('\n\n')}\n\n${signOff}`;

  return AiAssistResponseSchema.parse({
    title: subject,
    subject,
    text,
    providerUsed: 'heuristic',
  });
}

function buildStickyHeuristic(request: AiAssistRequest): AiAssistResponse {
  const combined = [request.currentTitle, request.currentBody, request.prompt]
    .filter(Boolean)
    .join('\n');
  const stickyColor = inferStickyColor(combined);
  const rawContent =
    request.action === 'improve' || request.action === 'shorten'
      ? request.currentBody?.trim() || request.prompt
      : request.prompt;

  const cleaned = stripLeadingCommand(rawContent).replace(STICKY_TAG_RE, '').trim() || rawContent.trim();
  const title = truncateText(
    capitalizeFirst(request.currentTitle?.trim() || deriveCleanTitle(cleaned, 48, 'Sticky note')),
    48,
  );

  const lines = cleaned
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((l) => truncateText(capitalizeFirst(l), 110));

  const text = lines.join('\n') || truncateText(capitalizeFirst(cleaned), 140);

  return AiAssistResponseSchema.parse({
    title,
    text,
    stickyColor,
    providerUsed: 'heuristic',
  });
}

function buildPlanHeuristic(request: AiAssistRequest, isSerbian: boolean): AiAssistResponse {
  const source = [request.prompt, request.currentBody].filter(Boolean).join('\n');
  const title =
    request.currentTitle?.trim() ||
    deriveCleanTitle(request.prompt, 72, isSerbian ? 'Akcioni plan' : 'Action Plan');

  const parsedSteps = parseChecklistSteps(source);
  const checklist =
    parsedSteps.length >= 2 ? parsedSteps : generateDefaultChecklist(request.prompt, isSerbian);

  const summary = isSerbian
    ? `Plan za "${title}" sa ${checklist.length} konkretnih koraka.`
    : `Execution plan for "${title}" broken into ${checklist.length} actionable steps.`;

  return AiAssistResponseSchema.parse({
    title,
    text: summary,
    checklist,
    providerUsed: 'heuristic',
  });
}

function buildReminderHeuristic(
  request: AiAssistRequest,
  now: Date,
  isSerbian: boolean,
): AiAssistResponse {
  const combined = [request.prompt, request.currentTitle, request.currentBody]
    .filter(Boolean)
    .join(' ');
  const dueAt = parseRelativeDueAt(combined, now);
  const title = truncateText(cleanReminderTitle(request.prompt), 96);

  let text: string;
  if (dueAt) {
    text = isSerbian
      ? `Podsetnik: ${title} (zakazano za ${dueAt}).`
      : `Reminder: ${title} (scheduled for ${dueAt}).`;
  } else {
    text = isSerbian ? `Podsetnik: ${title}.` : `Reminder: ${title}.`;
  }

  return AiAssistResponseSchema.parse({
    title,
    text,
    ...(dueAt ? { dueAt } : {}),
    providerUsed: 'heuristic',
  });
}

function buildHandoffHeuristic(request: AiAssistRequest, isSerbian: boolean): AiAssistResponse {
  const rawGoal = sanitizeHandoffText(
    [request.prompt, request.currentBody].filter(Boolean).join('\n').trim(),
  );
  const title =
    request.currentTitle?.trim() ||
    deriveCleanTitle(rawGoal, 72, isSerbian ? 'Specifikacija zadatka' : 'Agent Handoff Spec');

  const parsedSteps = parseChecklistSteps(rawGoal);
  const steps =
    parsedSteps.length >= 2
      ? parsedSteps.map((s, idx) => `${idx + 1}. ${s.text}`)
      : isSerbian
        ? [
            `1. Analiziraj postojeći kod i kontekst za: ${truncateText(title, 60)}.`,
            '2. Primeni minimalne, čiste izmene isključivo u okviru dodeljenih fajlova.',
            '3. Dodaj ili ažuriraj relevantne testove.',
          ]
        : [
            `1. Inspect relevant files and context for: ${truncateText(title, 60)}.`,
            '2. Implement minimal, scoped changes within owned workspace boundaries.',
            '3. Add or update targeted unit tests for the new behavior.',
          ];

  const text = isSerbian
    ? [
        `Objective: ${ensureSentenceEnding(capitalizeFirst(stripLeadingCommand(rawGoal) || title))}`,
        '',
        'Steps:',
        ...steps,
        '',
        'Verification:',
        '- Pokreni build, typecheck i ciljane testove i potvrdi da prolaze bez grešaka.',
        '',
        'Guardrails:',
        '- Radi isključivo unutar dozvoljenog radnog direktorijuma (sandbox-safe).',
        '- Zabranjene destruktivne komande (npr. brisanje stabla fajlova, force-push, izmena kredencijala).',
        '- Za svaku potencijalno rizičnu operaciju zatraži HITL odobrenje.',
      ].join('\n')
    : [
        `Objective: ${ensureSentenceEnding(capitalizeFirst(stripLeadingCommand(rawGoal) || title))}`,
        '',
        'Steps:',
        ...steps,
        '',
        'Verification:',
        '- Run package build, typecheck, and targeted tests and verify all assertions pass.',
        '',
        'Guardrails:',
        '- Operate strictly within the assigned workspace scope (sandbox-safe).',
        '- Never run destructive file/git operations, expose secrets, or bypass approval gates.',
        '- Pause for HITL approval before any privileged or irreversible action.',
      ].join('\n');

  return AiAssistResponseSchema.parse({
    title,
    text,
    providerUsed: 'heuristic',
  });
}

function buildNoteHeuristic(request: AiAssistRequest, isSerbian: boolean): AiAssistResponse {
  const source =
    request.action === 'improve' ||
    request.action === 'shorten' ||
    request.action === 'expand' ||
    request.action === 'translate'
      ? request.currentBody?.trim() || request.prompt
      : request.prompt;

  const title =
    request.currentTitle?.trim() ||
    deriveCleanTitle(source, 84, isSerbian ? 'Beleška' : 'Note');
  const text = transformGeneralText(request, source, isSerbian);

  return AiAssistResponseSchema.parse({
    title,
    text,
    providerUsed: 'heuristic',
  });
}

export function runAiAssistHeuristic(
  request: AiAssistRequest,
  now: Date = new Date(),
): AiAssistResponse {
  const combined = [request.prompt, request.currentTitle, request.currentBody, request.context]
    .filter(Boolean)
    .join('\n');
  const isSerbian = detectSerbian(combined);

  if (request.mode === 'message' || request.action === 'reply') {
    return buildMessageHeuristic(request, isSerbian);
  }
  if (request.mode === 'sticky' || request.action === 'sticky') {
    return buildStickyHeuristic(request);
  }
  if (request.mode === 'plan' || request.action === 'checklist') {
    return buildPlanHeuristic(request, isSerbian);
  }
  if (request.mode === 'reminder' || request.action === 'reminder') {
    return buildReminderHeuristic(request, now, isSerbian);
  }
  if (request.mode === 'handoff' || request.action === 'handoff') {
    return buildHandoffHeuristic(request, isSerbian);
  }
  return buildNoteHeuristic(request, isSerbian);
}

function buildUserPrompt(request: AiAssistRequest, now: Date): string {
  const lines = [
    `Mode: ${request.mode}`,
    `Action: ${request.action}`,
    `Tone: ${request.tone}`,
    `CurrentTimeISO: ${now.toISOString()}`,
  ];
  if (request.targetLanguage) lines.push(`TargetLanguage: ${request.targetLanguage}`);
  if (request.currentTitle) lines.push(`CurrentTitle: ${request.currentTitle}`);
  if (request.currentBody) lines.push(`CurrentBody:\n${request.currentBody}`);
  if (request.context) lines.push(`Context:\n${request.context}`);
  lines.push(`Prompt:\n${request.prompt}`);
  return lines.join('\n\n');
}

function normalizeProviderResponse(
  rawObj: Record<string, unknown>,
  providerUsed: string,
  request: AiAssistRequest,
): AiAssistResponse {
  const rawText =
    typeof rawObj.text === 'string' && rawObj.text.trim()
      ? rawObj.text.trim()
      : typeof rawObj.body === 'string' && rawObj.body.trim()
        ? rawObj.body.trim()
        : request.currentBody?.trim() || request.prompt.trim();

  let title =
    typeof rawObj.title === 'string' && rawObj.title.trim() ? rawObj.title.trim() : undefined;
  if (request.mode === 'sticky' && title && title.length > 48) {
    title = truncateText(title, 48);
  }

  const subject =
    typeof rawObj.subject === 'string' && rawObj.subject.trim()
      ? rawObj.subject.trim()
      : undefined;

  let checklist: ChecklistStep[] | undefined;
  if (Array.isArray(rawObj.checklist)) {
    const normalizedSteps = rawObj.checklist
      .map((entry): ChecklistStep | undefined => {
        if (typeof entry === 'string' && entry.trim()) {
          return { id: makeStepId(), text: entry.trim(), done: false };
        }
        if (entry && typeof entry === 'object') {
          const obj = entry as Record<string, unknown>;
          if (typeof obj.text === 'string' && obj.text.trim()) {
            return {
              id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : makeStepId(),
              text: obj.text.trim(),
              done: Boolean(obj.done),
            };
          }
        }
        return undefined;
      })
      .filter((s): s is ChecklistStep => Boolean(s));
    if (normalizedSteps.length > 0) {
      checklist = normalizedSteps;
    }
  }

  let stickyColor: StickyColor | undefined;
  if (typeof rawObj.stickyColor === 'string') {
    const parsedColor = StickyColorSchema.safeParse(rawObj.stickyColor.trim().toLowerCase());
    if (parsedColor.success) {
      stickyColor = parsedColor.data;
    }
  }

  let dueAt: string | undefined;
  if (typeof rawObj.dueAt === 'string' && rawObj.dueAt.trim()) {
    const ms = Date.parse(rawObj.dueAt.trim());
    if (Number.isFinite(ms)) {
      dueAt = new Date(ms).toISOString();
    }
  }

  return AiAssistResponseSchema.parse({
    ...(title ? { title } : {}),
    ...(subject ? { subject } : {}),
    text: rawText,
    ...(checklist ? { checklist } : {}),
    ...(stickyColor ? { stickyColor } : {}),
    ...(dueAt ? { dueAt } : {}),
    providerUsed,
  });
}

async function callOpenCodeAssist(
  request: AiAssistRequest,
  opencodeUrl: string,
  fetchFn: FetchLike,
  now: Date,
): Promise<AiAssistResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const sessionRes = await fetchFn(`${opencodeUrl}/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'dkg-mini-ai-assist' }),
      signal: controller.signal,
    });
    if (!sessionRes.ok) {
      throw new Error(`OpenCode session failed with HTTP ${sessionRes.status}`);
    }
    const sessionData = (await sessionRes.json()) as { id?: string };
    if (!sessionData.id) {
      throw new Error('OpenCode session response missing id');
    }

    const prompt = `${SYSTEM_PROMPT}\n\n${buildUserPrompt(request, now)}`;
    const msgRes = await fetchFn(`${opencodeUrl}/session/${sessionData.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parts: [{ type: 'text', text: prompt }] }),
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
    return normalizeProviderResponse(parsed, 'opencode', request);
  } finally {
    clearTimeout(timer);
  }
}

async function callOpenRouterAssist(
  request: AiAssistRequest,
  apiKey: string,
  fetchFn: FetchLike,
  now: Date,
): Promise<AiAssistResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);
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
          { role: 'user', content: buildUserPrompt(request, now) },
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
    return normalizeProviderResponse(parsed, 'openrouter', request);
  } finally {
    clearTimeout(timer);
  }
}

async function callAnthropicAssist(
  request: AiAssistRequest,
  apiKey: string,
  fetchFn: FetchLike,
  now: Date,
): Promise<AiAssistResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);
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
        max_tokens: 1200,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: buildUserPrompt(request, now) }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
    const data = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    const rawText = data.content?.map((c) => c.text ?? '').join('\n') ?? '';
    const parsed = extractJsonObject(rawText) as Record<string, unknown>;
    return normalizeProviderResponse(parsed, 'anthropic', request);
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiAssist(
  request: AiAssistRequest,
  apiKey: string,
  fetchFn: FetchLike,
  now: Date,
): Promise<AiAssistResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: `${SYSTEM_PROMPT}\n\n${buildUserPrompt(request, now)}` }],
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
    return normalizeProviderResponse(parsed, 'gemini', request);
  } finally {
    clearTimeout(timer);
  }
}

async function callOllamaAssist(
  request: AiAssistRequest,
  ollamaHost: string,
  ollamaModel: string,
  fetchFn: FetchLike,
  now: Date,
): Promise<AiAssistResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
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
          { role: 'user', content: buildUserPrompt(request, now) },
        ],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = (await res.json()) as { message?: { content?: string }; response?: string };
    const rawText = data.message?.content ?? data.response ?? '';
    const parsed = extractJsonObject(rawText) as Record<string, unknown>;
    return normalizeProviderResponse(parsed, 'ollama', request);
  } finally {
    clearTimeout(timer);
  }
}

export async function runAiAssist(
  request: AiAssistRequest,
  options: AiAssistOptions,
): Promise<AiAssistResponse> {
  const fetchFn = options.fetchFn ?? fetch;
  const provider = options.aiProviderOverride ?? options.config.aiProvider;
  const opencodeUrl = options.opencodeUrlOverride ?? options.config.opencodeUrl;
  const ollamaHost = options.ollamaHostOverride ?? options.config.ollamaHost;
  const ollamaModel = options.ollamaModelOverride ?? options.config.ollamaModel;
  const apiKey = options.apiKeyOverride ?? options.config.aiProviderApiKey;
  const now = options.now ?? new Date();

  if (provider === 'heuristic') {
    return runAiAssistHeuristic(request, now);
  }

  const attempts: Array<() => Promise<AiAssistResponse>> = [];

  if (provider === 'opencode') {
    attempts.push(() => callOpenCodeAssist(request, opencodeUrl, fetchFn, now));
  } else if (provider === 'openrouter') {
    if (apiKey) attempts.push(() => callOpenRouterAssist(request, apiKey, fetchFn, now));
  } else if (provider === 'anthropic') {
    if (apiKey) attempts.push(() => callAnthropicAssist(request, apiKey, fetchFn, now));
  } else if (provider === 'gemini') {
    if (apiKey) attempts.push(() => callGeminiAssist(request, apiKey, fetchFn, now));
  } else if (provider === 'ollama') {
    attempts.push(() => callOllamaAssist(request, ollamaHost, ollamaModel, fetchFn, now));
  } else {
    attempts.push(() => callOpenCodeAssist(request, opencodeUrl, fetchFn, now));
    const inferred = inferApiProviderFromKey(apiKey);
    if (inferred === 'openrouter') {
      attempts.push(() => callOpenRouterAssist(request, apiKey, fetchFn, now));
    } else if (inferred === 'anthropic') {
      attempts.push(() => callAnthropicAssist(request, apiKey, fetchFn, now));
    } else if (inferred === 'gemini') {
      attempts.push(() => callGeminiAssist(request, apiKey, fetchFn, now));
    }
    attempts.push(() => callOllamaAssist(request, ollamaHost, ollamaModel, fetchFn, now));
  }

  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch {
      // Try next ban-safe provider before falling back to offline heuristic
    }
  }

  return runAiAssistHeuristic(request, now);
}
