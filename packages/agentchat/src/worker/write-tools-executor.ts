import type { IsolationRequirement } from "@penumbra/api-contract";
import type { HeavyJobGate, Logger, PermissionProfile } from "@penumbra/core";

import {
  FsPathError,
  renderSandboxExecProfile,
  resolveInsideWorktree,
  resolveSandboxDenyRoots,
} from "@penumbra/core";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path, { dirname, isAbsolute, relative, resolve } from "node:path";

import type { ToolCallContext } from "../sdk/adapter.js";
import type { IsolationEmit } from "./isolation-policy.js";
import type { PermissionCallback } from "./permission-callback.js";
import type { SandboxConfig } from "./sandbox-config.js";
import type { SandboxLeaseRecords } from "./sandbox-lease-record.js";
import type { ShadowHeavyRunner, ShadowPreparation } from "./shadow-heavy.js";
import type { ResolvedRemoteHeavyConfig } from "./testhost-executor.js";

import {
  analyzeHeavyCommand,
  assertSandboxExecAvailable,
  computeSandboxEnvKeys,
  spawnSandboxed,
  type SpawnSandboxedResult,
} from "./sandbox-spawn.js";
import {
  allocateTerminalSandbox,
  createTerminalSandboxTemplate,
  type TerminalSandboxProfileSpec,
  type TerminalSandboxTemplate,
} from "./terminal-sandbox.js";
import {
  EditAmbiguousError,
  EditMissError,
  IoError,
  NotAFileError,
  OperationRejectedError,
  OutsideWorktreeError,
  TerminalCapExceededError,
  TerminalNotFoundError,
} from "./write-tools-errors.js";

export interface AuditEmitter {
  emit(eventType: string, payload: unknown): Promise<void>;
}

export interface WriteToolsExecutorOpts {
  worktreeRoot: string;
  permissionCallback: PermissionCallback;
  auditEmitter: AuditEmitter;
  sandboxConfig: SandboxConfig;
  logger: Pick<Logger, "warn" | "info" | "debug" | "error">;
  /** Dispatch + handoff identity for audit emission and one-shot terminal scoping */
  handoffId: string;
  dispatchId: string;
  /**
   * Active permission profile. When set, terminal spawns are wrapped in
   * sandbox-exec with a write-deny SBPL profile over the worktree root — the
   * Layer B OS backstop behind the Layer A tool-call classifier. Fails closed
   * when sandbox-exec is unavailable.
   */
  permissionProfile?: PermissionProfile | null;
  /**
   * Extra mutable roots denied under the same profile (caller cwd, project
   * root, worktree fleet base) — a profile dispatch must not be able to write
   * outside the worktree just because terminal cwd resolution differs.
   */
  sandboxDenyRoots?: readonly string[];
  /** #713: the handoff's isolation intent, forwarded to the spawn sandbox. */
  isolationRequirement?: IsolationRequirement;
  /** #713: sink for sandbox.refused / sandbox.blocked events on the dispatch stream. */
  isolationEvents?: IsolationEmit;
  /**
   * Host-wide heavy-job gate (lock + memory floor) applied to terminal spawns
   * whose command classifies as lint / typecheck / test / build, so agent-run
   * heavy commands queue behind reconciler stages instead of driving the host
   * into a global OOM (penumbra#250).
   */
  heavyJobGate?: HeavyJobGate;
  /** Hot-reloading testhost-run config getter for terminal-heavy remote execution. */
  remoteHeavy?: () => ResolvedRemoteHeavyConfig | null;
  remoteShadow?: ShadowHeavyRunner;
  remoteLog?: Pick<Logger, "info" | "warn">;
  remoteRepo?: string;
  /** Lease records for this dispatch's llamactl sandbox runs. */
  leaseRecords?: SandboxLeaseRecords;
  /** False for a workspace attempt directory: no git metadata, so no gate may ask git. */
  gitWorktree?: boolean;
}

export interface ExitStatus {
  exitCode: number;
  signal: string | null;
}

export interface TerminalFailedAuditPayload {
  method: string;
  code: number;
  message: string;
  handoff_id?: string;
}

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

// An exited terminal whose output was never read may be reaped at the cap after this long.
const STALE_EXITED_TERMINAL_MS = 5 * 60_000;

interface TerminalHandle {
  terminal_id: string;
  argv: string[];
  cwd: string;
  output: string;
  truncated: boolean;
  exitStatus?: ExitStatus;
  exitedAt?: number;
  outputReadAfterExit: boolean;
  done: Promise<SpawnSandboxedResult>;
  controller: AbortController;
  startedAt: number;
}

interface TerminalSpawnRequest {
  argv: string[];
  cwd: string;
  outputMaxBytes: number;
  controller: AbortController;
  terminalSandbox?: TerminalSandboxProfileSpec;
  remotePreparation?: ShadowPreparation;
}

function extractText(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (!("text" in value)) return undefined;
  const text = value.text;
  return typeof text === "string" ? text : undefined;
}

function previewContent(content: unknown): string {
  return JSON.stringify(content).slice(0, 200);
}

function normalizeContentArray(content: readonly unknown[]): string {
  let result = "";
  for (const item of content) {
    if (typeof item === "string") {
      result += item;
      continue;
    }
    const text = extractText(item);
    if (text !== undefined) {
      result += text;
      continue;
    }
    throw new IoError(
      `invalid array element in content: ${typeof item}. content preview: ${previewContent(content)}`,
    );
  }
  return result;
}

export function normalizeWriteTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return normalizeContentArray(content);
  const text = extractText(content);
  if (text !== undefined) return text;
  throw new IoError(
    `invalid content type: ${typeof content}. content preview: ${previewContent(content)}`,
  );
}

export class WriteToolsExecutor {
  private readonly oneShots = new Map<string, TerminalHandle>();
  private pendingReservations = 0;
  private readonly pathLocks = new Map<string, Promise<void>>();
  private disposed = false;
  private denyRootsProfile: string | undefined;
  private terminalSandboxTemplate: Promise<TerminalSandboxTemplate> | undefined;

  constructor(private readonly opts: WriteToolsExecutorOpts) {}

  /** The dispatch worktree root, for boundary gates that fence on resolved paths. */
  get worktreeRoot(): string {
    return this.opts.worktreeRoot;
  }

  /** Whether the root is a git checkout. A workspace attempt directory is not. */
  get gitWorktree(): boolean {
    return this.opts.gitWorktree !== false;
  }

  private async terminalSandboxSpec(): Promise<TerminalSandboxProfileSpec | undefined> {
    const permissionProfileActive =
      this.opts.permissionProfile !== undefined && this.opts.permissionProfile !== null;
    const mode = this.opts.sandboxConfig.terminalSandbox;
    if (mode === undefined && !permissionProfileActive) return undefined;
    // Assert here (not inside spawnSandboxed) so sandbox-exec unavailability
    // rejects terminal/create itself instead of surfacing as a deferred
    // terminal failure on the first wait/output read.
    assertSandboxExecAvailable();
    // SBPL subpath rules match resolved paths; every root (worktreeRoot under
    // /var or any symlinked parent, plus caller/project extra roots) must be
    // realpath'd or the deny rules silently miss.
    const denyRoots = (): string[] =>
      permissionProfileActive
        ? resolveSandboxDenyRoots(this.opts.worktreeRoot, this.opts.sandboxDenyRoots)
        : [];
    if (mode === undefined) {
      this.denyRootsProfile ??= renderSandboxExecProfile(denyRoots());
      return { profile: this.denyRootsProfile, params: {}, cleanup: () => Promise.resolve() };
    }
    this.terminalSandboxTemplate ??= createTerminalSandboxTemplate({
      mode,
      worktreeRoot: this.opts.worktreeRoot,
      terminalPath: this.opts.sandboxConfig.path,
      permissionDenyRoots: denyRoots(),
    });
    return await allocateTerminalSandbox(await this.terminalSandboxTemplate);
  }

  async writeTextFile(
    args: { path: string; content: unknown },
    ctx: ToolCallContext,
  ): Promise<{ bytesWritten: number; sha256: string }> {
    const normalizedContent = normalizeWriteTextContent(args.content);
    await this.gate(ctx);
    const real = await this.resolvePath(args.path);
    return await this.withPathLock(real, async () => {
      let prev_sha256: string | null = null;
      try {
        const st = await stat(real);
        if (st.isDirectory()) throw new NotAFileError(`path is a directory: ${args.path}`);
        const existing = await readFile(real);
        prev_sha256 = createHash("sha256").update(existing).digest("hex");
      } catch (err) {
        if (err instanceof NotAFileError) throw err;
        if (errorCode(err) !== "ENOENT")
          throw new IoError(`failed to stat ${args.path}: ${errorMessage(err)}`);
      }

      await this.ensureParentDir(args.path, real);

      const tmp = `${real}.tmp.${randomUUID()}`;
      try {
        await writeFile(tmp, normalizedContent, "utf8");
        await rename(tmp, real);
      } catch (err) {
        throw new IoError(`failed to write ${args.path}: ${errorMessage(err)}`);
      }

      const sha256 = createHash("sha256").update(normalizedContent, "utf8").digest("hex");
      const bytesWritten = Buffer.byteLength(normalizedContent, "utf8");

      await this.opts.auditEmitter.emit("fs.write_applied", {
        path: args.path,
        bytes: bytesWritten,
        sha256,
        prev_sha256,
        handoff_id: this.opts.handoffId,
      });
      return { bytesWritten, sha256 };
    });
  }

  /**
   * FIFO in-process mutex keyed on resolved realpath. Serializes the
   * read→transform→rename critical section of writeTextFile/editTextFile
   * against concurrent ACP fs/write dispatches to the same path.
   */
  private async withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pathLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => next);
    this.pathLocks.set(key, chained);
    try {
      await prev;
      return await fn();
    } finally {
      release();
      if (this.pathLocks.get(key) === chained) {
        this.pathLocks.delete(key);
      }
    }
  }

  protected async resolvePath(p: string): Promise<string> {
    try {
      return await resolveInsideWorktree(p, this.opts.worktreeRoot);
    } catch (err) {
      if (!(err instanceof FsPathError)) throw err;
      if (err.code === "outside_worktree") throw new OutsideWorktreeError(err.message);
      if (err.code === "not_found") return await this.resolveMissingPath(p);
      if (err.code === "worktree_missing") throw err;
      throw new IoError(err.message);
    }
  }

  private async resolveWorktreeReal(): Promise<string> {
    const worktreeAbs = resolve(this.opts.worktreeRoot);
    try {
      return await realpath(worktreeAbs);
    } catch (err) {
      const code = errorCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new FsPathError(
          "worktree_missing",
          `worktree_missing: worktree does not exist: ${worktreeAbs}`,
        );
      }
      throw new IoError(`failed to resolve worktree: ${errorMessage(err)}`);
    }
  }

  private async resolveMissingPath(p: string): Promise<string> {
    const worktreeReal = await this.resolveWorktreeReal();
    const candidate = isAbsolute(p) ? resolve(p) : resolve(worktreeReal, p);
    const existingReal = await this.findExistingAncestor(candidate);
    if (existingReal) {
      const rel = relative(worktreeReal, existingReal);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        throw new OutsideWorktreeError(`path "${p}" resolves outside worktree`);
      }
    }
    return candidate;
  }

  private async findExistingAncestor(start: string): Promise<string | null> {
    let current = start;
    while (current !== dirname(current)) {
      try {
        return await realpath(current);
      } catch {
        current = dirname(current);
      }
    }
    return null;
  }

  protected async ensureParentDir(userPath: string, resolvedReal: string): Promise<void> {
    const parentDir = dirname(resolvedReal);
    try {
      const parentStat = await stat(parentDir);
      if (parentStat.isDirectory()) return;
      throw new IoError(`parent path is not a directory: ${userPath}`);
    } catch (err) {
      if (err instanceof IoError) throw err;
      if (errorCode(err) !== "ENOENT")
        throw new IoError(`failed to stat parent ${userPath}: ${errorMessage(err)}`);
    }

    const worktreeReal = await this.resolveWorktreeReal();
    const relativeTarget = relative(worktreeReal, resolvedReal);
    const parts = relativeTarget.split(path.sep).filter(Boolean);
    if (parts.length > 4) throw new IoError(`parent depth too deep for auto-create: ${userPath}`);
    await mkdir(parentDir, { recursive: true });
  }

  async editTextFile(
    args: { path: string; old_string: string; new_string: string; replace_all?: boolean },
    ctx: ToolCallContext,
  ): Promise<{ bytesAdded: number; bytesRemoved: number; sha256: string }> {
    await this.gate(ctx);
    if (args.old_string === "") throw new EditAmbiguousError("old_string is empty", Infinity);
    const real = await this.resolvePath(args.path);
    return await this.withPathLock(real, async () => {
      let existing: string;
      try {
        existing = await readFile(real, "utf8");
      } catch (err) {
        if (errorCode(err) === "ENOENT") throw new EditMissError(`file not found: ${args.path}`, 0);
        throw new IoError(`failed to read ${args.path}: ${errorMessage(err)}`);
      }
      const prev_sha256 = createHash("sha256").update(existing, "utf8").digest("hex");
      const oldBytes = Buffer.byteLength(args.old_string, "utf8");
      const newBytes = Buffer.byteLength(args.new_string, "utf8");

      if (args.old_string === args.new_string) {
        // no-op success; no event
        return { bytesAdded: 0, bytesRemoved: 0, sha256: prev_sha256 };
      }

      const occurrences = existing.split(args.old_string).length - 1;
      if (occurrences === 0)
        throw new EditMissError(
          `old_string not found in ${args.path}`,
          Buffer.byteLength(existing, "utf8"),
        );
      if (occurrences > 1 && !args.replace_all)
        throw new EditAmbiguousError(
          `old_string matches ${String(occurrences)} times`,
          occurrences,
        );

      const next = args.replace_all
        ? existing.split(args.old_string).join(args.new_string)
        : existing.replace(args.old_string, args.new_string);

      const tmp = `${real}.tmp.${randomUUID()}`;
      await writeFile(tmp, next, "utf8");
      await rename(tmp, real);

      const sha256 = createHash("sha256").update(next, "utf8").digest("hex");
      const replacements = args.replace_all ? occurrences : 1;
      const bytesAdded = newBytes * replacements;
      const bytesRemoved = oldBytes * replacements;

      await this.opts.auditEmitter.emit("fs.edit_applied", {
        path: args.path,
        bytes_added: bytesAdded,
        bytes_removed: bytesRemoved,
        sha256,
        prev_sha256,
        handoff_id: this.opts.handoffId,
      });
      return { bytesAdded, bytesRemoved, sha256 };
    });
  }

  private spawnTerminalProcess(request: TerminalSpawnRequest): Promise<SpawnSandboxedResult> {
    const terminalSandbox = request.terminalSandbox;
    const rawDone = spawnSandboxed({
      argv: request.argv,
      cwd: request.cwd,
      timeoutMs: this.opts.sandboxConfig.timeoutMs,
      outputMaxBytes: request.outputMaxBytes,
      signal: request.controller.signal,
      path: this.opts.sandboxConfig.path,
      ...(terminalSandbox === undefined
        ? {}
        : {
            sandboxProfile: terminalSandbox.profile,
            sandboxProfileParams: terminalSandbox.params,
            ...(terminalSandbox.seatTmp === undefined
              ? {}
              : { envOverride: { TMPDIR: terminalSandbox.seatTmp } }),
            ...(terminalSandbox.forceLocalReason === undefined
              ? {}
              : { forceLocalReason: terminalSandbox.forceLocalReason }),
          }),
      heavyJobGate: this.opts.heavyJobGate,
      worktreeRoot: this.opts.worktreeRoot,
      remoteHeavy: this.opts.remoteHeavy,
      remoteShadow: this.opts.remoteShadow,
      remotePreparation: request.remotePreparation,
      remoteLog: this.opts.remoteLog,
      remoteRepo: this.opts.remoteRepo,
      remoteTag: `penumbra:terminal:${this.opts.handoffId}`,
      isolationRequirement: this.opts.isolationRequirement,
      isolationEvents: this.opts.isolationEvents,
      leaseRecords: this.opts.leaseRecords,
    });
    return rawDone.finally(async () => {
      try {
        await terminalSandbox?.cleanup();
      } catch (err) {
        this.opts.logger.warn(`terminal sandbox cleanup failed: ${errorMessage(err)}`);
      }
    });
  }

  private reserveTerminalSlot(): void {
    if (this.oneShots.size + this.pendingReservations >= this.opts.sandboxConfig.maxConcurrent) {
      this.reapExitedTerminals();
    }
    if (this.oneShots.size + this.pendingReservations >= this.opts.sandboxConfig.maxConcurrent) {
      throw new TerminalCapExceededError(this.opts.sandboxConfig.maxConcurrent);
    }
    this.pendingReservations++;
  }

  async terminalCreate(
    args: { argv: string[]; cwd?: string; output_byte_limit?: number },
    ctx: ToolCallContext,
  ): Promise<{ terminal_id: string }> {
    this.reserveTerminalSlot();
    let registeredId: string | undefined;
    let remotePreparation: ShadowPreparation | undefined;
    try {
      await this.gate(ctx);
      const cwd = await this.resolveTerminalCwd(args.cwd);
      // A remote executor would run the command outside the selected Seatbelt profile.
      const config =
        this.opts.sandboxConfig.terminalSandbox === undefined ? this.opts.remoteHeavy?.() : null;
      const analysis =
        config?.backend === "shadow" && config.terminals ? analyzeHeavyCommand(args.argv) : null;
      if (config && analysis !== null && analysis.jobClass !== "build" && !analysis.background) {
        remotePreparation = this.opts.remoteShadow?.prepare(config, this.opts.worktreeRoot);
      }
      const terminal_id = randomUUID();
      const controller = new AbortController();
      const outputMaxBytes = args.output_byte_limit ?? this.opts.sandboxConfig.outputMaxBytes;
      const argv = args.argv;
      const terminalSandbox = await this.terminalSandboxSpec();

      const done = this.spawnTerminalProcess({
        argv,
        cwd,
        outputMaxBytes,
        controller,
        terminalSandbox,
        remotePreparation,
      });

      const handle: TerminalHandle = {
        terminal_id,
        argv,
        cwd,
        output: "",
        truncated: false,
        outputReadAfterExit: false,
        done,
        controller,
        startedAt: Date.now(),
      };
      this.oneShots.set(terminal_id, handle);
      registeredId = terminal_id;

      void done
        .finally(() => remotePreparation?.dispose())
        .then(async (r) => {
          handle.output = r.output;
          handle.truncated = r.truncated;
          handle.exitStatus = { exitCode: r.exitCode, signal: r.signal };
          handle.exitedAt = Date.now();
          await this.opts.auditEmitter.emit("terminal.exited", {
            terminal_id,
            exit_code: r.exitCode,
            signal: r.signal,
            output_bytes: Buffer.byteLength(r.output, "utf8"),
            output_truncated: r.truncated,
            duration_ms: r.durationMs,
            handoff_id: this.opts.handoffId,
            ...(r.executor !== undefined ? { executor: r.executor } : {}),
            ...(r.executorFallbackReason !== undefined
              ? { executor_fallback_reason: r.executorFallbackReason }
              : {}),
          });
          if (r.killReason) {
            await this.opts.auditEmitter.emit("terminal.killed", {
              terminal_id,
              reason: r.killReason,
              handoff_id: this.opts.handoffId,
            });
          }
        })
        .catch((err: unknown) => {
          this.opts.logger.error(`terminal tracking failed: ${errorMessage(err)}`);
        });

      // The child is already running and registered. Failing the create here
      // would hand the caller no terminal_id, so the slot could never be
      // released and the command would be reported as failed while it runs.
      try {
        await this.opts.auditEmitter.emit("terminal.spawned", {
          terminal_id,
          argv,
          cwd: cwd === this.opts.worktreeRoot ? "/" : path.relative(this.opts.worktreeRoot, cwd),
          env_keys: computeSandboxEnvKeys(
            terminalSandbox?.seatTmp === undefined
              ? undefined
              : { TMPDIR: terminalSandbox.seatTmp },
          ),
          handoff_id: this.opts.handoffId,
        });
      } catch (err) {
        this.opts.logger.warn(`terminal.spawned audit emit failed: ${errorMessage(err)}`);
      }

      return { terminal_id };
    } catch (err) {
      // Any throw after registration must not strand a slot the caller has no id for.
      if (registeredId !== undefined) {
        this.oneShots.get(registeredId)?.controller.abort();
        this.oneShots.delete(registeredId);
      }
      throw err;
    } finally {
      if (registeredId === undefined) remotePreparation?.dispose();
      this.pendingReservations--;
    }
  }

  /**
   * Drops exited, unreleased one-shot terminals whose output was read after
   * exit or that exited at least STALE_EXITED_TERMINAL_MS ago. Unread output
   * of a recently exited terminal is kept, so the caller hits the cap instead.
   */
  private reapExitedTerminals(): void {
    const now = Date.now();
    for (const [id, h] of this.oneShots) {
      if (!h.exitStatus || h.exitedAt === undefined) continue;
      if (h.outputReadAfterExit || now - h.exitedAt >= STALE_EXITED_TERMINAL_MS) {
        this.oneShots.delete(id);
        this.opts.logger.info(`reaped exited, unreleased terminal ${id}`);
      }
    }
  }

  async auditTerminalFailure(payload: TerminalFailedAuditPayload): Promise<void> {
    await this.opts.auditEmitter.emit("terminal.failed", {
      method: payload.method,
      code: payload.code,
      message: payload.message,
      handoff_id: payload.handoff_id ?? this.opts.handoffId,
    });
  }

  terminalOutput(args: {
    terminal_id: string;
  }): Promise<{ output: string; truncated: boolean; exit_status?: ExitStatus }> {
    const h = this.oneShots.get(args.terminal_id);
    if (!h) return Promise.reject(new TerminalNotFoundError(args.terminal_id));
    if (h.exitStatus) h.outputReadAfterExit = true;
    return Promise.resolve({
      output: h.output,
      truncated: h.truncated,
      exit_status: h.exitStatus,
    });
  }

  async terminalWaitForExit(args: { terminal_id: string }): Promise<{ exit_status: ExitStatus }> {
    const h = this.oneShots.get(args.terminal_id);
    if (!h) throw new TerminalNotFoundError(args.terminal_id);
    const r = await h.done;
    return { exit_status: { exitCode: r.exitCode, signal: r.signal } };
  }

  async terminalRelease(args: { terminal_id: string }): Promise<void> {
    const h = this.oneShots.get(args.terminal_id);
    if (!h) return;
    if (!h.exitStatus) {
      h.controller.abort();
      try {
        await h.done;
      } catch {
        /* swallow */
      }
    }
    this.oneShots.delete(args.terminal_id);
  }

  async terminalKill(args: { terminal_id: string }): Promise<void> {
    const h = this.oneShots.get(args.terminal_id);
    if (!h) throw new TerminalNotFoundError(args.terminal_id);
    h.controller.abort();
    await this.opts.auditEmitter.emit("terminal.killed", {
      terminal_id: args.terminal_id,
      reason: "operator",
      handoff_id: this.opts.handoffId,
    });
  }

  /** Idempotent. Called from dispatcher cleanup hook. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const h of this.oneShots.values()) {
      if (!h.exitStatus) {
        h.controller.abort();
        await this.opts.auditEmitter.emit("terminal.killed", {
          terminal_id: h.terminal_id,
          reason: "dispatch_end",
          handoff_id: this.opts.handoffId,
        });
      }
    }
    this.oneShots.clear();
  }

  /** Runs the permission callback and throws OperationRejectedError on reject. */
  protected async gate(ctx: ToolCallContext): Promise<void> {
    const decision = await this.opts.permissionCallback(ctx);
    if (decision !== "approve")
      throw new OperationRejectedError(`permission denied: ${ctx.toolName}`);
  }

  /** Test seam — exposes the one-shot map for assertions only. */
  get __oneShotTerminals(): Map<string, TerminalHandle> {
    return this.oneShots;
  }

  private async resolveTerminalCwd(cwdArg?: string): Promise<string> {
    const useWorktreeRoot = !cwdArg || cwdArg === "." || cwdArg === "/";
    const effectiveCwd = useWorktreeRoot ? this.opts.worktreeRoot : cwdArg;

    try {
      const resolved = await resolveInsideWorktree(effectiveCwd, this.opts.worktreeRoot);
      return useWorktreeRoot ? this.opts.worktreeRoot : resolved;
    } catch (err) {
      if (err instanceof FsPathError) {
        if (err.code === "outside_worktree") throw new OutsideWorktreeError(err.message);
        if (err.code === "worktree_missing") throw err;
        throw new IoError(err.message);
      }
      throw new IoError(`bad cwd: ${errorMessage(err)}`);
    }
  }
}
