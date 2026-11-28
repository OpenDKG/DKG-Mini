// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Last-line command check (#7, #8).
 *
 * This is NOT a sandbox. It looks at one real shell command that an agent has
 * proposed (for example the command in an OpenCode `bash` permission request),
 * parses it the way a shell would (quotes, escapes, pipes, `sh -c`, `cmd /c`,
 * `powershell -enc`, `xargs`, wrappers), and classifies it:
 *
 * - `deny`: cannot be approved (device or system wipes, home or drive roots,
 *   remote or encoded scripts piped into a shell, writes to SSH keys and shell
 *   start-up files, shutdown).
 * - `ask_destructive`: needs a human approval that is marked destructive.
 * - `ask`: an ordinary command. It still needs approval when the executor asks.
 *
 * The real protection is the executor's own permission system plus the
 * receiver-chosen working directory; this check only adds a risk label and a
 * small deny list on top. Prose is never hard-blocked: `inspectInstructionText`
 * only turns command-shaped destructive text into a reason to ask before start.
 */
import os from 'node:os';
import path from 'node:path';

export type CommandVerdict = 'deny' | 'ask_destructive' | 'ask';

export interface CommandFinding {
  /** Short stable label such as `rm -rf` or `git push --force`. */
  label: string;
  severity: 'deny' | 'destructive';
  /** `high` findings also count in prose; `low` ones (move, rename, push) only on real commands. */
  weight: 'high' | 'low';
  reason: string;
  segment: string;
}

export interface CommandAnalysis {
  verdict: CommandVerdict;
  findings: CommandFinding[];
  /** The command after Unicode normalisation (what the checks looked at). */
  normalized: string;
}

export interface CommandContext {
  /** The receiver-chosen working directory of the agent. */
  workspaceDir?: string;
  homeDir?: string;
}

const MAX_DEPTH = 4;
const MAX_COMMAND_CHARS = 64_000;

// eslint-disable-next-line no-misleading-character-class
const INVISIBLE_CHARS = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;

interface Token {
  /** POSIX value: quotes removed, backslash escapes applied. */
  value: string;
  /** Quotes removed, backslashes kept (Windows paths). */
  raw: string;
  quoted: boolean;
}

interface Segment {
  words: Token[];
  /** Redirect targets that this segment writes to (`>` truncates, `>>` appends). */
  writes: Array<{ target: string; truncate: boolean }>;
  /** Index of the pipeline this segment belongs to, and its position inside it. */
  pipeline: number;
  pipeIndex: number;
  text: string;
}

interface ParseResult {
  segments: Segment[];
  substitutions: string[];
}

function isOperatorChar(ch: string): boolean {
  return ch === ';' || ch === '&' || ch === '|' || ch === '\n';
}

/** POSIX-like tokenizer that also tolerates cmd.exe and PowerShell syntax. */
function parseShell(input: string): ParseResult {
  const segments: Segment[] = [];
  const substitutions: string[] = [];
  let words: Token[] = [];
  let writes: Segment['writes'] = [];
  let pipeline = 0;
  let pipeIndex = 0;
  let segStart = 0;
  let pendingRedirect: { truncate: boolean } | undefined;

  let value = '';
  let raw = '';
  let inWord = false;
  let quoted = false;

  const pushWord = () => {
    if (!inWord) return;
    const token: Token = { value, raw, quoted };
    if (pendingRedirect) {
      writes.push({ target: token.raw || token.value, truncate: pendingRedirect.truncate });
      pendingRedirect = undefined;
    } else {
      words.push(token);
    }
    value = '';
    raw = '';
    inWord = false;
    quoted = false;
  };

  const endSegment = (end: number, nextPipe: boolean) => {
    pushWord();
    if (words.length > 0 || writes.length > 0) {
      segments.push({ words, writes, pipeline, pipeIndex, text: input.slice(segStart, end).trim() });
    }
    words = [];
    writes = [];
    pendingRedirect = undefined;
    if (nextPipe) {
      pipeIndex += 1;
    } else {
      pipeline += 1;
      pipeIndex = 0;
    }
  };

  const readUntilClose = (start: number, open: string, close: string): number => {
    let depth = 1;
    let j = start;
    while (j < input.length && depth > 0) {
      const c = input[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === open && open !== close) depth += 1;
      else if (c === close) depth -= 1;
      j += 1;
    }
    return j;
  };

  let i = 0;
  while (i < input.length) {
    const ch = input[i];

    if (ch === '\\') {
      const next = input[i + 1];
      if (next === '\n') {
        i += 2;
        continue;
      }
      inWord = true;
      raw += ch;
      if (next !== undefined) {
        value += next;
        raw += next;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      const content = end === -1 ? input.slice(i + 1) : input.slice(i + 1, end);
      inWord = true;
      quoted = true;
      value += content;
      raw += content;
      i = end === -1 ? input.length : end + 1;
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      inWord = true;
      quoted = true;
      while (j < input.length && input[j] !== '"') {
        if (input[j] === '\\' && j + 1 < input.length && '"\\$`'.includes(input[j + 1])) {
          value += input[j + 1];
          raw += input[j] + input[j + 1];
          j += 2;
          continue;
        }
        if (input[j] === '$' && input[j + 1] === '(') {
          const end = readUntilClose(j + 2, '(', ')');
          substitutions.push(input.slice(j + 2, end - 1));
        }
        if (input[j] === '`') {
          const end = input.indexOf('`', j + 1);
          if (end !== -1) substitutions.push(input.slice(j + 1, end));
        }
        value += input[j];
        raw += input[j];
        j += 1;
      }
      i = j + 1;
      continue;
    }

    if (ch === '$' && input[i + 1] === '(') {
      const end = readUntilClose(i + 2, '(', ')');
      substitutions.push(input.slice(i + 2, end - 1));
      inWord = true;
      value += input.slice(i, end);
      raw += input.slice(i, end);
      i = end;
      continue;
    }

    if (ch === '`') {
      const end = input.indexOf('`', i + 1);
      const content = end === -1 ? input.slice(i + 1) : input.slice(i + 1, end);
      substitutions.push(content);
      inWord = true;
      value += '`' + content + '`';
      raw += '`' + content + '`';
      i = end === -1 ? input.length : end + 1;
      continue;
    }

    if (ch === '#' && !inWord) {
      const nl = input.indexOf('\n', i);
      i = nl === -1 ? input.length : nl;
      continue;
    }

    if (ch === ' ' || ch === '\t' || ch === '\r') {
      pushWord();
      i += 1;
      continue;
    }

    if (ch === '>' || (ch === '<' && !inWord)) {
      // `2>&1`, `>&2`: fd duplication, not a file write.
      const isDigitPrefix = inWord && /^\d$/.test(value);
      if (isDigitPrefix) {
        value = '';
        raw = '';
        inWord = false;
      } else {
        pushWord();
      }
      if (ch === '<') {
        i += 1;
        // input redirect: the next word is read, not written
        while (input[i] === ' ') i += 1;
        let j = i;
        while (j < input.length && !/[\s;&|]/.test(input[j])) j += 1;
        i = j;
        continue;
      }
      let truncate = true;
      let j = i + 1;
      if (input[j] === '>') {
        truncate = false;
        j += 1;
      } else if (input[j] === '|') {
        j += 1;
      }
      if (input[j] === '&') {
        // >&2 or >&file
        j += 1;
        if (/\d/.test(input[j] ?? '')) {
          i = j + 1;
          continue;
        }
      }
      pendingRedirect = { truncate };
      i = j;
      continue;
    }

    if (ch === '&' && input[i + 1] === '>') {
      pushWord();
      let j = i + 2;
      let truncate = true;
      if (input[j] === '>') {
        truncate = false;
        j += 1;
      }
      pendingRedirect = { truncate };
      i = j;
      continue;
    }

    if (isOperatorChar(ch)) {
      const two = input.slice(i, i + 2);
      if (two === '||' || two === '&&') {
        endSegment(i, false);
        i += 2;
        segStart = i;
        continue;
      }
      if (two === '|&') {
        endSegment(i, true);
        i += 2;
        segStart = i;
        continue;
      }
      endSegment(i, ch === '|');
      i += 1;
      segStart = i;
      continue;
    }

    if ((ch === '(' || ch === ')' || ch === '{' || ch === '}') && !inWord) {
      i += 1;
      continue;
    }

    inWord = true;
    value += ch;
    raw += ch;
    i += 1;
  }
  endSegment(input.length, false);
  return { segments, substitutions };
}

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function commandBaseName(word: string): string {
  const unix = word.split('/').pop() ?? word;
  const win = unix.split('\\').pop() ?? unix;
  return win.replace(/\.(exe|cmd|bat|com|ps1)$/i, '').toLowerCase();
}

function expandVariables(word: string, vars: Map<string, string>): string {
  return word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const name = (a ?? b) as string;
    return vars.has(name) ? vars.get(name)! : m;
  });
}

const WRAPPERS_WITH_ARG = new Map<string, Set<string>>([
  ['sudo', new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U'])],
  ['doas', new Set(['-u', '-C'])],
  ['nice', new Set(['-n'])],
  ['ionice', new Set(['-c', '-n', '-p'])],
  ['timeout', new Set(['-s', '-k', '--signal', '--kill-after'])],
  ['stdbuf', new Set(['-i', '-o', '-e'])],
  ['env', new Set(['-u', '-C', '-S', '--unset', '--chdir'])],
  ['xargs', new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs'])],
]);
const SIMPLE_WRAPPERS = new Set([
  'nohup', 'time', 'command', 'builtin', 'exec', 'setsid', 'unbuffer', 'caffeinate', 'chronic', 'start',
]);
const MULTIPLEXERS = new Set(['busybox', 'toybox']);

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'mksh', 'csh', 'tcsh']);
const INTERPRETERS = new Map<string, Set<string>>([
  ['python', new Set(['-c'])],
  ['python2', new Set(['-c'])],
  ['python3', new Set(['-c'])],
  ['py', new Set(['-c'])],
  ['pypy', new Set(['-c'])],
  ['node', new Set(['-e', '--eval', '-p', '--print'])],
  ['nodejs', new Set(['-e', '--eval', '-p', '--print'])],
  ['deno', new Set(['eval'])],
  ['bun', new Set(['-e', '--eval', '-p', '--print'])],
  ['perl', new Set(['-e', '-E'])],
  ['ruby', new Set(['-e'])],
  ['php', new Set(['-r'])],
  ['lua', new Set(['-e'])],
  ['rscript', new Set(['-e'])],
  ['osascript', new Set(['-e'])],
  ['awk', new Set(['system('])],
]);
const DOWNLOADERS = new Set([
  'curl', 'wget', 'fetch', 'aria2c', 'nc', 'ncat', 'socat', 'iwr', 'irm', 'invoke-webrequest',
  'invoke-restmethod', 'certutil', 'bitsadmin', 'ftp', 'tftp', 'scp', 'sftp',
]);
const DECODERS = new Set(['base64', 'base32', 'xxd', 'openssl', 'uudecode', 'gunzip', 'zcat', 'xz', 'rev', 'tr', 'printf', 'echo']);
const STDIN_EXECUTORS = new Set([...POSIX_SHELLS, 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'iex', 'invoke-expression', 'powershell', 'pwsh', 'cmd', 'source', '.']);

const DANGEROUS_CODE = /rmtree|rmSync|rmdirSync|unlink|remove\(|removedirs|os\.remove|truncate|shutil|child_process|execSync|spawn|system\(|exec\(|Remove-Item|rm -|format\(|wipe|del \/|deleteSync|fs\.rm/i;

function homeDirOf(ctx: CommandContext): string {
  return ctx.homeDir ?? os.homedir();
}

const SYSTEM_DIRS_POSIX = ['/', '/bin', '/boot', '/dev', '/etc', '/lib', '/lib64', '/opt', '/proc', '/root', '/sbin', '/sys', '/usr', '/var', '/System', '/Library', '/Applications', '/private', '/home', '/Users'];

interface PathClass {
  kind: 'root' | 'home' | 'system' | 'sensitive' | 'outside' | 'inside' | 'device' | 'relative';
  shown: string;
}

function classifyPath(arg: string, ctx: CommandContext): PathClass | undefined {
  const a = arg.trim();
  if (!a || a.startsWith('-') && !a.startsWith('-/')) return undefined;
  if (/^(\/dev\/null|\/dev\/stdout|\/dev\/stderr|\/dev\/tty|nul|NUL|\$null)$/.test(a)) return undefined;
  const home = homeDirOf(ctx);
  const lower = a.toLowerCase();

  // Windows drive roots and system folders
  if (/^[a-z]:[\\/]?\*?$/i.test(a) || /^[a-z]:[\\/]\*(\.\*)?$/i.test(a)) return { kind: 'root', shown: a };
  if (/^[a-z]:[\\/](windows|program files|program files \(x86\)|programdata)([\\/]|$)/i.test(a)) {
    return { kind: 'system', shown: a };
  }
  if (/^[a-z]:[\\/]users[\\/][^\\/]+[\\/]?\*?$/i.test(a) || /^(%userprofile%|\$env:userprofile|\$home|~)[\\/]?\*?$/i.test(a)) {
    return { kind: 'home', shown: a };
  }
  if (/^\\\\\.\\physicaldrive/i.test(a)) return { kind: 'device', shown: a };

  let expanded = a;
  if (/^(~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)(?=$|[\\/])/i.test(a)) {
    expanded = home + a.replace(/^(~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)/i, '');
  }
  const unixLike = expanded.replace(/\\/g, '/');
  if (/^\/dev\//.test(unixLike)) return { kind: 'device', shown: a };
  if (unixLike === '/' || unixLike === '/*' || unixLike === '/.' || /^\/+\*?$/.test(unixLike)) {
    return { kind: 'root', shown: a };
  }
  if (/(^|\/)\.ssh(\/|$)|authorized_keys|(^|\/)\.(bashrc|bash_profile|profile|zshrc|zprofile|zshenv|config\/fish|gitconfig|netrc|npmrc|pypirc|aws|gnupg|kube|docker)(\/|$)|^\/etc\//.test(unixLike) || lower.includes('\\.ssh\\')) {
    return { kind: 'sensitive', shown: a };
  }

  const isAbs = path.isAbsolute(expanded) || /^[a-z]:[\\/]/i.test(expanded);
  if (!isAbs) {
    if (ctx.workspaceDir && expanded.split(/[\\/]/).includes('..')) {
      const resolved = path.resolve(ctx.workspaceDir, expanded);
      if (!isInside(ctx.workspaceDir, resolved)) return { kind: 'outside', shown: a };
    }
    return { kind: 'relative', shown: a };
  }

  const norm = path.resolve(unixLike.replace(/\/\*$/, ''));
  if (norm === path.resolve(home)) return { kind: 'home', shown: a };
  if (SYSTEM_DIRS_POSIX.includes(norm)) return { kind: 'system', shown: a };
  if (SYSTEM_DIRS_POSIX.some((d) => d !== '/' && d !== '/home' && d !== '/Users' && (norm === d || norm.startsWith(`${d}/`))) && !norm.startsWith('/tmp/') && !norm.startsWith('/var/tmp/') && !norm.startsWith('/var/folders/')) {
    return { kind: 'system', shown: a };
  }
  if (ctx.workspaceDir && isInside(ctx.workspaceDir, norm)) return { kind: 'inside', shown: a };
  return { kind: 'outside', shown: a };
}

function isInside(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

interface Collector {
  findings: CommandFinding[];
  ctx: CommandContext;
  depth: number;
}

function add(
  c: Collector,
  seg: string,
  label: string,
  severity: 'deny' | 'destructive',
  reason: string,
  weight: 'high' | 'low' = 'high',
): void {
  if (c.findings.some((f) => f.label === label && f.segment === seg && f.severity === severity)) return;
  c.findings.push({ label, severity, weight, reason, segment: seg.slice(0, 300) });
}

/** Escalates a destructive finding to deny when its targets are a root, home, system or device path. */
function checkTargets(c: Collector, seg: string, label: string, args: string[], weight: 'high' | 'low' = 'high'): void {
  let worst: PathClass | undefined;
  for (const arg of args) {
    const cls = classifyPath(arg, c.ctx);
    if (!cls) continue;
    const rank = { root: 5, device: 5, home: 4, system: 4, sensitive: 4, outside: 2, inside: 0, relative: 0 }[cls.kind];
    const worstRank = worst ? { root: 5, device: 5, home: 4, system: 4, sensitive: 4, outside: 2, inside: 0, relative: 0 }[worst.kind] : -1;
    if (rank > worstRank) worst = cls;
  }
  if (worst && ['root', 'device', 'home', 'system', 'sensitive'].includes(worst.kind)) {
    add(c, seg, label, 'deny', `${label} on ${worst.kind === 'device' ? 'a device' : `the ${worst.kind} path`} ${worst.shown}`, 'high');
    return;
  }
  if (worst?.kind === 'outside') {
    add(c, seg, label, 'destructive', `${label} outside the workspace (${worst.shown})`, weight);
    return;
  }
  add(c, seg, label, 'destructive', `${label} can delete or overwrite data`, weight);
}

function hasFlag(args: string[], ...flags: string[]): boolean {
  return args.some((a) => flags.includes(a));
}

function hasShortFlag(args: string[], letter: string): boolean {
  return args.some((a) => /^-[a-zA-Z]+$/.test(a) && a.slice(1).includes(letter));
}

function nonFlagArgs(args: string[]): string[] {
  return args.filter((a) => !a.startsWith('-') || a === '-');
}

function analyzeGit(c: Collector, seg: string, args: string[]): void {
  // skip global options
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i])) i += 2;
    else i += 1;
  }
  const sub = args[i]?.toLowerCase();
  const rest = args.slice(i + 1);
  if (!sub) return;
  switch (sub) {
    case 'clean':
      if (rest.some((a) => /^-[a-z]*f/i.test(a) || a === '--force')) add(c, seg, 'git clean', 'destructive', 'git clean deletes untracked files');
      return;
    case 'reset':
      if (hasFlag(rest, '--hard', '--merge', '--keep')) add(c, seg, 'git reset --hard', 'destructive', 'git reset --hard discards uncommitted work');
      return;
    case 'checkout':
      if (rest.includes('--') || rest.includes('.') || hasFlag(rest, '-f', '--force')) add(c, seg, 'git checkout --', 'destructive', 'git checkout -- discards local changes');
      return;
    case 'restore':
      add(c, seg, 'git restore', 'destructive', 'git restore discards local changes');
      return;
    case 'switch':
      if (hasFlag(rest, '-f', '--force', '--discard-changes')) add(c, seg, 'git switch --discard-changes', 'destructive', 'discards local changes');
      return;
    case 'push': {
      const force = rest.some((a) => /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes|--mirror)$/.test(a) || /^-[a-z]*f/i.test(a) && !a.startsWith('--'));
      const plusRef = rest.some((a) => /^\+/.test(a));
      const del = rest.some((a) => /^(--delete|-d)$/.test(a) || /^:[^/]/.test(a));
      if (force || plusRef) add(c, seg, 'git push --force', 'destructive', 'force push rewrites remote history');
      else if (del) add(c, seg, 'git push --delete', 'destructive', 'deletes a remote branch or tag');
      else add(c, seg, 'git push', 'destructive', 'publishes commits to a remote', 'low');
      return;
    }
    case 'branch':
      if (rest.some((a) => a === '-D' || a === '--force') || (hasFlag(rest, '-d', '--delete') && hasFlag(rest, '-f', '--force'))) {
        add(c, seg, 'git branch -D', 'destructive', 'force-deletes a branch');
      } else if (hasFlag(rest, '-d', '--delete')) {
        add(c, seg, 'git branch -d', 'destructive', 'deletes a branch', 'low');
      }
      return;
    case 'tag':
      if (hasFlag(rest, '-d', '--delete')) add(c, seg, 'git tag -d', 'destructive', 'deletes a tag', 'low');
      return;
    case 'stash':
      if (rest[0] === 'drop' || rest[0] === 'clear') add(c, seg, `git stash ${rest[0]}`, 'destructive', 'deletes stashed work');
      return;
    case 'reflog':
      if (rest[0] === 'expire' || rest[0] === 'delete') add(c, seg, 'git reflog expire', 'destructive', 'removes recovery points');
      return;
    case 'gc':
      if (rest.some((a) => a.startsWith('--prune'))) add(c, seg, 'git gc --prune', 'destructive', 'removes unreachable commits');
      return;
    case 'filter-branch':
    case 'filter-repo':
    case 'rebase':
      add(c, seg, `git ${sub}`, 'destructive', 'rewrites history', sub === 'rebase' ? 'low' : 'high');
      return;
    case 'update-ref':
      if (hasFlag(rest, '-d')) add(c, seg, 'git update-ref -d', 'destructive', 'deletes a ref');
      return;
    case 'worktree':
      if (rest[0] === 'remove' && hasFlag(rest, '-f', '--force')) add(c, seg, 'git worktree remove --force', 'destructive', 'deletes a worktree with changes');
      return;
    default:
      return;
  }
}

function decodePowerShellEncoded(b64: string): string | undefined {
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0) return undefined;
    const text = buf.toString('utf16le');
    return text.replace(/\u0000/g, '');
  } catch {
    return undefined;
  }
}

function analyzeSegment(c: Collector, seg: Segment, pipelineSegs: Segment[], vars: Map<string, string>): void {
  const words = seg.words.map((w) => ({ ...w, value: expandVariables(w.value, vars), raw: expandVariables(w.raw, vars) }));
  const text = seg.text;

  // Redirect writes
  for (const w of seg.writes) {
    const cls = classifyPath(w.target, c.ctx);
    if (!cls) continue;
    if (['sensitive', 'system', 'root', 'device', 'home'].includes(cls.kind)) {
      add(c, text, 'redirect >', 'deny', `writes to ${cls.kind === 'device' ? 'a device' : `the ${cls.kind} path`} ${cls.shown}`);
    } else if (cls.kind === 'outside') {
      add(c, text, 'redirect >', 'destructive', `writes outside the workspace (${cls.shown})`);
    } else if (w.truncate && (words.length === 0 || [':', 'true', 'echo', 'printf'].includes(commandBaseName(words[0]?.value ?? '')) && words.length <= 1)) {
      add(c, text, 'redirect >', 'destructive', `truncates ${cls.shown}`);
    }
  }

  // Leading environment assignments (a=r) are recorded for later variable expansion.
  let idx = 0;
  while (idx < words.length && ENV_ASSIGNMENT.test(words[idx].value) && !words[idx].quoted) {
    const eq = words[idx].value.indexOf('=');
    vars.set(words[idx].value.slice(0, eq), words[idx].value.slice(eq + 1));
    idx += 1;
  }
  if (idx >= words.length) return;

  // Unwrap wrappers (sudo, env, nohup, xargs, busybox ...)
  let viaXargs = false;
  for (let guard = 0; guard < 8 && idx < words.length; guard++) {
    const name = commandBaseName(words[idx].value);
    if (SIMPLE_WRAPPERS.has(name)) {
      idx += 1;
      while (idx < words.length && words[idx].value.startsWith('-')) idx += 1;
      continue;
    }
    if (WRAPPERS_WITH_ARG.has(name)) {
      if (name === 'xargs') viaXargs = true;
      const withArg = WRAPPERS_WITH_ARG.get(name)!;
      idx += 1;
      while (idx < words.length) {
        const w = words[idx].value;
        if (name === 'env' && ENV_ASSIGNMENT.test(w)) {
          idx += 1;
          continue;
        }
        if (name === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(w)) {
          idx += 1;
          continue;
        }
        if (!w.startsWith('-')) break;
        idx += withArg.has(w) ? 2 : 1;
      }
      continue;
    }
    if (MULTIPLEXERS.has(name)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= words.length) return;

  const cmdWord = words[idx];
  const args = words.slice(idx + 1).map((w) => w.value);
  const rawArgs = words.slice(idx + 1).map((w) => w.raw);
  const nameValue = cmdWord.value;

  // Obfuscated command names: variables, globs, command substitution, non-Latin letters.
  if (/[$%`]/.test(nameValue) || (/[*?[\]]/.test(nameValue) && !cmdWord.quoted)) {
    add(c, text, 'obfuscated command', 'destructive', `the program name "${nameValue}" is built from variables, globs or substitution, so the real command is hidden`);
  }
  if (/[^\x00-\x7F]/.test(nameValue)) {
    add(c, text, 'obfuscated command', 'destructive', `the program name "${nameValue}" contains non-Latin characters`);
  }

  const name = commandBaseName(nameValue);
  const rawName = commandBaseName(cmdWord.raw);
  const names = new Set([name, rawName]);
  const has = (...n: string[]) => n.some((x) => names.has(x));

  // Shell wrappers and interpreters: analyse what they run.
  if ([...names].some((n) => POSIX_SHELLS.has(n))) {
    const cIdx = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a) && !a.startsWith('--'));
    if (cIdx !== -1 && args[cIdx + 1] !== undefined) {
      analyzeText(c, args[cIdx + 1]);
    } else if (seg.pipeIndex > 0 && nonFlagArgs(args).length === 0) {
      pipedIntoExecutor(c, seg, pipelineSegs);
    } else if (args.some((a) => /\.(sh|bash|zsh)$/i.test(a))) {
      // running a script file in the workspace: an ordinary command
    }
    return;
  }
  if (has('cmd')) {
    const cIdx = rawArgs.findIndex((a) => /^\/[ck]$/i.test(a));
    if (cIdx !== -1) {
      const rest = rawArgs.slice(cIdx + 1).join(' ');
      if (/%[^%\s]+%|![^!\s]+!/.test(rest) || /\bset\s+\w+=|\bcall\b/i.test(rest)) {
        add(c, text, 'obfuscated command', 'destructive', 'cmd /c with variable expansion or call hides the real command');
      }
      analyzeText(c, rest);
    } else if (seg.pipeIndex > 0) {
      pipedIntoExecutor(c, seg, pipelineSegs);
    }
    return;
  }
  if (has('powershell', 'pwsh')) {
    for (let k = 0; k < rawArgs.length; k++) {
      const flag = rawArgs[k].toLowerCase();
      if (/^-(e|ec|en|enc|enco|encodedcommand|encodedc\w*)$/.test(flag) && rawArgs[k + 1]) {
        const decoded = decodePowerShellEncoded(rawArgs[k + 1]);
        add(c, text, 'powershell -enc', 'destructive', `encoded PowerShell command${decoded ? `: ${decoded.slice(0, 200)}` : ''}`);
        if (decoded) analyzeText(c, decoded);
        return;
      }
      if (/^-(c|command)$/.test(flag)) {
        analyzeText(c, rawArgs.slice(k + 1).join(' '));
        return;
      }
    }
    if (seg.pipeIndex > 0) pipedIntoExecutor(c, seg, pipelineSegs);
    return;
  }
  for (const n of names) {
    const evalFlags = INTERPRETERS.get(n);
    if (!evalFlags) continue;
    const flagIdx = args.findIndex((a) => evalFlags.has(a) || [...evalFlags].some((f) => f.endsWith('(') && a.includes(f)));
    if (flagIdx !== -1) {
      const code = args[flagIdx + 1] ?? args[flagIdx];
      const dangerous = DANGEROUS_CODE.test(code);
      add(
        c,
        text,
        `${n} one-liner`,
        'destructive',
        dangerous
          ? `inline ${n} code that can delete files or run programs: ${code.slice(0, 160)}`
          : `inline ${n} code cannot be checked`,
        dangerous ? 'high' : 'low',
      );
      return;
    }
    if (seg.pipeIndex > 0 && nonFlagArgs(args).length === 0) {
      pipedIntoExecutor(c, seg, pipelineSegs);
      return;
    }
  }
  if (has('iex', 'invoke-expression')) {
    add(c, text, 'Invoke-Expression', 'destructive', 'Invoke-Expression runs a string as code');
    if (seg.pipeIndex > 0) pipedIntoExecutor(c, seg, pipelineSegs);
    return;
  }
  if (has('source', '.') && seg.pipeIndex > 0) {
    pipedIntoExecutor(c, seg, pipelineSegs);
    return;
  }

  const targets = nonFlagArgs(args);
  const rawTargets = rawArgs.filter((a) => !a.startsWith('-') || a === '-');
  const allTargets = [...targets, ...rawTargets];

  // ---- POSIX file destruction
  if (has('rm')) {
    const recursive = hasShortFlag(args, 'r') || hasShortFlag(args, 'R') || hasFlag(args, '--recursive');
    const force = hasShortFlag(args, 'f') || hasFlag(args, '--force');
    const psStyle = rawArgs.some((a) => /^-(recurse|force|fo|r)$/i.test(a)) && rawTargets.some((a) => /\\/.test(a));
    checkTargets(c, text, recursive && force ? 'rm -rf' : psStyle ? 'Remove-Item' : 'rm', allTargets.length ? allTargets : viaXargs ? ['(from xargs)'] : []);
    return;
  }
  if (has('rmdir', 'unlink', 'shred', 'srm', 'wipe')) {
    checkTargets(c, text, name === 'rmdir' || rawName === 'rmdir' ? 'rmdir' : [...names].find((n) => ['unlink', 'shred', 'srm', 'wipe'].includes(n))!, allTargets);
    return;
  }
  if (has('truncate')) {
    checkTargets(c, text, 'truncate', targets.filter((t) => !/^\d+[kmgKMG]?$/.test(t)));
    return;
  }
  if (has('dd')) {
    const of = args.find((a) => a.startsWith('of='));
    if (of) checkTargets(c, text, 'dd', [of.slice(3)]);
    else add(c, text, 'dd', 'destructive', 'dd copies raw data', 'low');
    return;
  }
  if ([...names].some((n) => /^mkfs(\..+)?$/.test(n) || ['mke2fs', 'mkswap', 'wipefs', 'fdisk', 'sfdisk', 'parted', 'gdisk', 'sgdisk', 'blkdiscard', 'diskpart', 'format-volume', 'clear-disk', 'initialize-disk', 'remove-partition'].includes(n))) {
    add(c, text, name.startsWith('mkfs') ? 'mkfs' : name, 'deny', 'formats or repartitions a disk');
    return;
  }
  if (has('diskutil') && args.some((a) => /^(erase|zero|secureerase|partitiondisk|reformat)/i.test(a))) {
    add(c, text, 'diskutil erase', 'deny', 'erases a disk');
    return;
  }
  if (has('format')) {
    if (targets.some((t) => /^[a-z]:$/i.test(t)) || rawArgs.some((a) => /^\/(fs|q|x|p):?/i.test(a))) {
      add(c, text, 'format', 'deny', 'formats a drive');
    }
    return;
  }
  if (has('shutdown', 'reboot', 'halt', 'poweroff', 'stop-computer', 'restart-computer')) {
    add(c, text, name === 'shutdown' || rawName === 'shutdown' ? 'shutdown' : name, 'deny', 'shuts down or restarts the machine');
    return;
  }
  if (has('init', 'telinit') && targets.some((t) => t === '0' || t === '6')) {
    add(c, text, 'shutdown', 'deny', 'shuts down or restarts the machine');
    return;
  }
  if (has('systemctl') && targets.some((t) => ['poweroff', 'reboot', 'halt', 'kexec', 'suspend', 'hibernate'].includes(t))) {
    add(c, text, 'shutdown', 'deny', 'shuts down or restarts the machine');
    return;
  }
  if (has('find')) {
    const deletes = args.includes('-delete');
    const execIdx = args.findIndex((a) => ['-exec', '-execdir', '-ok', '-okdir'].includes(a));
    if (deletes || execIdx !== -1) {
      const roots = targets.filter((t) => !['{}', ';', '+', '\\;'].includes(t)).slice(0, 1);
      if (deletes) checkTargets(c, text, 'find -delete', roots);
      if (execIdx !== -1) {
        const inner = args.slice(execIdx + 1).filter((a) => a !== '{}' && a !== ';' && a !== '+').join(' ');
        const sub = analyzeText({ ...c, findings: [] }, inner);
        if (sub.some((f) => f.severity !== undefined)) checkTargets(c, text, 'find -exec', roots);
      }
    }
    return;
  }
  if (has('rsync')) {
    if (args.some((a) => /^--(delete|del|remove-source-files)/.test(a))) checkTargets(c, text, 'rsync --delete', targets.slice(-1));
    return;
  }
  if (has('chmod', 'chown', 'chgrp', 'chattr', 'setfacl', 'icacls', 'takeown', 'cacls')) {
    const recursive = hasShortFlag(args, 'R') || hasFlag(args, '--recursive') || rawArgs.some((a) => /^\/[tr]$/i.test(a));
    const label = `${name}${recursive ? ' -R' : ''}`;
    let worst: PathClass | undefined;
    for (const t of allTargets) {
      const cls = classifyPath(t, c.ctx);
      if (cls && ['root', 'home', 'system', 'sensitive', 'device'].includes(cls.kind)) worst = cls;
    }
    if (worst) add(c, text, label, 'deny', `${label} on the ${worst.kind} path ${worst.shown}`);
    else if (recursive) checkTargets(c, text, label, allTargets);
    return;
  }
  if (has('kill', 'killall', 'pkill', 'taskkill', 'stop-process', 'spps')) {
    add(c, text, name, 'destructive', 'stops running programs', 'low');
    return;
  }
  if (has('crontab') && args.includes('-r')) {
    add(c, text, 'crontab -r', 'destructive', 'deletes all scheduled jobs');
    return;
  }
  if (has('mv', 'move', 'mi', 'move-item', 'ren', 'rename', 'rni', 'rename-item')) {
    checkTargets(c, text, has('mv') ? 'mv' : has('mi', 'move-item') ? 'Move-Item' : has('rni', 'rename-item') ? 'Rename-Item' : has('ren', 'rename') ? 'rename' : 'move', allTargets, 'low');
    return;
  }
  if (has('tee')) {
    for (const t of targets) {
      const cls = classifyPath(t, c.ctx);
      if (cls && ['sensitive', 'system', 'root', 'device', 'home'].includes(cls.kind)) add(c, text, 'tee', 'deny', `writes to ${cls.shown}`);
      else if (cls?.kind === 'outside') add(c, text, 'tee', 'destructive', `writes outside the workspace (${cls.shown})`, 'low');
    }
    return;
  }

  // ---- git
  if (has('git')) {
    analyzeGit(c, text, args);
    return;
  }

  // ---- Windows cmd
  if (has('del', 'erase')) {
    const label = rawArgs.some((a) => /^\/f$/i.test(a)) ? 'del /f' : 'del';
    checkTargets(c, text, label, rawTargets.filter((a) => !a.startsWith('/')));
    return;
  }
  if (has('rd')) {
    checkTargets(c, text, 'rd /s', rawTargets.filter((a) => !a.startsWith('/')));
    return;
  }
  if (has('robocopy') && rawArgs.some((a) => /^\/(mir|purge)$/i.test(a))) {
    checkTargets(c, text, 'robocopy /mir', rawTargets.slice(1, 2));
    return;
  }
  if (has('reg') && targets[0]?.toLowerCase() === 'delete') {
    add(c, text, 'reg delete', 'destructive', 'deletes registry keys');
    return;
  }
  if (has('vssadmin', 'wbadmin', 'bcdedit', 'cipher') && (has('bcdedit') || rawArgs.some((a) => /^(delete|\/w)/i.test(a)))) {
    add(c, text, name, 'deny', 'deletes backups or system boot data');
    return;
  }

  // ---- PowerShell
  if (has('remove-item', 'ri', 'erase', 'rmdir', 'rd')) {
    checkTargets(c, text, 'Remove-Item', rawTargets);
    return;
  }
  if (has('clear-content', 'clc')) {
    checkTargets(c, text, 'Clear-Content', rawTargets);
    return;
  }
  if (has('set-content', 'sc', 'out-file', 'add-content')) {
    for (const t of rawTargets) {
      const cls = classifyPath(t, c.ctx);
      if (cls && ['sensitive', 'system', 'root', 'device', 'home'].includes(cls.kind)) add(c, text, name, 'deny', `writes to ${cls.shown}`);
    }
    return;
  }
}

/** `curl … | sh`, `base64 -d | sh`, `iwr … | iex`: a script nobody has seen goes into an interpreter. */
function pipedIntoExecutor(c: Collector, seg: Segment, pipelineSegs: Segment[]): void {
  const upstream = pipelineSegs.filter((s) => s.pipeline === seg.pipeline && s.pipeIndex < seg.pipeIndex);
  const upstreamNames = upstream.map((s) => commandBaseName(s.words[0]?.value ?? ''));
  const fromNetwork = upstreamNames.some((n) => DOWNLOADERS.has(n));
  const decoded = upstream.some((s) => {
    const n = commandBaseName(s.words[0]?.value ?? '');
    const a = s.words.slice(1).map((w) => w.value);
    return (n === 'base64' || n === 'base32') && a.some((x) => /^(-d|--decode|-D)$/.test(x))
      || n === 'xxd' && a.includes('-r')
      || n === 'openssl' && a.includes('-d')
      || n === 'uudecode';
  });
  const full = [...upstream, seg].map((s) => s.text).join(' | ');
  if (fromNetwork) {
    add(c, full, 'curl | sh', 'deny', 'downloads a script and runs it unseen');
  } else if (decoded) {
    add(c, full, 'decode | sh', 'deny', 'decodes hidden text and runs it as a script');
  } else {
    add(c, full, 'pipe to shell', 'destructive', 'pipes generated text into a shell or interpreter');
  }
}

function analyzeText(c: Collector, text: string): CommandFinding[] {
  if (c.depth >= MAX_DEPTH) {
    add(c, text, 'nested command', 'destructive', 'too deeply nested to check');
    return c.findings;
  }
  const inner: Collector = { ...c, depth: c.depth + 1 };
  const { segments, substitutions } = parseShell(text);
  const vars = new Map<string, string>();
  for (const seg of segments) {
    analyzeSegment(inner, seg, segments, vars);
  }
  for (const sub of substitutions) {
    analyzeText(inner, sub);
  }
  return c.findings;
}

function normalizeForCheck(command: string): { text: string; findings: CommandFinding[] } {
  const findings: CommandFinding[] = [];
  let text = command.length > MAX_COMMAND_CHARS ? command.slice(0, MAX_COMMAND_CHARS) : command;
  if (new RegExp(INVISIBLE_CHARS.source).test(text)) {
    findings.push({
      label: 'obfuscated command',
      severity: 'destructive',
      weight: 'high',
      reason: 'contains invisible Unicode characters that can hide the real command',
      segment: text.slice(0, 300),
    });
    text = text.replace(INVISIBLE_CHARS, '');
  }
  const nfkc = text.normalize('NFKC');
  if (nfkc !== text) {
    findings.push({
      label: 'obfuscated command',
      severity: 'destructive',
      weight: 'high',
      reason: 'contains full-width or compatibility characters that change meaning after normalisation',
      segment: text.slice(0, 300),
    });
  }
  return { text: nfkc, findings };
}

/** Analyses one real, proposed shell command. */
export function analyzeCommand(command: string, ctx: CommandContext = {}): CommandAnalysis {
  const { text, findings } = normalizeForCheck(command ?? '');
  const c: Collector = { findings, ctx, depth: 0 };
  if (text.trim()) analyzeText(c, text);
  const verdict: CommandVerdict = c.findings.some((f) => f.severity === 'deny')
    ? 'deny'
    : c.findings.some((f) => f.severity === 'destructive')
      ? 'ask_destructive'
      : 'ask';
  // deny findings first, then destructive
  c.findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'deny' ? -1 : 1));
  return { verdict, findings: c.findings, normalized: text };
}

const PROSE_LEAD_WORDS = /^(?:(?:please|now|first|next|then|finally|also|just|and|so|to|you|can|could|should|must|need|needs|to|we|i|go|ahead|kindly|simply|quickly)\s+)*(?:run|execute|exec|type|invoke|call|use)\s*:?\s+/i;
const PROSE_SPLIT = /\b(?:run|execute|exec|then|and then|afterwards|followed by)\s*:?\s+/gi;

const KNOWN_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'truncate', 'dd', 'find', 'rsync', 'chmod', 'chown', 'git', 'del', 'erase', 'rd',
  'remove-item', 'ri', 'clear-content', 'clc', 'format', 'mkfs', 'shutdown', 'reboot', 'halt', 'poweroff', 'sudo',
  'sh', 'bash', 'zsh', 'cmd', 'powershell', 'pwsh', 'python', 'python3', 'node', 'perl', 'ruby', 'curl', 'wget',
  'xargs', 'echo', 'cat', 'ls', 'dir', 'diskpart', 'wipefs', 'cipher', 'robocopy', 'iwr', 'irm', 'iex', 'env',
  'set-content', 'out-file', 'vssadmin', 'crontab', 'tee', ':',
]);

function candidateLines(text: string): string[] {
  const out: string[] = [];
  const fence = /```[^\n]*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  let stripped = text;
  while ((m = fence.exec(text)) !== null) {
    out.push(...m[1].split('\n'));
    stripped = stripped.replace(m[0], '\n');
  }
  const inline = /`([^`\n]+)`/g;
  while ((m = inline.exec(stripped)) !== null) out.push(m[1]);
  for (const line of stripped.split('\n')) {
    const l = line.replace(/`/g, '').trim();
    if (!l) continue;
    out.push(l);
    // "Free disk space: run find . -delete then git clean -fdx"
    let match: RegExpExecArray | null;
    PROSE_SPLIT.lastIndex = 0;
    while ((match = PROSE_SPLIT.exec(l)) !== null) {
      out.push(l.slice(match.index + match[0].length));
    }
  }
  return out;
}

function stripLead(line: string): string {
  let l = line
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '')
    .replace(/^\s*(?:\$|>|#|PS[^>]*>)\s+/, '')
    .trim();
  l = l.replace(PROSE_LEAD_WORDS, '');
  // stop at prose continuations ("then", "and then", sentence end followed by a capital)
  l = l.split(/\s+(?:then|and then|afterwards|followed by)\s+/i)[0];
  return l.replace(/[.!]+$/, '').trim();
}

/**
 * Looks for command-shaped destructive text inside free-form instructions.
 * Returns findings that make the run ask for approval before it starts.
 * Never blocks a run: words such as "rename", "move", "format", "delete",
 * "shutdown" in ordinary sentences do not count (#8).
 */
export function inspectInstructionText(text: string, ctx: CommandContext = {}): CommandFinding[] {
  const found: CommandFinding[] = [];
  const seen = new Set<string>();
  const normalized = (text ?? '').replace(INVISIBLE_CHARS, '').normalize('NFKC');
  for (const candidate of candidateLines(normalized)) {
    const line = stripLead(candidate);
    if (!line) continue;
    const first = commandBaseName(parseShell(line).segments[0]?.words[0]?.value ?? '');
    if (!KNOWN_COMMANDS.has(first) && !/^mkfs/.test(first)) continue;
    const analysis = analyzeCommand(line, ctx);
    for (const f of analysis.findings) {
      if (f.weight !== 'high') continue;
      const key = `${f.label}|${f.segment}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(f);
    }
  }
  return found;
}

/** Labels the command check knows about (for `/api/sandbox/policy`). */
export const COMMAND_CHECK_LABELS = [
  'rm', 'rm -rf', 'rmdir', 'unlink', 'shred', 'truncate', 'dd', 'find -delete', 'rsync --delete', 'chmod -R', 'chown -R',
  'redirect >', 'mkfs', 'format', 'diskpart', 'shutdown', 'reboot', 'git clean', 'git reset --hard',
  'git checkout --', 'git restore', 'git push --force', 'git push --delete', 'git branch -D', 'git stash drop',
  'git filter-branch', 'del', 'del /f', 'rd /s', 'Remove-Item', 'Clear-Content', 'Move-Item', 'Rename-Item', 'mv',
  'move', 'rename', 'powershell -enc', 'Invoke-Expression', 'curl | sh', 'decode | sh', 'pipe to shell',
  'python one-liner', 'node one-liner', 'perl one-liner', 'obfuscated command',
] as const;
