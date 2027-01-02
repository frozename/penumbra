import {
  FsPathError,
  isGitAutomationPath,
  type ResolvedInsideWorktree,
  resolveInsideWorktreePath,
  resolveWriteTargetPath,
} from "@penumbra/core/fs-paths";
import {
  hasSensitiveReadContent,
  isSensitiveReadPath,
  SENSITIVE_READ_SCAN_MAX_BYTES,
} from "@penumbra/core/redaction/secret-shapes";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { GitMetadataWriteDeniedError } from "../worker/write-tools-errors.js";

const MAX_READ_BYTES = 1024 * 1024;
const MAX_DENIAL_VERDICTS = 512;

export class ReadTextFileError extends Error {
  constructor(
    public readonly code:
      | "outside_worktree"
      | "not_found"
      | "worktree_missing"
      | "io"
      | "sensitive",
    message: string,
  ) {
    super(message);
    this.name = "ReadTextFileError";
  }
}

export interface ReadTextFileArgs {
  path: string;
  line?: number | null;
  limit?: number | null;
}

export interface ReadTextFileResult {
  content: string;
}

// Deny-only verdict cache keyed on (canonical path, size, mtime): windowed
// reads of the same secret file re-scan once instead of once per read. Allow
// verdicts are never cached, so a content change can only ever lose a deny,
// never earn one.
const denialVerdicts = new Map<string, true>();

function denialVerdictKey(real: string, size: number, mtimeMs: number): string {
  return `${real}|${String(size)}|${String(Math.trunc(mtimeMs))}`;
}

function rememberDenial(key: string): void {
  denialVerdicts.set(key, true);
  while (denialVerdicts.size > MAX_DENIAL_VERDICTS) {
    const oldest = denialVerdicts.keys().next();
    if (oldest.done === true) break;
    denialVerdicts.delete(oldest.value);
  }
}

// git treats an empty core.hooksPath as set and then runs no hooks at all, so
// an empty value fences nothing; read failures (no git, not a repo) mean no
// fence input either.
async function readConfiguredHooksPath(worktreeRoot: string): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFileCb)(
      "git",
      ["-C", worktreeRoot, "config", "--get", "core.hooksPath"],
      { maxBuffer: 64 * 1024 },
    );
    const trimmed = stdout.trim();
    return trimmed === "" ? null : trimmed;
  } catch {
    return null;
  }
}

function errCodeOf(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

// git runs hooks from the working-tree root, so a relative core.hooksPath
// resolves inside the worktree; anything resolving outside it fences nothing.
// The result is realpath'd through its deepest existing ancestor (re-appending
// any missing tail), so a symlinked hooks dir compares on the real path git
// would run from, and a not-yet-created hooks dir still compares at the place
// a write would create it.
async function resolveHooksDir(worktreeReal: string, configured: string): Promise<string> {
  const candidate =
    configured === "~" || configured.startsWith("~/")
      ? path.join(os.homedir(), configured.slice(1))
      : path.isAbsolute(configured)
        ? configured
        : path.resolve(worktreeReal, configured);
  let ancestor = candidate;
  let missingTail = "";
  for (;;) {
    try {
      const real = await fs.realpath(ancestor);
      return path.resolve(real, missingTail);
    } catch (err) {
      const code = errCodeOf(err);
      if (code !== "ENOENT" && code !== "ENOTDIR") break;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    missingTail = path.join(path.basename(ancestor), missingTail);
    ancestor = parent;
  }
  return candidate;
}

// The comparison case-folds: macOS and Windows volumes treat case variants of
// a path as the same directory, and the configured hooksPath may be spelled
// differently from the directory git actually resolves it to. Folding only
// ever widens the fence.
function isInsideDir(dir: string, candidate: string): boolean {
  const rel = path.relative(dir.toLowerCase(), candidate.toLowerCase());
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Fences agent writes away from git metadata and hook/attribute automation:
 * edits there change what git and the repo's own tooling do with the agent's
 * other edits, laundering unreviewed changes through trusted automation.
 * Resolution-aware: a write through a symlinked directory is fenced on the
 * real path it would land on, not the spelled path. Resolution failures are
 * left to the executor, which re-resolves and classifies them itself.
 */
export async function assertAgentWritePathAllowed(args: {
  path: string;
  worktreeRoot: string;
  /**
   * False for a workspace attempt directory. It holds no git metadata, and asking git for its
   * hooksPath would run git, which walks up into any enclosing repository.
   */
  gitWorktree?: boolean;
}): Promise<void> {
  let resolved: ResolvedInsideWorktree;
  try {
    resolved = await resolveWriteTargetPath(args.path, args.worktreeRoot);
  } catch {
    return;
  }
  const relPath = path.relative(resolved.worktreeReal, resolved.resolved);
  if (isGitAutomationPath(relPath)) {
    throw new GitMetadataWriteDeniedError(
      `path denied by git-metadata fence: ${args.path} resolves into git metadata or hook automation`,
    );
  }
  if (args.gitWorktree === false) return;
  const hooksPath = await readConfiguredHooksPath(args.worktreeRoot);
  if (hooksPath !== null) {
    const hooksDir = await resolveHooksDir(resolved.worktreeReal, hooksPath);
    if (isInsideDir(hooksDir, resolved.resolved)) {
      throw new GitMetadataWriteDeniedError(
        `path denied by git-metadata fence: ${args.path} resolves into git metadata or hook automation (configured core.hooksPath)`,
      );
    }
  }
}

function normaliseLineNumber(value: number | null | undefined): number | null {
  return Number.isInteger(value) && (value ?? 0) > 0 ? (value ?? null) : null;
}

function sliceLines(text: string, line?: number | null, limit?: number | null): string {
  const startLine = normaliseLineNumber(line);
  const lineLimit = normaliseLineNumber(limit);

  if (startLine === null && lineLimit === null) {
    return text;
  }

  const lines = text.split("\n");
  const start = startLine !== null ? startLine - 1 : 0;
  const end = lineLimit !== null ? start + lineLimit : lines.length;
  let sliced = lines.slice(start, end).join("\n");
  const reachedEnd = end >= lines.length;

  if (!reachedEnd && !sliced.endsWith("\n")) {
    sliced += "\n";
  }
  if (reachedEnd && text.endsWith("\n") && !sliced.endsWith("\n")) {
    sliced += "\n";
  }

  return sliced;
}

function classifyFsPathError(err: FsPathError): ReadTextFileError {
  if (err.code === "outside_worktree") {
    return new ReadTextFileError("outside_worktree", err.message);
  }
  if (err.code === "not_found") {
    return new ReadTextFileError("not_found", err.message);
  }
  if (err.code === "worktree_missing") {
    return new ReadTextFileError("worktree_missing", err.message);
  }
  return new ReadTextFileError("io", err.message);
}

function readErrorToReadTextFileError(err: unknown, requested: string): ReadTextFileError {
  if (typeof err === "object" && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (code === "ENOENT") {
      return new ReadTextFileError("not_found", `file not found: ${requested}`);
    }
    const message = (err as { message?: unknown }).message;
    const detail = typeof message === "string" ? message : "unknown error";
    return new ReadTextFileError("io", `failed to read ${requested}: ${detail}`);
  }
  const detail = typeof err === "string" ? err : "unknown error";
  return new ReadTextFileError("io", `failed to read ${requested}: ${detail}`);
}

function truncateToReadBudget(content: string): string {
  if (Buffer.byteLength(content, "utf8") <= MAX_READ_BYTES) return content;
  return Buffer.from(content, "utf8").subarray(0, MAX_READ_BYTES).toString("utf8");
}

const UTF16_LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16_BE_BOM = Buffer.from([0xfe, 0xff]);
const UTF16_SCAN_WINDOW_BYTES = 8192;
// Every ASCII char in UTF-16 carries one NUL byte, so even a short credential
// literal puts the window well past this floor while plain text does not.
const UTF16_SCAN_MIN_NUL_BYTES = 8;

function startsWithBytes(buf: Buffer, prefix: Buffer): boolean {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

function looksLikeUtf16(buf: Buffer): boolean {
  if (startsWithBytes(buf, UTF16_LE_BOM) || startsWithBytes(buf, UTF16_BE_BOM)) return true;
  const window = buf.subarray(0, UTF16_SCAN_WINDOW_BYTES);
  return window.filter((byte): boolean => byte === 0).length >= UTF16_SCAN_MIN_NUL_BYTES;
}

function decodeAsUtf16(buf: Buffer): string {
  if (startsWithBytes(buf, UTF16_BE_BOM)) {
    const even = buf.subarray(0, buf.length - (buf.length % 2));
    const swapped = Buffer.from(even);
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  return buf.toString("utf16le");
}

// A credential literal survives UTF-16 encodings and stray NUL padding only
// if the scan looks at more than the UTF-8 view: BOM-marked or NUL-dense
// files get a UTF-16 decode, and every view also gets a NUL-stripped pass.
function bufferHasSensitiveContent(buf: Buffer): boolean {
  const text = buf.toString("utf8");
  if (hasSensitiveReadContent(text)) return true;
  if (hasSensitiveReadContent(text.replaceAll("\u0000", ""))) return true;
  return looksLikeUtf16(buf) && hasSensitiveReadContent(decodeAsUtf16(buf));
}

async function executeSensitiveRead(
  args: ReadTextFileArgs,
  real: string,
  worktreeReal: string,
  requested: string,
): Promise<ReadTextFileResult> {
  if (isSensitiveReadPath(path.relative(worktreeReal, real))) {
    throw new ReadTextFileError("sensitive", `path denied by sensitive-file policy: ${requested}`);
  }

  let stat;
  try {
    stat = await fs.stat(real);
  } catch (err) {
    throw readErrorToReadTextFileError(err, requested);
  }
  const verdictKey = denialVerdictKey(real, stat.size, stat.mtimeMs);
  if (denialVerdicts.has(verdictKey)) {
    throw new ReadTextFileError(
      "sensitive",
      `content denied by sensitive-file policy: ${requested}`,
    );
  }

  let buf: Buffer;
  try {
    buf = await fs.readFile(real);
  } catch (err) {
    throw readErrorToReadTextFileError(err, requested);
  }

  if (buf.byteLength > SENSITIVE_READ_SCAN_MAX_BYTES) {
    // Fail closed: content too large to scan cannot be vouched for.
    throw new ReadTextFileError(
      "sensitive",
      `content denied by sensitive-file policy: ${requested} exceeds the scan budget`,
    );
  }

  if (bufferHasSensitiveContent(buf)) {
    rememberDenial(verdictKey);
    throw new ReadTextFileError(
      "sensitive",
      `content denied by sensitive-file policy: ${requested}`,
    );
  }

  const text = buf.toString("utf8");
  return { content: truncateToReadBudget(sliceLines(text, args.line, args.limit)) };
}

export async function executeReadTextFile(
  args: ReadTextFileArgs,
  worktree: string,
  opts?: { denySensitiveReads?: boolean },
): Promise<ReadTextFileResult> {
  let resolved: string;
  let worktreeReal: string;
  try {
    ({ resolved, worktreeReal } = await resolveInsideWorktreePath(args.path, worktree));
  } catch (err) {
    if (err instanceof FsPathError) {
      throw classifyFsPathError(err);
    }
    throw err;
  }

  if (opts?.denySensitiveReads === true) {
    return await executeSensitiveRead(args, resolved, worktreeReal, args.path);
  }

  let buf: Buffer;
  try {
    buf = await fs.readFile(resolved);
  } catch (err) {
    throw readErrorToReadTextFileError(err, args.path);
  }

  return { content: truncateToReadBudget(sliceLines(buf.toString("utf8"), args.line, args.limit)) };
}
