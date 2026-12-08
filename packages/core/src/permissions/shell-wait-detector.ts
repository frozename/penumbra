import { scanShellTokens, tokenizeShellCommand } from "./shell-tokenizer.js";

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
): boolean {
  if (depth >= MAX_SUBSTITUTION_DEPTH) return false;
  const inline = inlineShellCommand(program, args);
  if (inline !== null) return shellCommandHasDeliberateWaitImpl(inline, depth + 1);
  if (program !== "timeout") return false;
  const unwrapped = timeoutCommand(args);
  return unwrapped !== null && argvHasDeliberateWait(unwrapped, depth + 1);
}

function directArgvHasDeliberateWait(program: string, args: readonly string[]): boolean {
  if (program === "sleep" || program === "wait" || WATCH_PROGRAMS.has(program)) return true;
  if (program === "tail" && tailFollows(args)) return true;
  if (args.includes("--watch")) return true;
  return program === "gh" && ghRunWatches(args);
}

function argvHasDeliberateWait(argv: readonly string[], depth: number): boolean {
  const stripped = stripCommandPrefixes(argv);
  const programWord = stripped[0];
  if (programWord === undefined || programWord === "") return false;
  const program = basenameOf(programWord);
  const args = stripped.slice(1);
  return (
    wrappedArgvHasDeliberateWait(program, args, depth) || directArgvHasDeliberateWait(program, args)
  );
}

function shellCommandHasDeliberateWaitImpl(command: string, depth: number): boolean {
  const { toks, inner } = tokenizeShellCommand(command);
  const { segments } = scanShellTokens(toks);
  for (const segment of segments) {
    if (argvHasDeliberateWait(segment, depth)) return true;
  }
  if (depth >= MAX_SUBSTITUTION_DEPTH) return false;
  return inner.some((substitution) => shellCommandHasDeliberateWaitImpl(substitution, depth + 1));
}

export function shellCommandHasDeliberateWait(command: string): boolean {
  return shellCommandHasDeliberateWaitImpl(command, 0);
}

export function shellArgvHasDeliberateWait(argv: readonly string[]): boolean {
  return argvHasDeliberateWait(argv, 0);
}
