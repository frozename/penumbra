import { shellArgvMayWriteFiles, shellCommandMayWriteFiles } from "@penumbra/core";
import {
  shellArgvHasDeliberateWait,
  shellCommandHasDeliberateWait,
} from "@penumbra/core/permissions/shell-wait-detector";
import { createHash } from "node:crypto";
import os from "node:os";

const MAX_TOOL_SIGNATURES = 256;
const MAX_SIGNATURE_TIMES = 64;
const TMP_PATH_RE = /(?:\/private)?\/(?:tmp|var\/folders\/[^\s'"\\]+?\/T)\/[^\s'"\\<>|;&)]+/g;
const MKTEMP_TOKEN_RE = /\btmp\.[A-Za-z0-9]{10}\b/g;
const TMP_PATH_PLACEHOLDER = "/tmp/__TMP__";

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function temporaryPathReplacement(match: string): string {
  const basename = match.split("/").pop() ?? "";
  const dotAt = basename.lastIndexOf(".");
  const extension = dotAt > 0 ? basename.slice(dotAt + 1) : "";
  return /^[A-Za-z0-9_-]{1,5}$/.test(extension)
    ? `${TMP_PATH_PLACEHOLDER}.${extension}`
    : TMP_PATH_PLACEHOLDER;
}

function osTmpdirPathRe(): RegExp | null {
  const root = os.tmpdir().replaceAll("\\", "/").replaceAll(/\/+$/g, "");
  if (!root.startsWith("/")) return null;
  return new RegExp(`${escapeRegExp(root)}/[^\\s'"\\\\<>|;&)]+`, "g");
}

const OS_TMPDIR_PATH_RE = osTmpdirPathRe();

function normalizeTemporaryPathTokens(value: string): string {
  const withOsTmp =
    OS_TMPDIR_PATH_RE === null
      ? value
      : value.replaceAll(OS_TMPDIR_PATH_RE, temporaryPathReplacement);
  return withOsTmp
    .replaceAll(TMP_PATH_RE, temporaryPathReplacement)
    .replaceAll(MKTEMP_TOKEN_RE, TMP_PATH_PLACEHOLDER);
}

function canonicalize(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return normalizeTemporaryPathTokens(value);
  if (typeof value !== "object" || value === null) return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, seen));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    out[key] = canonicalize(record[key], seen);
  }
  return out;
}

export function stableStringify(value: unknown): string {
  try {
    const serialized: unknown = JSON.stringify(canonicalize(value));
    return typeof serialized === "string" ? serialized : "undefined";
  } catch {
    return Object.prototype.toString.call(value);
  }
}

export function completedToolSignature(
  toolName: string | null,
  input: unknown,
  output: unknown,
  status: string | undefined,
): string {
  const tool = toolName !== null && toolName.length > 0 ? toolName : "<unknown>";
  const outputKey =
    output === undefined ? `status:${status ?? "unknown"}` : `output:${stableStringify(output)}`;
  return createHash("sha256")
    .update(`${tool}\0${stableStringify(input)}\0${outputKey}`, "utf8")
    .digest("hex");
}

const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "fs.write_text_file",
  "fs_write_text_file",
  "fs/write_text_file",
  "fs.write",
  "fs_write",
  "fs/write",
  "fs.edit_text_file",
  "fs_edit_text_file",
  "fs/edit_text_file",
  "fs.edit",
  "fs_edit",
  "fs/edit",
  "write",
  "write_file",
  "write file",
  "edit",
  "edit_file",
  "edit file",
  "apply_patch",
  "str_replace",
]);

const COMMAND_TOOL_NAMES: ReadonlySet<string> = new Set([
  "terminal.create",
  "terminal_create",
  "terminal/create",
  "fs.exec",
  "fs_exec",
  "fs/exec",
  "shell.run",
  "shell_run",
  "bash",
  "execute",
  "process",
]);

interface CommandCandidates {
  shells: string[];
  argvs: string[][];
}

function shellCandidates(input: Record<string, unknown>): string[] {
  const shells: string[] = [];
  for (const key of ["cmd", "command", "input", "code"]) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) shells.push(value);
  }
  return shells;
}

function argvCandidates(input: Record<string, unknown>): string[][] {
  const argvs: string[][] = [];
  for (const key of ["argv", "args"]) {
    const value = input[key];
    if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string")) {
      argvs.push(value);
    }
  }
  return argvs;
}

function commandCandidatesFromRawInput(rawInput: unknown): CommandCandidates {
  if (typeof rawInput === "string") {
    return rawInput.length > 0 ? { shells: [rawInput], argvs: [] } : { shells: [], argvs: [] };
  }
  if (typeof rawInput !== "object" || rawInput === null) return { shells: [], argvs: [] };
  const input = rawInput as Record<string, unknown>;
  return { shells: shellCandidates(input), argvs: argvCandidates(input) };
}

const ACP_FILE_CHANGE_KINDS: ReadonlySet<string> = new Set(["delete", "edit", "move"]);
const ACP_WRITE_TITLE_RE = /^(?:created|deleted|edited|moved|wrote)(?:\s|$)/;
const ACP_COMMAND_TITLE_RE = /^ran\s(.+)$/i;
const DELIBERATE_WAIT_RUNTIME_MS = 20_000;

function acpCommandFromTitle(toolName: string | null): string | null {
  if (toolName === null) return null;
  const match = ACP_COMMAND_TITLE_RE.exec(toolName.trim());
  const command = match?.[1]?.trim();
  if (command === undefined || command.length === 0) return null;
  return command.startsWith("`") && command.endsWith("`") && command.length > 1
    ? command.slice(1, -1)
    : command;
}

function commandCandidates(toolName: string | null, input: unknown): CommandCandidates {
  const candidates = commandCandidatesFromRawInput(input);
  const titleCommand = acpCommandFromTitle(toolName);
  if (titleCommand === null) return candidates;
  return { shells: [...candidates.shells, titleCommand], argvs: candidates.argvs };
}

function isCommandTool(toolName: string | null, toolKind: string | null | undefined): boolean {
  if (toolKind?.toLowerCase() === "execute") return true;
  if (toolName === null) return false;
  const normalized = toolName.toLowerCase();
  return COMMAND_TOOL_NAMES.has(normalized) || acpCommandFromTitle(toolName) !== null;
}

function acpKindMayChangeFiles(toolKind: string | null | undefined): boolean {
  return (
    toolKind !== null && toolKind !== undefined && ACP_FILE_CHANGE_KINDS.has(toolKind.toLowerCase())
  );
}

function toolNameMayChangeFiles(toolName: string | null): boolean {
  if (toolName === null) return false;
  const normalized = toolName.toLowerCase();
  return WRITE_TOOL_NAMES.has(normalized) || ACP_WRITE_TITLE_RE.test(normalized.trim());
}

export function toolMayChangeFiles(
  toolName: string | null,
  input: unknown,
  toolKind?: string | null,
): boolean {
  if (acpKindMayChangeFiles(toolKind)) return true;
  if ((toolKind === null || toolKind === undefined) && toolNameMayChangeFiles(toolName))
    return true;
  if (toolKind !== null && toolKind !== undefined && toolKind.toLowerCase() !== "execute")
    return false;
  if (!isCommandTool(toolName, toolKind)) return false;
  const candidates = commandCandidates(toolName, input);
  return (
    candidates.shells.some((shell) => shellCommandMayWriteFiles(shell)) ||
    candidates.argvs.some((argv) => shellArgvMayWriteFiles(argv))
  );
}

export type ToolWaitClassification = "command_wait" | "long_runtime";

export function classifyToolWait(
  toolName: string | null,
  input: unknown,
  runtimeMs: number | null,
  toolKind?: string | null,
): ToolWaitClassification | null {
  if (!isCommandTool(toolName, toolKind)) return null;
  const candidates = commandCandidatesFromRawInput(input);
  for (const shell of candidates.shells) {
    if (shellCommandHasDeliberateWait(shell)) return "command_wait";
  }
  for (const argv of candidates.argvs) {
    if (shellArgvHasDeliberateWait(argv)) return "command_wait";
  }
  if (runtimeMs !== null && runtimeMs >= DELIBERATE_WAIT_RUNTIME_MS) return "long_runtime";
  return null;
}

export interface ToolSignatureObservation {
  unseen: boolean;
  consecutiveCount: number;
  windowCount: number;
  fileChanging: boolean;
}

export class CompletedToolSignatureTracker {
  private readonly entries = new Map<string, number[]>();
  private lastSignature: string | null = null;
  private consecutiveCount = 0;

  constructor(
    private readonly windowMs: number,
    private readonly repeatLimit: number,
  ) {}

  observe(
    signature: string,
    fileChanging: boolean,
    now: number,
    countRepeat = true,
  ): ToolSignatureObservation {
    if (!countRepeat) return this.observeExempt(signature, fileChanging);
    if (fileChanging) return this.observeFileChanging(signature);
    return this.observeCounted(signature, now);
  }

  private observeExempt(signature: string, fileChanging: boolean): ToolSignatureObservation {
    const existing = this.entries.get(signature);
    const unseen = existing === undefined;
    if (!unseen) this.entries.delete(signature);
    this.entries.set(signature, existing ?? []);
    this.evictOldest();
    return { unseen, consecutiveCount: 0, windowCount: 0, fileChanging };
  }

  private observeFileChanging(signature: string): ToolSignatureObservation {
    const unseen = !this.entries.has(signature);
    for (const [key] of this.entries) this.entries.set(key, []);
    if (!unseen) this.entries.delete(signature);
    this.entries.set(signature, []);
    this.evictOldest();
    this.lastSignature = null;
    this.consecutiveCount = 0;
    return { unseen, consecutiveCount: 0, windowCount: 0, fileChanging: true };
  }

  private observeCounted(signature: string, now: number): ToolSignatureObservation {
    const existing = this.entries.get(signature);
    const unseen = existing === undefined;
    if (existing !== undefined) this.entries.delete(signature);
    const times = existing ?? [];
    times.push(now);
    while (times.length > 0 && now - (times[0] ?? now) > this.windowMs) times.shift();
    if (times.length > MAX_SIGNATURE_TIMES) times.splice(0, times.length - MAX_SIGNATURE_TIMES);
    this.entries.set(signature, times);
    this.evictOldest();

    this.consecutiveCount = signature === this.lastSignature ? this.consecutiveCount + 1 : 1;
    this.lastSignature = signature;
    return {
      unseen,
      consecutiveCount: this.consecutiveCount,
      windowCount: times.length,
      fileChanging: false,
    };
  }

  private evictOldest(): void {
    while (this.entries.size > MAX_TOOL_SIGNATURES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
    this.lastSignature = null;
    this.consecutiveCount = 0;
  }
}
