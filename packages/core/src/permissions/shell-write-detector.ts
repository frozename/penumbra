import os from "node:os";
import path from "node:path";

import { classifyShellArgv } from "./shell-classifier.js";
import { isHarmlessRedirectTarget, SEGMENT_OPS, tokenizeShellCommand } from "./shell-tokenizer.js";

const WRITE_REDIRECT_OPS = new Set([">", ">>", "&>", "&>>"]);
const INPUT_REDIRECT_OPS = new Set(["<", "<<", "<<<"]);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const MAX_SUBSTITUTION_DEPTH = 16;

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

const DIRECT_WRITE_PROGRAMS = new Set([
  "chmod",
  "chflags",
  "chgrp",
  "chown",
  "cp",
  "csplit",
  "ditto",
  "install",
  "link",
  "ln",
  "mkdir",
  "mv",
  "rename",
  "rm",
  "rmdir",
  "sponge",
  "split",
  "touch",
  "truncate",
  "unlink",
  "zip",
]);

const WRITE_FLAG_PROGRAMS: Record<string, ReadonlySet<string>> = {
  biome: new Set(["--apply", "--fix", "--write"]),
  eslint: new Set(["--fix"]),
  gofmt: new Set(["-w", "--write"]),
  gofumpt: new Set(["-w", "--write"]),
  prettier: new Set(["-w", "--write"]),
  yq: new Set(["-i", "--inplace", "-w"]),
};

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

interface SimpleShellCommand {
  argv: string[];
  writeRedirects: string[];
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
    if (word === "command") {
      i += 1;
      while (argv[i] === "-p" || argv[i] === "--") i += 1;
      continue;
    }
    if (word === "builtin") {
      i += 1;
      continue;
    }
    break;
  }
  return argv.slice(i);
}

function normalizedTmpRoots(): string[] {
  return ["/tmp", "/private/tmp", os.tmpdir()].map((root) => path.posix.normalize(root));
}

function isTemporaryPath(target: string): boolean {
  if (!path.posix.isAbsolute(target)) return false;
  const normalized = path.posix.normalize(target);
  return normalizedTmpRoots().some(
    (root) => normalized === root || normalized.startsWith(`${root}/`),
  );
}

function isWorkspaceWriteRedirect(target: string): boolean {
  if (target === "") return true;
  if (isHarmlessRedirectTarget(target)) return false;
  return !isTemporaryPath(target);
}

interface ShellScanState {
  commands: SimpleShellCommand[];
  argv: string[];
  writeRedirects: string[];
}

function flushSimpleCommand(state: ShellScanState): void {
  if (state.argv.length === 0 && state.writeRedirects.length === 0) return;
  state.commands.push({ argv: state.argv, writeRedirects: state.writeRedirects });
  state.argv = [];
  state.writeRedirects = [];
}

function consumeWriteRedirect(
  toks: ReturnType<typeof tokenizeShellCommand>["toks"],
  idx: number,
  state: ShellScanState,
): number {
  const op = toks[idx]?.text ?? "";
  const previous = state.argv[state.argv.length - 1];
  if ((op === ">" || op === ">>") && previous !== undefined && /^\d+$/.test(previous)) {
    state.argv.pop();
  }
  const next = toks[idx + 1];
  state.writeRedirects.push(next?.kind === "word" ? next.text : "");
  return next?.kind === "word" ? idx + 2 : idx + 1;
}

function consumeInputRedirect(
  toks: ReturnType<typeof tokenizeShellCommand>["toks"],
  idx: number,
): number {
  const next = toks[idx + 1];
  return next?.kind === "word" ? idx + 2 : idx + 1;
}

function visitShellToken(
  toks: ReturnType<typeof tokenizeShellCommand>["toks"],
  idx: number,
  state: ShellScanState,
): number {
  const tok = toks[idx];
  if (tok === undefined) return idx + 1;
  if (tok.kind === "word") {
    state.argv.push(tok.text);
    return idx + 1;
  }
  if (SEGMENT_OPS.has(tok.text)) {
    flushSimpleCommand(state);
    return idx + 1;
  }
  if (WRITE_REDIRECT_OPS.has(tok.text)) return consumeWriteRedirect(toks, idx, state);
  if (INPUT_REDIRECT_OPS.has(tok.text)) return consumeInputRedirect(toks, idx);
  return idx + 1;
}

function scanSimpleCommands(command: string): { commands: SimpleShellCommand[]; inner: string[] } {
  const { toks, inner } = tokenizeShellCommand(command);
  const state: ShellScanState = { commands: [], argv: [], writeRedirects: [] };
  let idx = 0;
  while (idx < toks.length) {
    idx = visitShellToken(toks, idx, state);
  }
  flushSimpleCommand(state);
  return { commands: state.commands, inner };
}

function teeMayWriteFiles(args: readonly string[]): boolean {
  const files: string[] = [];
  let operandsOnly = false;
  for (const arg of args) {
    if (operandsOnly) {
      files.push(arg);
      continue;
    }
    if (arg === "--") {
      operandsOnly = true;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") continue;
    files.push(arg);
  }
  return files.some((file) => file !== "-" && !isTemporaryPath(file));
}

function sedMayWriteFiles(args: readonly string[]): boolean {
  return args.some((arg) => arg === "-i" || arg.startsWith("-i") || arg.startsWith("--in-place"));
}

function sortMayWriteFiles(args: readonly string[]): boolean {
  for (const [index, arg] of args.entries()) {
    let target: string | null = null;
    if (arg === "-o" || arg === "--output") target = args[index + 1] ?? "";
    else if (arg.startsWith("--output=")) target = arg.slice("--output=".length);
    else if (!arg.startsWith("--") && arg.startsWith("-o")) target = arg.slice(2);
    if (target !== null && target !== "-" && target !== "/dev/stdout" && !isTemporaryPath(target)) {
      return true;
    }
  }
  return false;
}

function shortFlagCluster(args: readonly string[]): string {
  return args
    .filter((arg) => arg.startsWith("-") && !arg.startsWith("--"))
    .map((arg) => arg.slice(1))
    .join("");
}

function tarMayWriteFiles(args: readonly string[]): boolean {
  const first = args[0] ?? "";
  const oldStyleFlags = !first.startsWith("-") && /^[A-Za-z]+$/.test(first) ? first : "";
  const flags = shortFlagCluster(args) + oldStyleFlags;
  const listOnly =
    args.some((arg) => arg === "--list" || arg === "--compare" || arg === "--diff") ||
    /[td]/.test(flags);
  const toStdout = args.includes("--to-stdout") || flags.includes("O");
  return !listOnly && !toStdout;
}

function compressionMayWriteFiles(args: readonly string[]): boolean {
  const flags = shortFlagCluster(args);
  const hasFileOperand = args.some((arg) => !arg.startsWith("-") || arg === "-");
  const readOnly = args.some((arg) => arg === "--list" || arg === "--test") || /[lt]/.test(flags);
  const toStdout =
    args.some((arg) => arg === "--stdout" || arg === "--to-stdout") || flags.includes("c");
  return hasFileOperand && !readOnly && !toStdout;
}

function arMayWriteFiles(args: readonly string[]): boolean {
  const rawFlags = args[0];
  if (rawFlags === undefined || rawFlags.startsWith("--")) return false;
  const flags = rawFlags.startsWith("-") ? rawFlags.slice(1) : rawFlags;
  return /[dmqrsx]/.test(flags);
}

function cpioMayWriteFiles(args: readonly string[]): boolean {
  const flags = shortFlagCluster(args);
  const fileFlagIndex = args.findIndex((arg) => arg === "-F" || arg === "--file");
  const inlineFile = args.find((arg) => arg.startsWith("--file="));
  const outputFile =
    inlineFile?.slice("--file=".length) ??
    (fileFlagIndex === -1 ? null : (args[fileFlagIndex + 1] ?? ""));
  if (flags.includes("i")) return !flags.includes("t");
  return (
    flags.includes("o") &&
    outputFile !== null &&
    outputFile !== "" &&
    !isHarmlessRedirectTarget(outputFile) &&
    !isTemporaryPath(outputFile)
  );
}

function ddMayWriteFiles(args: readonly string[]): boolean {
  for (const arg of args) {
    if (!arg.startsWith("of=")) continue;
    const target = arg.slice(3);
    return target !== "" && !isHarmlessRedirectTarget(target) && !isTemporaryPath(target);
  }
  return false;
}

function patchMayWriteFiles(args: readonly string[]): boolean {
  return !args.some((arg) => arg === "--dry-run");
}

function rsyncMayWriteFiles(args: readonly string[]): boolean {
  return !args.some((arg) => {
    if (arg === "--dry-run" || arg === "--list-only") return true;
    return !arg.startsWith("--") && arg.startsWith("-") && arg.slice(1).includes("n");
  });
}

function unzipMayWriteFiles(args: readonly string[]): boolean {
  const readOnly = args.some((arg) => {
    if (arg.startsWith("--") || !arg.startsWith("-")) return false;
    return /[ltpZv]/.test(arg.slice(1));
  });
  return !readOnly && args.some((arg) => !arg.startsWith("-"));
}

function sevenZipMayWriteFiles(args: readonly string[]): boolean {
  const command = args.find((arg) => !arg.startsWith("-"));
  if (command === undefined) return false;
  return command !== "l" && command !== "t";
}

function inlineShellCommand(program: string, args: readonly string[]): string | null {
  if (!SHELL_PROGRAMS.has(program)) return null;
  const index = args.findIndex((arg) => arg === "-c");
  const command = args[index + 1];
  return index !== -1 && typeof command === "string" ? command : null;
}

const CONDITIONAL_WRITE_DETECTORS: Record<string, (args: readonly string[]) => boolean> = {
  "7z": sevenZipMayWriteFiles,
  "7za": sevenZipMayWriteFiles,
  ar: arMayWriteFiles,
  compress: compressionMayWriteFiles,
  cpio: cpioMayWriteFiles,
  dd: ddMayWriteFiles,
  gunzip: compressionMayWriteFiles,
  gzip: compressionMayWriteFiles,
  patch: patchMayWriteFiles,
  rsync: rsyncMayWriteFiles,
  sed: sedMayWriteFiles,
  sort: sortMayWriteFiles,
  tar: tarMayWriteFiles,
  tee: teeMayWriteFiles,
  uncompress: compressionMayWriteFiles,
  unzip: unzipMayWriteFiles,
};

function argvMayWriteFiles(argv: readonly string[], depth: number): boolean {
  const stripped = stripCommandPrefixes(argv);
  const programWord = stripped[0];
  if (programWord === undefined || programWord === "") return false;
  const program = basenameOf(programWord);
  const args = stripped.slice(1);
  const inline = inlineShellCommand(program, args);
  if (inline !== null && depth < MAX_SUBSTITUTION_DEPTH) {
    return shellCommandMayWriteFilesImpl(inline, depth + 1);
  }
  if (DIRECT_WRITE_PROGRAMS.has(program)) return true;
  const detector = CONDITIONAL_WRITE_DETECTORS[program];
  if (detector !== undefined) return detector(args);
  if (program === "git") return classifyShellArgv(stripped).decision === "deny";
  const writeFlags = WRITE_FLAG_PROGRAMS[program];
  return writeFlags !== undefined && args.some((arg) => writeFlags.has(arg));
}

function shellCommandMayWriteFilesImpl(command: string, depth: number): boolean {
  const { commands, inner } = scanSimpleCommands(command);
  for (const simple of commands) {
    if (simple.writeRedirects.some(isWorkspaceWriteRedirect)) return true;
    if (argvMayWriteFiles(simple.argv, depth)) return true;
  }
  if (depth >= MAX_SUBSTITUTION_DEPTH) return false;
  return inner.some((substitution) => shellCommandMayWriteFilesImpl(substitution, depth + 1));
}

/** Conservative workspace-write intent detection for guard progress accounting.
 *  This is not a permission decision: interpreters and test runners stay read-only
 *  unless the command itself names a file mutation or a non-temporary output path. */
export function shellCommandMayWriteFiles(command: string): boolean {
  return shellCommandMayWriteFilesImpl(command, 0);
}

export function shellArgvMayWriteFiles(argv: readonly string[]): boolean {
  return argvMayWriteFiles(argv, 0);
}
