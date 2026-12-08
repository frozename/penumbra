import { SEGMENT_OPS, type ShellTok, tokenizeShellCommand } from "./shell-tokenizer.js";

const MAX_SUBSTITUTION_DEPTH = 16;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const SHELL_KEYWORD_WORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "for",
  "select",
  "in",
  "case",
  "esac",
  "{",
  "}",
  "!",
]);

const SHELL_PROGRAMS = new Set([
  "ash",
  "bash",
  "csh",
  "dash",
  "es",
  "fish",
  "ksh",
  "rc",
  "sh",
  "tcsh",
  "zsh",
]);

const WATCH_PROGRAMS = new Set(["fswatch", "inotifywait", "watch"]);
const WATCH_OPTION_PROGRAMS = new Set(["gh", "bun", "jest", "vitest", "tsc", "nodemon"]);
const PACKAGE_RUN_PROGRAMS = new Set(["npm", "pnpm", "yarn"]);
const WRITE_REDIRECT_OPS = new Set([">", ">>", "&>", "&>>"]);
const SLEEP_DURATION_RE = /^(\d+(?:\.\d+)?|\.\d+)([smh])?$/;

interface WaitSegment {
  argv: string[];
  afterOr: boolean;
}

interface WaitScanCtx {
  argv: string[];
  segments: WaitSegment[];
  afterOr: boolean;
}

function flushWaitSegment(ctx: WaitScanCtx): void {
  if (ctx.argv.length === 0) return;
  ctx.segments.push({ argv: ctx.argv, afterOr: ctx.afterOr });
  ctx.argv = [];
}

function updateAfterOr(ctx: WaitScanCtx, op: string): void {
  if (op === "||") {
    ctx.afterOr = true;
    return;
  }
  if (op !== "(" && op !== ")") ctx.afterOr = false;
}

function visitWaitTok(toks: readonly ShellTok[], idx: number, ctx: WaitScanCtx): number {
  const tok = toks[idx];
  if (tok === undefined) return idx + 1;
  if (tok.kind === "word") {
    ctx.argv.push(tok.text);
    return idx + 1;
  }
  if (WRITE_REDIRECT_OPS.has(tok.text)) {
    return idx + (toks[idx + 1]?.kind === "word" ? 2 : 1);
  }
  if (!SEGMENT_OPS.has(tok.text)) return idx + 1;
  flushWaitSegment(ctx);
  updateAfterOr(ctx, tok.text);
  return idx + 1;
}

function scanWaitSegments(toks: readonly ShellTok[]): WaitSegment[] {
  const ctx: WaitScanCtx = { argv: [], segments: [], afterOr: false };
  let idx = 0;
  while (idx < toks.length) idx = visitWaitTok(toks, idx, ctx);
  flushWaitSegment(ctx);
  return ctx.segments;
}

function sleepDurationSeconds(arg: string): number | null {
  const match = SLEEP_DURATION_RE.exec(arg);
  if (match === null) return null;
  const value = Number.parseFloat(match[1] ?? "");
  if (!Number.isFinite(value)) return null;
  const unit = match[2];
  if (unit === "m") return value * 60;
  if (unit === "h") return value * 60 * 60;
  return value;
}

function sleepIsDeliberateWait(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  let totalSeconds = 0;
  for (const arg of args) {
    const seconds = sleepDurationSeconds(arg);
    if (seconds === null) return false;
    totalSeconds += seconds;
  }
  return totalSeconds >= 5;
}

function watchOptionAllowed(program: string, args: readonly string[]): boolean {
  return (
    WATCH_OPTION_PROGRAMS.has(program) || (PACKAGE_RUN_PROGRAMS.has(program) && args[0] === "run")
  );
}

function watchOptionIsDeliberateWait(program: string, args: readonly string[]): boolean {
  if (!watchOptionAllowed(program, args)) return false;
  let positionalOnly = false;
  for (const [index, arg] of args.entries()) {
    if (arg === "--") {
      positionalOnly = true;
      continue;
    }
    if (arg !== "--watch") continue;
    const prior = index === 0 ? undefined : args[index - 1];
    if (!positionalOnly && prior !== "-e" && prior !== "--regexp") return true;
  }
  return false;
}

function basenameOf(program: string): string {
  const normalized = program.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

function stripCommandPrefixes(argv: readonly string[]): string[] {
  let i = 0;
  for (;;) {
    const word = argv[i];
    if (word === undefined) return [];
    if (ENV_ASSIGNMENT_RE.test(word) || SHELL_KEYWORD_WORDS.has(word)) {
      i += 1;
      continue;
    }
    if (word === "command" || word === "builtin") {
      i += 1;
      continue;
    }
    break;
  }
  return argv.slice(i);
}

function inlineShellCommand(program: string, args: readonly string[]): string | null {
  if (!SHELL_PROGRAMS.has(program)) return null;
  for (const [index, arg] of args.entries()) {
    if (!arg.startsWith("-")) return null;
    if (arg === "-c" || (!arg.startsWith("--") && arg.slice(1).includes("c"))) {
      const command = args[index + 1];
      return typeof command === "string" ? command : null;
    }
  }
  return null;
}

function consumeTimeoutOptions(args: readonly string[]): number {
  let i = 0;
  for (;;) {
    const arg = args[i];
    if (!arg?.startsWith("-")) return i;
    if (arg === "-k" || arg === "-s" || arg === "--kill-after" || arg === "--signal") {
      i += 2;
      continue;
    }
    i += 1;
  }
}

function timeoutCommand(args: readonly string[]): string[] | null {
  const durationIndex = consumeTimeoutOptions(args);
  const commandIndex = durationIndex + 1;
  return commandIndex < args.length ? args.slice(commandIndex) : null;
}

function tailFollows(args: readonly string[]): boolean {
  return args.some((arg) => {
    if (arg === "--follow" || arg.startsWith("--follow=")) return true;
    return arg.startsWith("-") && !arg.startsWith("--") && /[fF]/.test(arg.slice(1));
  });
}

function ghRunWatches(args: readonly string[]): boolean {
  return args.some((arg, index) => arg === "run" && args[index + 1] === "watch");
}

function wrappedArgvHasDeliberateWait(
  program: string,
  args: readonly string[],
  depth: number,
  sleepAfterOr: boolean,
): boolean {
  if (depth >= MAX_SUBSTITUTION_DEPTH) return false;
  const inline = inlineShellCommand(program, args);
  if (inline !== null) {
    return shellCommandHasDeliberateWaitImpl(inline, depth + 1, sleepAfterOr);
  }
  if (program !== "timeout") return false;
  const unwrapped = timeoutCommand(args);
  return unwrapped !== null && argvHasDeliberateWait(unwrapped, depth + 1, sleepAfterOr);
}

function directArgvHasDeliberateWait(
  program: string,
  args: readonly string[],
  sleepAfterOr: boolean,
): boolean {
  if (program === "sleep") return !sleepAfterOr && sleepIsDeliberateWait(args);
  if (program === "wait") return args.length > 0;
  if (WATCH_PROGRAMS.has(program)) return true;
  if (program === "tail" && tailFollows(args)) return true;
  if (watchOptionIsDeliberateWait(program, args)) return true;
  return program === "gh" && ghRunWatches(args);
}

function argvHasDeliberateWait(
  argv: readonly string[],
  depth: number,
  sleepAfterOr = false,
): boolean {
  const stripped = stripCommandPrefixes(argv);
  const programWord = stripped[0];
  if (programWord === undefined || programWord === "") return false;
  const program = basenameOf(programWord);
  const args = stripped.slice(1);
  return (
    wrappedArgvHasDeliberateWait(program, args, depth, sleepAfterOr) ||
    directArgvHasDeliberateWait(program, args, sleepAfterOr)
  );
}

function shellCommandHasDeliberateWaitImpl(
  command: string,
  depth: number,
  inheritedSleepAfterOr = false,
): boolean {
  const { toks, inner } = tokenizeShellCommand(command);
  for (const segment of scanWaitSegments(toks)) {
    if (argvHasDeliberateWait(segment.argv, depth, inheritedSleepAfterOr || segment.afterOr)) {
      return true;
    }
  }
  if (depth >= MAX_SUBSTITUTION_DEPTH) return false;
  return inner.some((substitution) =>
    shellCommandHasDeliberateWaitImpl(substitution, depth + 1, inheritedSleepAfterOr),
  );
}

export function shellCommandHasDeliberateWait(command: string): boolean {
  return shellCommandHasDeliberateWaitImpl(command, 0);
}

export function shellArgvHasDeliberateWait(argv: readonly string[]): boolean {
  return argvHasDeliberateWait(argv, 0);
}
