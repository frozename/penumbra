// Contract acceptance probe 2026-08-27: verified status round-trips.
import * as core from "@penumbra/core";
import {
  type HandoffRow,
  type HeavyJobGate,
  type HeavyJobGateEntry,
  ISOLATED_INSTALL_CACHE_KEY,
  isResourceKill,
  isResourceScopeLaunchFailure,
  type Logger,
  type ProjectEntry,
  type ReconcileMode,
  type Settings,
  type VerifyArgv,
  type WorktreeCommandRunner,
  type WorktreeCommandRunnerOptions,
  type WorktreeHandle,
  type WorktreeManager,
  wrapResourceScopeArgv,
} from "@penumbra/core";
import { hooklessGitEnv } from "@penumbra/core/worktree/git-hooks";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type {
  ShardPilotHandle,
  ShardPilotPort,
  ShardPilotScope,
} from "./reconciler-shard-pilot.js";
import type { RuntimeThoughtsConfig } from "./thought-config.js";

import { PenumbraHttpError } from "../penumbra-client.js";
import { scopeDiffToPackages } from "./affected-packages.js";
import {
  type BunTestReport,
  isKnownBunTeardownPanicPass,
  parseBunTestReport,
} from "./bun-test-output.js";
import {
  createDispatchPR,
  PRBaseUnavailableError,
  renderDispatchPRBody,
} from "./github-pr-helper.js";
import { classifyHeavyCommand, isProjectBuildTypecheck } from "./sandbox-spawn.js";
import {
  remoteArgvFor,
  type RemoteHeavyClass,
  type RemoteHeavyRunner,
  type RemoteHeavyRunResult,
} from "./testhost-executor.js";
import {
  runThoughtAnalyzer,
  type ThoughtAnalyzerDeps,
  type ThoughtRow,
} from "./thought-analyzer.js";

export const MERGE_RESULT_STATUSES = Object.freeze([
  "cancelled",
  "merged",
  "rebased",
  "rebase_conflict",
  "verified",
  "red_confirmed",
  "test_failed",
  "typecheck_failed",
  "pr_opened",
  "pr_creation_failed",
  "no_changes",
] as const);

export interface MergeResult {
  status: (typeof MERGE_RESULT_STATUSES)[number];
  progressReported?: boolean;
  conflict_files?: string[];
  regression_summary?: string;
  timed_out?: boolean;
  worktree_dirty?: boolean;
  pr_url?: string;
  pr_number?: number;
  error_code?:
    | "invalid_branch_base"
    | "invalid_branch"
    | "invalid_test_package_path"
    | "pr_base_unavailable";
  verification_environment_error?: true;
  /** A verification command was SIGKILLed outside penumbra (scope MemoryMax / host OOM). */
  resource_killed?: true;
  /** The host-wide heavy-stage lock or memory admission floor was not reached in time. */
  resource_admission_timeout?: true;
}

type CheckStatus = "pass" | "fail" | "skipped" | "error";

export interface ReconcilerVerdict {
  handoff_id: string;
  conversation_id: string;
  branch: string;
  head_sha: string;
  base_sha: string;
  typecheck: CheckStatus;
  tests: CheckStatus;
  files_changed: number;
  lines_added: number;
  lines_deleted: number;
  ff_mergeable: boolean;
  rebase_required: boolean;
  rebase_attempted: boolean;
  rebase_result: "success" | "conflict" | "skipped" | "success_local_only";
  rebase_conflict_files?: string[];
  rebased_branch?: string;
  pr_url: string | null;
  verified_at: string;
  duration_ms: number;
  summary: string;
  progressReported?: boolean;
}

class Mutex {
  private last: Promise<void> = Promise.resolve();

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.last;
    let release!: () => void;
    this.last = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await prev;
    } catch {
      // swallow upstream errors so we still acquire
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

const globalMergeLock = new Mutex();
const testBaselineCache = new Map<string, Promise<BunTestCommandOutcome>>();

export interface ReconcilerDeps {
  worktreeManager: WorktreeManager;
  postProgress: (handoffId: string, payload: Record<string, unknown>) => Promise<void>;
  notifyResult?: (handoffId: string, result: MergeResult) => Promise<void> | void;
  captureResult?: (handoffId: string, result: MergeResult) => Promise<void> | void;
  emitVerdict?: (verdict: ReconcilerVerdict) => Promise<void> | void;
  log: Logger;
  mainRepoDir: string;
  reconcilerAutoRebase?: boolean;
  /** Per-project merge-reconciler mode; omitted means "full". */
  reconcileModeFor?: (projectId: string | undefined) => ReconcileMode;
  /** Per-project auto_rebase override; undefined falls back to reconcilerAutoRebase. */
  autoRebaseFor?: (projectId: string | undefined) => boolean | undefined;
  /** Per-project gate commands; undefined keeps the built-in bun typecheck and bun test stages. */
  verifyCommandsFor?: (projectId: string | undefined) => VerifyArgv | undefined;
  /** Per-project package_manager for the test-baseline install; undefined detects the lockfile. */
  packageManagerFor?: (projectId: string | undefined) => PackageManager | undefined;
  rebaseScratchRoot?: string;
  getHandoff: (handoffId: string) => Promise<HandoffRow | null>;
  createDispatchPR?: typeof createDispatchPR;
  exec?: (
    argv: string[],
    options: ReconcilerExecOptions,
  ) => Promise<{ stdout: string; stderr: string }>;
  thoughtsConfig?: RuntimeThoughtsConfig;
  thoughtAnalyzerDeps?: ThoughtAnalyzerDeps;
  runThoughtAnalyzer?: typeof runThoughtAnalyzer;
  listThoughtEvents?: (handoffId: string) => Promise<ThoughtRow[]>;
  getParentHandoffId?: (handoffId: string) => Promise<string | null>;
  settings?: Pick<Settings, "reconcileTypecheckTimeoutSec" | "reconcileTestTimeoutSec">;
  /** Serializes heavy stages host-wide and waits for the memory floor first. */
  heavyStageGate?: HeavyJobGate;
  /** Remote heavy executor (testhost-run). Getter so config reloads apply; null/undefined = today's behaviour. */
  remoteHeavyRunner?: () => RemoteHeavyRunner | null;
  /** Shadow-only sharded re-run of the scoped test leg; never changes the reconcile result. */
  shardPilot?: () => ShardPilotPort | null;
}

export class HeavyGateAdmissionError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "HeavyGateAdmissionError";
  }
}

class TestStageDeadlineExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestStageDeadlineExhaustedError";
  }
}

type PackageManager = NonNullable<ProjectEntry["package_manager"]>;

type ReconcilerExecOptions = Pick<
  WorktreeCommandRunnerOptions,
  "cwd" | "timeout" | "maxBuffer" | "encoding" | "signal" | "env" | "stdio"
> & { cwd: string };

type CoreIsolatedProvisioning = typeof core & {
  ISOLATED_INSTALL_CACHE_KEY?: string;
  prepareEscapingFileDependencyLinks: (mainRepoRoot: string, worktreeRoot: string) => void;
  provisionLocalCache: (mainRepoRoot: string, worktreeRoot: string) => void;
  materializeWorkspaceLinks: (worktreeRoot: string) => void;
  runIsolatedInstall: (
    wtPath: string,
    opts?: {
      runner?: WorktreeCommandRunner;
      signal?: AbortSignal;
      timeoutMs?: number;
      packageManager?: PackageManager;
    },
  ) => Promise<void>;
};

interface RebaseOutcome {
  attempted: boolean;
  result: "success" | "conflict" | "skipped" | "success_local_only";
  conflictFiles?: string[];
  rebasedBranch?: string;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

interface BunTestCommandOutcome {
  timedOut: boolean;
  envFailure: boolean;
  resourceKilled: boolean;
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  report: BunTestReport;
}

interface CommandRun {
  pid?: number;
  promise: Promise<CommandResult>;
  cancel: () => void;
}

interface LocalCommandOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  skipResourceScope?: true;
}

type CommandArgs = [string, ...string[]];

const REF_TOKEN_RE = /^[A-Za-z0-9._/^~-]{1,200}$/;
const TEST_PACKAGE_PATH_RE = /^[a-zA-Z0-9._/-]{1,200}$/;
const PACKAGE_ROOT_RE = /^[a-zA-Z0-9._/-]{1,200}$/;

function hasForbiddenRefChars(value: string): boolean {
  return value.includes("\0") || value.includes("\n") || value.includes("\r");
}

function isValidGitRefToken(token: string): boolean {
  if (token.length === 0 || token.length > 200) return false;
  if (token.startsWith("-")) return false;
  if (token.includes("../")) return false;
  if (token.includes("..")) return false;
  if (hasForbiddenRefChars(token)) return false;
  return REF_TOKEN_RE.test(token);
}

function isValidGitRef(ref: string): boolean {
  const value = ref.trim();
  if (value.length === 0) return false;
  if (value.startsWith("--")) return false;
  if (hasForbiddenRefChars(value)) return false;

  const tripleIdx = value.indexOf("...");
  if (tripleIdx !== -1) {
    if (tripleIdx !== value.lastIndexOf("...")) return false;
    const left = value.slice(0, tripleIdx);
    const right = value.slice(tripleIdx + 3);
    return isValidGitRefToken(left) && isValidGitRefToken(right);
  }

  const doubleIdx = value.indexOf("..");
  if (doubleIdx !== -1) {
    if (doubleIdx !== value.lastIndexOf("..")) return false;
    const left = value.slice(0, doubleIdx);
    const right = value.slice(doubleIdx + 2);
    return isValidGitRefToken(left) && isValidGitRefToken(right);
  }

  return isValidGitRefToken(value);
}

function isValidTestPackagePath(path: string): boolean {
  if (!TEST_PACKAGE_PATH_RE.test(path)) return false;
  if (path.includes("..")) return false;
  if (path.startsWith("-")) return false;
  if (path.split("/").some((segment) => segment.startsWith("-"))) return false;
  return true;
}

function isValidPackageRoot(path: string): boolean {
  if (!PACKAGE_ROOT_RE.test(path)) return false;
  if (path.includes("..")) return false;
  if (!path.startsWith("packages/")) return false;
  if (path.split("/").some((segment) => segment.startsWith("-"))) return false;
  return true;
}

class CommandFailure extends Error {
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(opts: {
    message: string;
    exitCode: number | null;
    signal?: string | null;
    stdout: string;
    stderr: string;
  }) {
    super(opts.message);
    this.name = "CommandFailure";
    this.code = opts.exitCode;
    this.signal = opts.signal ?? null;
    this.stdout = opts.stdout;
    this.stderr = opts.stderr;
  }
}

interface CommandErrorInfo {
  exitCode: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function commandErrorInfo(err: unknown): CommandErrorInfo {
  if (typeof err === "object" && err !== null) {
    const e = err as { code?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      exitCode: typeof e.code === "number" ? e.code : -1,
      signal: typeof e.signal === "string" ? e.signal : null,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
    };
  }
  return { exitCode: -1, signal: null, stdout: "", stderr: "" };
}

// Empty stdout and stderr means verification never produced a real diagnostic
// signal; treat it as an environment fault, not dispatched-code failure. So is
// systemd-run failing to start the job scope.
function isVerificationEnvironmentFailure(info: CommandErrorInfo): boolean {
  return (
    (info.stdout.trim() === "" && info.stderr.trim() === "") ||
    (info.exitCode === 1 && isResourceScopeLaunchFailure(info.stderr))
  );
}

// Timeouts never reach here (runCommand settles before its own SIGKILL lands),
// so a SIGKILL / 137 is a scope MemoryMax or host OOM kill.
function isResourceKilledCommand(info: CommandErrorInfo): boolean {
  return isResourceKill({ exitCode: info.exitCode, signal: info.signal });
}

const RESOURCE_KILL_DETAIL = "SIGKILLed outside penumbra (job scope MemoryMax or host OOM)";

/** Small wrapper so command construction stays type-safe at call sites. */
function toCommandArgs(file: string, args: string[]): CommandArgs {
  return [file, ...args];
}

function noop(): void {
  // intentionally empty: used as a cancel-shim when the command is mocked
}

function startCommand(argv: CommandArgs, cwd: string, options: LocalCommandOptions): CommandRun {
  const [file, ...args] = argv;

  // git calls are light; only bun (tsc, tests) runs in a memory-capped scope.
  const spawnArgv =
    file === "git" || options.skipResourceScope
      ? argv
      : wrapResourceScopeArgv(argv, { label: `reconcile-${file}` });
  // Penumbra's own host-side git never runs repository hooks: the reconciler
  // checks out, rebases and pushes agent-owned refs whose trees may carry
  // package.json-embedded hook configs the path fence cannot see.
  const proc = spawn(spawnArgv[0] ?? file, spawnArgv.slice(1), {
    cwd,
    env: file === "git" ? hooklessGitEnv() : options.env,
    shell: false,
    detached: process.platform !== "win32",
  });
  const cancel = (): void => {
    if (proc.pid) {
      try {
        if (process.platform !== "win32") process.kill(-proc.pid, "SIGKILL");
        else proc.kill("SIGKILL");
      } catch {
        // The process group may have already exited.
      }
    }
    // An escaped descendant can keep these pipes open after the kill.
    proc.stdout.destroy();
    proc.stderr.destroy();
  };

  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const maxBuffer = options.maxBuffer ?? Infinity;

  proc.stdout.on("data", (d: Buffer) => {
    stdoutBytes += d.length;
    if (stdoutBytes > maxBuffer) cancel();
    else stdout += d.toString();
  });
  proc.stderr.on("data", (d: Buffer) => {
    stderrBytes += d.length;
    if (stderrBytes > maxBuffer) cancel();
    else stderr += d.toString();
  });

  return {
    pid: proc.pid,
    promise: new Promise<CommandResult>((resolve, reject) => {
      proc.once("close", (code, signal) => {
        if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
          reject(new Error(`Command exceeded maxBuffer: ${argv.join(" ")}`));
        } else if (code === 0) {
          resolve({ stdout, stderr });
        } else {
          reject(
            new CommandFailure({
              message: `Command failed with ${signal ? `signal ${signal}` : `code ${String(code)}`}: ${argv.join(" ")}`,
              exitCode: code,
              signal,
              stdout,
              stderr,
            }),
          );
        }
      });

      proc.once("error", (err) => {
        reject(err);
      });
    }),
    cancel,
  };
}

async function runCommand(
  argv: CommandArgs,
  cwd: string,
  log: Logger,
  exec: ReconcilerDeps["exec"],
  timeoutSeconds?: number,
  options: LocalCommandOptions = {},
): Promise<CommandResult & { timedOut?: boolean }> {
  const { signal } = options;
  return await whileActive(signal, async () => {
    const run: CommandRun = exec
      ? { promise: exec(argv, { cwd, ...(signal ? { signal } : {}) }), cancel: noop }
      : startCommand(argv, cwd, options);
    if (!signal && timeoutSeconds === undefined) return await run.promise;
    const interrupted = Promise.withResolvers<CmdResultWithTimeout>();
    const onAbort = (): void => {
      run.cancel();
      interrupted.reject(new ReconcileCancelled());
    };
    const timeout =
      timeoutSeconds === undefined
        ? undefined
        : setTimeout(() => {
            log.warn(
              { cmd: argv.join(" "), pid: run.pid },
              "command timed out, killing process group",
            );
            run.cancel();
            interrupted.resolve({ stdout: "", stderr: "", timedOut: true });
          }, timeoutSeconds * 1000);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal?.aborted) onAbort();
      return await Promise.race([run.promise, interrupted.promise]);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  });
}

function parseShortStat(shortStat: string): {
  filesChanged: number;
  linesAdded: number;
  linesDeleted: number;
} {
  const filesChangedMatch = /(\d+)\s+files?\s+changed/.exec(shortStat);
  const linesAddedMatch = /(\d+)\s+insertions?\(\+\)/.exec(shortStat);
  const linesDeletedMatch = /(\d+)\s+deletions?\(-\)/.exec(shortStat);
  const pickCount = (m: RegExpExecArray | null): number => {
    const raw = m?.[1];
    return raw === undefined ? 0 : Number.parseInt(raw, 10);
  };
  return {
    filesChanged: pickCount(filesChangedMatch),
    linesAdded: pickCount(linesAddedMatch),
    linesDeleted: pickCount(linesDeletedMatch),
  };
}

interface TypecheckDiagnostic {
  file: string;
  line: number;
  col: number;
  code: string;
  message: string;
}

const TYPECHECK_ERROR_RE = /^([^\s:(]+\.tsx?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(\S.*)$/gm;

function parseTypecheckDiagnostics(output: string): TypecheckDiagnostic[] {
  const diagnostics: TypecheckDiagnostic[] = [];
  TYPECHECK_ERROR_RE.lastIndex = 0;
  for (const match of output.matchAll(TYPECHECK_ERROR_RE)) {
    const [, file, line, col, code, message] = match;
    if (!file || !line || !col || !code || !message) continue;
    diagnostics.push({
      file,
      line: Number.parseInt(line, 10),
      col: Number.parseInt(col, 10),
      code,
      message,
    });
  }
  return diagnostics;
}

function formatTypecheckDiagnostics(diagnostics: TypecheckDiagnostic[]): string {
  const visible = diagnostics
    .slice(0, 20)
    .map(
      (diag) =>
        `${diag.file}:${String(diag.line)}:${String(diag.col)} ${diag.code}: ${diag.message}`,
    );
  if (diagnostics.length > 20) {
    visible.push(`... (${String(diagnostics.length - 20)} more)`);
  }
  return visible.join("\n");
}

interface WorkspacePackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface ReconcileState {
  typecheckStatus: CheckStatus;
  testStatus: CheckStatus;
  diffStats: { filesChanged: number; linesAdded: number; linesDeleted: number };
  rebaseOutcome: RebaseOutcome;
  affectedPackages: string[] | null;
  deletedPackages: string[];
  packagesToBuild: string[] | null;
  changedFiles: Set<string>;
  runRootTestShard: boolean;
  testCommandUsed: string;
}

interface ReconcileSnapshot {
  baseTipSha: string;
  branchHeadSha: string;
  mergeBaseSha: string;
  diffSpec: string;
}

interface ReconcileRequest {
  deps: ReconcilerDeps;
  handoffId: string;
  signal?: AbortSignal;
}

interface ReconcileCtx extends ReconcileRequest {
  handoff: HandoffRow | null;
  mode: ReconcileMode;
  projectId: string | undefined;
  verify: VerifyArgv | undefined;
  wt: WorktreeHandle;
  baseRef: string;
  repoDir: string;
  snapshot: ReconcileSnapshot | null;
  startedAtMs: number;
  packageJsonCache: Map<string, WorkspacePackageJson | null>;
  state: ReconcileState;
  heavyStage?: {
    stage: "tests" | "typecheck";
    ensureLocal(): Promise<void>;
    remote: RemoteHeavyRunner | null;
  };
}

type CmdResultWithTimeout = CommandResult & { timedOut?: boolean; truncated?: boolean };

class ReconcileCancelled extends Error {
  readonly code = "ABORT_ERR";
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ReconcileCancelled();
}

async function whileActive<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  throwIfCancelled(signal);
  try {
    return await run();
  } finally {
    throwIfCancelled(signal);
  }
}

interface RemoteReconcileCommand {
  runner: RemoteHeavyRunner;
  jobClass: RemoteHeavyClass;
  remoteArgv: string[];
  stage: "tests" | "typecheck";
}

function isRemoteHeavyClass(
  jobClass: ReturnType<typeof classifyHeavyCommand>,
): jobClass is RemoteHeavyClass {
  return jobClass === "test" || jobClass === "typecheck" || jobClass === "lint";
}

function routesProjectBuildsRemotely(backend: unknown): boolean {
  return backend === "testhost" || backend === "shadow";
}

interface LocalReconcileCommand {
  local: true;
  reason: string;
  stage: "tests" | "typecheck";
}

function remoteReconcileCommandFor(
  ctx: ReconcileCtx,
  argv: CommandArgs,
  cwd: string,
): LocalReconcileCommand | RemoteReconcileCommand | null {
  const heavyStage = ctx.heavyStage;
  if (heavyStage?.remote === null || heavyStage === undefined || argv[0] === "git") return null;
  const jobClass = classifyHeavyCommand(argv);
  if (!isRemoteHeavyClass(jobClass) || !isPathInsideOrEqual(ctx.wt.path, cwd)) return null;
  // DEC-6: the cell sandbox backend keeps project builds local, as on the terminal path.
  // Fail closed: only backends known to run project builds may take them remotely.
  if (!routesProjectBuildsRemotely(heavyStage.remote.backend) && isProjectBuildTypecheck(argv)) {
    return { local: true, reason: "tsc_build_local", stage: heavyStage.stage };
  }
  const remoteArgv = remoteArgvFor(argv);
  if (remoteArgv === null) return null;
  return { runner: heavyStage.remote, jobClass, remoteArgv, stage: heavyStage.stage };
}

function remoteCommandResult(
  remote: Extract<RemoteHeavyRunResult, { ran: true }>,
  argv: CommandArgs,
): CmdResultWithTimeout {
  if (remote.truncated === true) {
    return { stdout: remote.stdout, stderr: remote.stderr, truncated: true };
  }
  if (remote.timedOut) return { stdout: "", stderr: "", timedOut: true };
  if (remote.exitCode === 0) return { stdout: remote.stdout, stderr: remote.stderr };
  throw new CommandFailure({
    message: `Command failed with code ${String(remote.exitCode)}: ${argv.join(" ")}`,
    exitCode: remote.exitCode,
    signal: null,
    stdout: remote.stdout,
    stderr: remote.stderr,
  });
}

type RemoteReconcileAttempt =
  | { ran: true; result: CmdResultWithTimeout }
  | { ran: false; reason: string };

async function tryRemoteReconcileCommand(
  ctx: ReconcileCtx,
  command: RemoteReconcileCommand,
  argv: CommandArgs,
  cwd: string,
  timeoutSeconds?: number,
): Promise<RemoteReconcileAttempt> {
  const remote = await whileActive(ctx.signal, () =>
    command.runner.run({
      argv: command.remoteArgv,
      cwd,
      worktreeRoot: ctx.wt.path,
      jobClass: command.jobClass,
      timeoutMs: timeoutSeconds ? timeoutSeconds * 1000 : undefined,
      tag: `penumbra:reconcile:${ctx.handoffId}:${command.stage}`,
      repo: ctx.projectId,
      signal: ctx.signal,
    }),
  );
  if (!remote.ran) return { ran: false, reason: remote.reason };
  const result = remoteCommandResult(remote, argv);
  return result.truncated === true
    ? { ran: false, reason: "output_truncated" }
    : { ran: true, result };
}

interface RemoteFallback {
  stage: "tests" | "typecheck";
  reason: string;
}

async function runRemoteOrFallback(
  ctx: ReconcileCtx,
  command: LocalReconcileCommand | RemoteReconcileCommand,
  argv: CommandArgs,
  cwd: string,
  timeoutSeconds: number | undefined,
  deadline: TestStageDeadline | undefined,
): Promise<{ ran: true; result: CmdResultWithTimeout } | { ran: false; fallback: RemoteFallback }> {
  if ("local" in command) {
    return { ran: false, fallback: { stage: command.stage, reason: command.reason } };
  }
  const remoteAttempt = await tryRemoteReconcileCommand(ctx, command, argv, cwd, timeoutSeconds);
  if (remoteAttempt.ran) return remoteAttempt;
  if (deadline !== undefined && remainingStageMs(deadline) <= 0) {
    ctx.deps.log.info(
      { handoffId: ctx.handoffId, stage: command.stage, reason: remoteAttempt.reason },
      "remote heavy check did not run; falling back to local execution",
    );
    throw new TestStageDeadlineExhaustedError(
      `test deadline exhausted before local fallback for ${argv.join(" ")}`,
    );
  }
  return { ran: false, fallback: { stage: command.stage, reason: remoteAttempt.reason } };
}

async function execCmd(
  ctx: ReconcileCtx,
  argv: CommandArgs,
  cwd: string,
  timeoutSeconds?: number,
  deadline?: TestStageDeadline,
): Promise<CmdResultWithTimeout> {
  throwIfCancelled(ctx.signal);
  const timeoutForCommand = (): number | undefined =>
    deadline === undefined ? timeoutSeconds : remainingStageSeconds(deadline);
  const remoteCommand = remoteReconcileCommandFor(ctx, argv, cwd);
  let remoteFallback: RemoteFallback | null = null;
  if (remoteCommand !== null) {
    const outcome = await runRemoteOrFallback(
      ctx,
      remoteCommand,
      argv,
      cwd,
      timeoutForCommand(),
      deadline,
    );
    if (outcome.ran) return outcome.result;
    remoteFallback = outcome.fallback;
  }
  if (ctx.heavyStage !== undefined && argv[0] !== "git") {
    const admissionStartedAtMs = Date.now();
    try {
      await ctx.heavyStage.ensureLocal();
    } finally {
      const gateWaitMs = Date.now() - admissionStartedAtMs;
      if (deadline !== undefined) deadline.expiresAtMs += gateWaitMs;
      if (remoteFallback !== null) {
        ctx.deps.log.info(
          {
            handoffId: ctx.handoffId,
            stage: remoteFallback.stage,
            reason: remoteFallback.reason,
            gate_wait_ms: gateWaitMs,
          },
          "remote heavy check did not run; falling back to local execution",
        );
      }
    }
  }
  return await runCommand(argv, cwd, ctx.deps.log, ctx.deps.exec, timeoutForCommand(), {
    signal: ctx.signal,
  });
}

async function execGit(
  ctx: ReconcileCtx,
  args: string[],
  cwd: string,
  timeoutSeconds?: number,
): Promise<CmdResultWithTimeout> {
  return await execCmd(ctx, toCommandArgs("git", args), cwd, timeoutSeconds);
}

async function execGitSafe(
  ctx: ReconcileCtx,
  args: string[],
  cwd: string,
): Promise<CmdResultWithTimeout | null> {
  try {
    return await execGit(ctx, args, cwd);
  } catch {
    throwIfCancelled(ctx.signal);
    return null;
  }
}

async function cleanupGit(ctx: ReconcileCtx, args: string[], cwd: string): Promise<void> {
  await runCommand(toCommandArgs("git", args), cwd, ctx.deps.log, ctx.deps.exec).catch(noop);
}

interface GitProbeResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

// Probe variant that returns the process exit code so callers can distinguish
// "command ran and reported the expected non-zero answer" (e.g. is-ancestor → 1)
// from "command errored out" (e.g. unknown ref → 128). Returns exitCode = -1
// when the underlying error has no numeric code attached (rare; mostly test mocks).
async function execGitProbe(
  ctx: ReconcileCtx,
  args: string[],
  cwd: string,
): Promise<GitProbeResult> {
  try {
    const res = await execGit(ctx, args, cwd);
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err: unknown) {
    throwIfCancelled(ctx.signal);
    return commandErrorInfo(err);
  }
}

function requireSnapshot(ctx: ReconcileCtx): ReconcileSnapshot {
  if (!ctx.snapshot) {
    throw new Error("reconcile snapshot has not been resolved");
  }
  return ctx.snapshot;
}

// #219: a worktree's common git dir names the repo it was created from, so it
// still finds the project when the worker's registry does not know it. Returns
// null unless git prints an absolute path ending in /.git whose parent exists.
async function worktreeCommonRepoDir(
  { deps, signal }: ReconcileRequest,
  wtPath: string,
): Promise<string | null> {
  if (!existsSync(wtPath)) return null;
  let stdout: string;
  try {
    const res = await runCommand(
      toCommandArgs("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      wtPath,
      deps.log,
      deps.exec,
      undefined,
      { signal },
    );
    stdout = res.stdout;
  } catch {
    throwIfCancelled(signal);
    return null;
  }
  const commonDir = stdout.trim();
  if (!isAbsolute(commonDir) || !commonDir.endsWith("/.git")) return null;
  const repoDir = dirname(commonDir);
  return existsSync(repoDir) ? repoDir : null;
}

async function resolveReconcileRepoDir(
  request: ReconcileRequest,
  handoff: HandoffRow | null,
  wt: WorktreeHandle,
): Promise<string> {
  const { deps, handoffId } = request;
  const projectId = handoff?.project_id ?? wt.projectId ?? undefined;
  const root = deps.worktreeManager.projectRootFor(projectId);
  if (root !== undefined) return root;
  if (projectId) {
    const fromWorktree = await worktreeCommonRepoDir(request, wt.path);
    if (fromWorktree !== null) {
      deps.log.info(
        { handoffId, projectId, repoDir: fromWorktree },
        "reconcile project root resolved from the worktree's common git dir",
      );
      return fromWorktree;
    }
    deps.log.warn(
      { handoffId, projectId, mainRepoDir: deps.mainRepoDir },
      "reconcile project root unresolved; using the worker checkout",
    );
  }
  return deps.mainRepoDir;
}

async function resolveBaseTip(ctx: ReconcileCtx): Promise<{ sha: string | null; tried: string[] }> {
  const { baseRef, handoffId } = ctx;
  const tried: string[] = [baseRef];
  try {
    const baseTipRes = await execGit(ctx, ["rev-parse", baseRef], ctx.repoDir);
    const sha = baseTipRes.stdout.trim();
    if (sha) return { sha, tried };
  } catch {
    throwIfCancelled(ctx.signal);
    // fall through to the origin lookup below
  }
  if (!baseRef.startsWith("origin/") && !baseRef.startsWith("refs/")) {
    const remoteRef = `origin/${baseRef}`;
    tried.push(remoteRef);
    try {
      const remoteRes = await execGit(ctx, ["rev-parse", remoteRef], ctx.repoDir);
      const sha = remoteRes.stdout.trim();
      if (sha) {
        ctx.deps.log.info(
          { handoffId, baseRef, repoDir: ctx.repoDir },
          "reconcile branch_base resolved from origin",
        );
        return { sha, tried };
      }
    } catch {
      throwIfCancelled(ctx.signal);
      // neither the local ref nor origin/<base> resolves
    }
  }
  return { sha: null, tried };
}

// Resolves the reconcile snapshot. Returns the list of refs attempted when the
// branch_base resolves nowhere, and null on success.
async function resolveReconcileSnapshot(ctx: ReconcileCtx): Promise<string[] | null> {
  const { baseRef, wt } = ctx;
  const branchHeadRes = await execGit(ctx, ["rev-parse", "HEAD"], wt.path);
  const branchHeadSha = branchHeadRes.stdout.trim();
  const baseTip = await resolveBaseTip(ctx);
  if (baseTip.sha === null) {
    return baseTip.tried;
  }
  const baseTipSha = baseTip.sha;
  const mergeBaseRes = await execGit(ctx, ["merge-base", baseTipSha, branchHeadSha], ctx.repoDir);
  const mergeBaseSha = mergeBaseRes.stdout.trim();

  if (!branchHeadSha || !baseTipSha || !mergeBaseSha) {
    throw new Error(`unable to resolve reconcile snapshot for ${wt.branchName} against ${baseRef}`);
  }

  ctx.snapshot = {
    baseTipSha,
    branchHeadSha,
    mergeBaseSha,
    diffSpec: `${mergeBaseSha}...${branchHeadSha}`,
  };
  return null;
}

async function refreshSnapshotFromDurableBranch(ctx: ReconcileCtx): Promise<void> {
  const { baseRef, wt } = ctx;
  const current = requireSnapshot(ctx);
  const branchHeadRes = await execGitSafe(ctx, ["rev-parse", wt.branchName], ctx.repoDir);
  const branchHeadSha = branchHeadRes?.stdout.trim();
  if (!branchHeadSha) return;
  const mergeBaseRes = await execGitSafe(
    ctx,
    ["merge-base", current.baseTipSha, branchHeadSha],
    ctx.repoDir,
  );
  const mergeBaseSha = mergeBaseRes?.stdout.trim();
  if (!mergeBaseSha) return;
  ctx.snapshot = {
    ...current,
    branchHeadSha,
    mergeBaseSha,
    diffSpec: `${mergeBaseSha}...${branchHeadSha}`,
  };
}

async function readWorkspacePackageJson(
  ctx: ReconcileCtx,
  packageRoot: string,
): Promise<{ pkgJson: WorkspacePackageJson | null; canonicalName: string }> {
  const { packageJsonCache, deps, handoffId, wt } = ctx;
  if (packageJsonCache.has(packageRoot)) {
    const cached = packageJsonCache.get(packageRoot) ?? null;
    return {
      pkgJson: cached,
      canonicalName: cached?.name ?? packageRoot.slice("packages/".length),
    };
  }
  try {
    const body = await readFile(join(wt.path, packageRoot, "package.json"), "utf8");
    const parsed = JSON.parse(body) as WorkspacePackageJson;
    packageJsonCache.set(packageRoot, parsed);
    if (typeof parsed.name !== "string" || parsed.name.trim() === "") {
      deps.log.warn(
        { handoffId, path: join(wt.path, packageRoot, "package.json") },
        "workspace package missing name field; falling back to folder name",
      );
    }
    return {
      pkgJson: parsed,
      canonicalName: parsed.name ?? packageRoot.slice("packages/".length),
    };
  } catch (err) {
    packageJsonCache.set(packageRoot, null);
    deps.log.error(
      { handoffId, path: join(wt.path, packageRoot, "package.json"), err: String(err) },
      "workspace package manifest missing or invalid; treating package as affected",
    );
    return {
      pkgJson: null,
      canonicalName: packageRoot.slice("packages/".length),
    };
  }
}

interface AffectedClosure {
  prefixes: string[];
  packages: string[];
}

interface TypeScriptProjectConfig {
  references?: { path?: unknown }[];
}

interface ResolvedTypeScriptProjectReference {
  configPath: string;
  packageRoot: string | null;
}

async function readTypeScriptProjectReferencePaths(configPath: string): Promise<string[]> {
  const parsed = JSON.parse(await readFile(configPath, "utf8")) as TypeScriptProjectConfig;
  return (parsed.references ?? []).flatMap((reference) =>
    typeof reference.path === "string" && reference.path.trim() !== "" ? [reference.path] : [],
  );
}

function resolveTypeScriptProjectReference(
  worktreePath: string,
  configPath: string,
  referencePath: string,
): ResolvedTypeScriptProjectReference {
  const referencedPath = resolve(dirname(configPath), referencePath);
  const referencesConfigFile = referencedPath.endsWith(".json");
  const projectDir = referencesConfigFile ? dirname(referencedPath) : referencedPath;
  const relativeProjectDir = relative(worktreePath, projectDir);
  const packageRoot =
    relativeProjectDir.startsWith("packages/") && !relativeProjectDir.includes("..")
      ? relativeProjectDir
      : null;
  return {
    configPath: referencesConfigFile ? referencedPath : join(referencedPath, "tsconfig.json"),
    packageRoot,
  };
}

async function discoverRootBuildPackageRoots(ctx: ReconcileCtx): Promise<string[] | null> {
  const rootConfigPath = join(ctx.wt.path, "tsconfig.json");
  const pending = [rootConfigPath];
  const visited = new Set<string>();
  const packageRoots = new Set<string>();
  try {
    while (pending.length > 0) {
      const configPath = pending.shift();
      if (!configPath || visited.has(configPath)) continue;
      visited.add(configPath);
      const referencePaths = await readTypeScriptProjectReferencePaths(configPath);
      for (const referencePath of referencePaths) {
        const reference = resolveTypeScriptProjectReference(ctx.wt.path, configPath, referencePath);
        if (reference.packageRoot) packageRoots.add(reference.packageRoot);
        pending.push(reference.configPath);
      }
    }
    return Array.from(packageRoots).sort();
  } catch (err) {
    ctx.deps.log.warn(
      { handoffId: ctx.handoffId, path: rootConfigPath, err: String(err) },
      "root TypeScript build graph discovery failed, using fallback package list",
    );
    return null;
  }
}

async function discoverWorkspacePackageRoots(ctx: ReconcileCtx): Promise<string[]> {
  const fallbackWorkspacePackageRoots = [
    "packages/agentchat",
    "packages/cli",
    "packages/core",
    "packages/daemon",
    "packages/mcp",
    "packages/workflows",
  ];
  const rootBuildPackageRoots = await discoverRootBuildPackageRoots(ctx);
  if (rootBuildPackageRoots && rootBuildPackageRoots.length > 0) {
    return rootBuildPackageRoots;
  }
  try {
    const packageDirEntries = await readdir(join(ctx.wt.path, "packages"), {
      withFileTypes: true,
    });
    const candidates = await Promise.all(
      packageDirEntries
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => {
          const packageRoot = `packages/${entry.name}`;
          try {
            await stat(join(ctx.wt.path, packageRoot, "package.json"));
            return packageRoot;
          } catch {
            return null;
          }
        }),
    );
    return candidates.filter((root): root is string => root !== null).sort();
  } catch {
    ctx.deps.log.warn(
      { handoffId: ctx.handoffId, path: ctx.wt.path },
      "workspace package discovery failed, using fallback list",
    );
    return fallbackWorkspacePackageRoots;
  }
}

function isWorkspaceDep(depName: string, depVersion: string): boolean {
  return (
    depVersion === "workspace:*" ||
    depVersion === "*" ||
    depVersion.startsWith("workspace:") ||
    depName.startsWith("@penumbra/")
  );
}

function collectPackageDeps(pkgJson: WorkspacePackageJson): [string, string][] {
  return [
    ...Object.entries(pkgJson.dependencies ?? {}),
    ...Object.entries(pkgJson.devDependencies ?? {}),
  ];
}

function addReverseDep(
  reverseDeps: Map<string, Set<string>>,
  depRoot: string,
  pkgPrefix: string,
): void {
  let dependents = reverseDeps.get(depRoot);
  if (!dependents) {
    dependents = new Set<string>();
    reverseDeps.set(depRoot, dependents);
  }
  dependents.add(pkgPrefix);
}

function indexPackageReverseDeps(
  packageRoot: string,
  pkgJson: WorkspacePackageJson,
  workspacePackageNames: Map<string, string>,
  reverseDeps: Map<string, Set<string>>,
): void {
  const pkgPrefix = `${packageRoot}/`;
  for (const [depName, depVersion] of collectPackageDeps(pkgJson)) {
    const depRoot = workspacePackageNames.get(depName);
    if (!depRoot) continue;
    if (!isWorkspaceDep(depName, depVersion)) continue;
    addReverseDep(reverseDeps, depRoot, pkgPrefix);
  }
}

function indexReverseDeps(
  pkgJsons: { packageRoot: string; pkgJson: WorkspacePackageJson | null }[],
  workspacePackageNames: Map<string, string>,
): { reverseDeps: Map<string, Set<string>>; malformed: Set<string> } {
  const reverseDeps = new Map<string, Set<string>>();
  const malformed = new Set<string>();
  for (const { packageRoot, pkgJson } of pkgJsons) {
    if (!pkgJson) {
      malformed.add(packageRoot);
      continue;
    }
    indexPackageReverseDeps(packageRoot, pkgJson, workspacePackageNames, reverseDeps);
  }
  return { reverseDeps, malformed };
}

function expandClosureBfs(
  seedPackages: readonly string[],
  reverseDeps: Map<string, Set<string>>,
): { closure: Set<string>; buildPackages: Set<string> } {
  const closure = new Set<string>(seedPackages.map((pkg) => `${pkg}/`));
  const buildPackages = new Set<string>(seedPackages);
  const queue = [...seedPackages];
  const visited = new Set(queue);
  while (queue.length > 0) {
    const packageRoot = queue.shift();
    if (packageRoot === undefined) break;
    const dependents = reverseDeps.get(packageRoot);
    if (!dependents) continue;
    for (const dependentPrefix of dependents) {
      const dependentRoot = dependentPrefix.slice(0, -1);
      if (visited.has(dependentRoot)) continue;
      visited.add(dependentRoot);
      closure.add(dependentPrefix);
      buildPackages.add(dependentRoot);
      queue.push(dependentRoot);
    }
  }
  return { closure, buildPackages };
}

async function loadWorkspacePackageJsons(
  ctx: ReconcileCtx,
  workspacePackageRoots: readonly string[],
): Promise<
  {
    packageRoot: string;
    pkgJson: WorkspacePackageJson | null;
    canonicalName: string;
  }[]
> {
  return await Promise.all(
    workspacePackageRoots.map(async (packageRoot) => {
      const { pkgJson, canonicalName } = await readWorkspacePackageJson(ctx, packageRoot);
      return { packageRoot, pkgJson, canonicalName };
    }),
  );
}

async function computeAffectedPackageClosure(ctx: ReconcileCtx): Promise<AffectedClosure> {
  const { affectedPackages, deletedPackages } = ctx.state;
  // A deleted package's dependents cannot be found through its removed
  // package.json, so a deletion attributes every package diagnostic.
  if (affectedPackages === null || deletedPackages.length > 0) {
    return { prefixes: ["packages/"], packages: [] };
  }
  if (affectedPackages.length === 0) {
    return { prefixes: [], packages: [] };
  }

  const workspacePackageRoots = await discoverWorkspacePackageRoots(ctx);
  const pkgJsons = await loadWorkspacePackageJsons(ctx, workspacePackageRoots);

  const workspacePackageNames = new Map<string, string>();
  for (const { packageRoot, canonicalName } of pkgJsons) {
    workspacePackageNames.set(canonicalName, packageRoot);
  }

  const { reverseDeps, malformed } = indexReverseDeps(pkgJsons, workspacePackageNames);
  const { closure, buildPackages } = expandClosureBfs(affectedPackages, reverseDeps);

  for (const packageRoot of malformed) {
    closure.add(`${packageRoot}/`);
    buildPackages.add(packageRoot);
  }

  return {
    prefixes: Array.from(closure).sort(),
    packages: Array.from(buildPackages).sort(),
  };
}

async function rebaseInScratch(ctx: ReconcileCtx, scratchPath: string): Promise<RebaseOutcome> {
  const { wt, baseRef, handoffId, deps } = ctx;
  const snapshot = requireSnapshot(ctx);
  await execGit(
    ctx,
    ["worktree", "add", "--detach", scratchPath, snapshot.baseTipSha],
    ctx.repoDir,
  );
  await execGit(ctx, ["checkout", wt.branchName], scratchPath);
  try {
    await execGit(ctx, ["rebase", snapshot.baseTipSha], scratchPath);
  } catch {
    try {
      throwIfCancelled(ctx.signal);
      const conflictRes = await execGitSafe(
        ctx,
        ["diff", "--name-only", "--diff-filter=U"],
        scratchPath,
      );
      const files =
        conflictRes?.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean) ?? [];
      return { attempted: true, result: "conflict", conflictFiles: files };
    } finally {
      await cleanupGit(ctx, ["rebase", "--abort"], scratchPath);
    }
  }

  const rebasedTip = (await execGit(ctx, ["rev-parse", wt.branchName], scratchPath)).stdout.trim();
  await execGit(ctx, ["merge-base", "--is-ancestor", snapshot.baseTipSha, rebasedTip], scratchPath);
  if (baseRef !== "main") {
    // Guard: only force-push when baseRef is the canonical main branch.
    // Pushing a rebase against a non-main base could silently rewrite a
    // sibling agent/stage branch on origin (the old behavior hardcoded
    // 'main', which rebased onto main regardless of the intended base).
    deps.log.info(
      { handoffId, baseRef, branch: wt.branchName },
      "auto-rebase succeeded locally; skipping force-push because baseRef is not main",
    );
    return { attempted: true, result: "success_local_only", rebasedBranch: wt.branchName };
  }
  try {
    await execGit(
      ctx,
      ["push", "--force-with-lease", "origin", `${wt.branchName}:${wt.branchName}`],
      scratchPath,
    );
    return { attempted: true, result: "success", rebasedBranch: wt.branchName };
  } catch (err) {
    throwIfCancelled(ctx.signal);
    deps.log.warn({ handoffId, err: String(err) }, "auto-rebase push failed; keeping local rebase");
    return {
      attempted: true,
      result: "success_local_only",
      rebasedBranch: wt.branchName,
    };
  }
}

async function attemptAutoRebase(ctx: ReconcileCtx): Promise<void> {
  const { deps, wt, handoffId, baseRef, state } = ctx;
  const snapshot = requireSnapshot(ctx);
  const autoRebase = deps.autoRebaseFor?.(ctx.projectId) ?? deps.reconcilerAutoRebase;
  if (autoRebase === false) {
    state.rebaseOutcome = { attempted: false, result: "skipped" };
    return;
  }
  const ffProbe = await execGitProbe(
    ctx,
    ["merge-base", "--is-ancestor", snapshot.baseTipSha, snapshot.branchHeadSha],
    ctx.repoDir,
  );
  if (ffProbe.exitCode === 0) {
    state.rebaseOutcome = { attempted: false, result: "skipped" };
    return;
  }
  if (ffProbe.exitCode !== 1) {
    deps.log.warn(
      {
        handoffId,
        baseRef,
        branch: wt.branchName,
        baseTipSha: snapshot.baseTipSha,
        branchHeadSha: snapshot.branchHeadSha,
        exitCode: ffProbe.exitCode,
        stderr: ffProbe.stderr.slice(0, 200),
      },
      "merge-base is-ancestor probe failed; skipping auto-rebase",
    );
    state.rebaseOutcome = { attempted: false, result: "skipped" };
    return;
  }

  state.rebaseOutcome = { attempted: true, result: "skipped" };
  const scratchRoot = deps.rebaseScratchRoot ?? join(homedir(), ".penumbra", "rebase-scratch");
  const scratchPath = join(scratchRoot, handoffId);
  await mkdir(scratchRoot, { recursive: true });

  await cleanupGit(ctx, ["worktree", "remove", "--force", scratchPath], ctx.repoDir);
  await rm(scratchPath, { recursive: true, force: true }).catch(noop);

  try {
    state.rebaseOutcome = await rebaseInScratch(ctx, scratchPath);
  } catch (err) {
    throwIfCancelled(ctx.signal);
    deps.log.warn({ handoffId, err: String(err) }, "auto-rebase failed unexpectedly");
  } finally {
    await cleanupGit(ctx, ["worktree", "remove", "--force", scratchPath], ctx.repoDir);
    await rm(scratchPath, { recursive: true, force: true }).catch(noop);
  }
}

function buildVerdictSummary(
  state: ReconcileState,
  result: MergeResult,
  ff_mergeable: boolean,
  pr_url: string | null,
): string {
  const summaryParts = [
    `typecheck:${state.typecheckStatus}`,
    `tests:${state.testStatus}`,
    `files:${String(state.diffStats.filesChanged)}`,
    `rebase:${state.rebaseOutcome.result}`,
    ff_mergeable ? "ff-ready" : "rebase-required",
  ];
  if (pr_url) summaryParts.push("pr-opened");
  if (result.status === "no_changes") summaryParts.push("no-changes");
  if (result.status === "typecheck_failed" || result.status === "test_failed") {
    const isEnvError = state.typecheckStatus === "error" || state.testStatus === "error";
    summaryParts.push(isEnvError ? "verification-error" : "verification-failed");
  }
  return summaryParts.join(" | ").slice(0, 220);
}

function hasHardFailingCheck(state: ReconcileState): boolean {
  return state.typecheckStatus === "fail" || state.testStatus === "fail";
}

function downgradeHardFailingChecksToError(state: ReconcileState): void {
  if (state.typecheckStatus === "fail") state.typecheckStatus = "error";
  if (state.testStatus === "fail") state.testStatus = "error";
}

async function recomputeVerdictDiffStats(ctx: ReconcileCtx): Promise<void> {
  const snapshot = requireSnapshot(ctx);
  const diffStatsRes = await execGitSafe(
    ctx,
    ["diff", snapshot.diffSpec, "--shortstat"],
    ctx.repoDir,
  );
  if (!diffStatsRes) return;
  ctx.state.diffStats = parseShortStat(diffStatsRes.stdout);
}

async function ensureVerdictDiffConsistency(ctx: ReconcileCtx): Promise<void> {
  const { deps, handoffId, wt, state } = ctx;
  if (!hasHardFailingCheck(state)) return;

  for (let attempt = 0; attempt < 2 && state.diffStats.filesChanged === 0; attempt += 1) {
    if (attempt > 0) {
      await refreshSnapshotFromDurableBranch(ctx);
    }
    await recomputeVerdictDiffStats(ctx);
  }

  const snapshot = requireSnapshot(ctx);
  if (snapshot.branchHeadSha === snapshot.baseTipSha || state.diffStats.filesChanged > 0) return;

  deps.log.warn(
    {
      handoffId,
      branch: wt.branchName,
      baseRef: ctx.baseRef,
      baseTipSha: snapshot.baseTipSha,
      branchHeadSha: snapshot.branchHeadSha,
    },
    "reconciler verdict diff is self-inconsistent; marking verification as unverified",
  );
  downgradeHardFailingChecksToError(state);
}

async function buildVerdict(ctx: ReconcileCtx, result: MergeResult): Promise<ReconcilerVerdict> {
  const { deps, wt, handoffId, handoff, state, startedAtMs } = ctx;
  await ensureVerdictDiffConsistency(ctx);
  const snapshot = requireSnapshot(ctx);
  const ffProbe = await execGitProbe(
    ctx,
    ["merge-base", "--is-ancestor", snapshot.baseTipSha, snapshot.branchHeadSha],
    ctx.repoDir,
  );

  const head_sha = snapshot.branchHeadSha;
  const base_sha = snapshot.baseTipSha;
  const ff_mergeable = ffProbe.exitCode === 0;
  const rebase_required = ffProbe.exitCode === 1;
  if (ffProbe.exitCode !== 0 && ffProbe.exitCode !== 1) {
    deps.log.warn(
      {
        handoffId,
        baseRef: ctx.baseRef,
        branch: wt.branchName,
        baseTipSha: snapshot.baseTipSha,
        branchHeadSha: snapshot.branchHeadSha,
        exitCode: ffProbe.exitCode,
        stderr: ffProbe.stderr.slice(0, 200),
      },
      "verdict merge-base probe errored; treating ancestry as unknown",
    );
  }
  const pr_url = result.pr_url ?? null;
  const duration_ms = Date.now() - startedAtMs;
  const summary = buildVerdictSummary(state, result, ff_mergeable, pr_url);

  const rebaseExtras: Pick<ReconcilerVerdict, "rebase_conflict_files" | "rebased_branch"> = {};
  if (state.rebaseOutcome.conflictFiles) {
    rebaseExtras.rebase_conflict_files = state.rebaseOutcome.conflictFiles;
  }
  if (state.rebaseOutcome.rebasedBranch) {
    rebaseExtras.rebased_branch = state.rebaseOutcome.rebasedBranch;
  }

  return {
    handoff_id: handoffId,
    conversation_id: handoff?.conversation_id ?? "unknown",
    branch: wt.branchName,
    head_sha: head_sha === "" ? "unknown" : head_sha,
    base_sha: base_sha === "" ? "unknown" : base_sha,
    typecheck: state.typecheckStatus,
    tests: state.testStatus,
    files_changed: state.diffStats.filesChanged,
    lines_added: state.diffStats.linesAdded,
    lines_deleted: state.diffStats.linesDeleted,
    ff_mergeable,
    rebase_required,
    rebase_attempted: state.rebaseOutcome.attempted,
    rebase_result: state.rebaseOutcome.result,
    ...rebaseExtras,
    pr_url,
    verified_at: new Date().toISOString(),
    duration_ms,
    summary,
    progressReported: result.progressReported,
  };
}

async function runThoughtAnalyzerIfEnabled(
  ctx: ReconcileRequest,
  result: MergeResult,
): Promise<void> {
  const { deps, handoffId } = ctx;
  const config = deps.thoughtsConfig;
  if (
    !config?.analyze.enabled ||
    !config.analyze.onlyWhen.includes(result.status) ||
    !deps.listThoughtEvents ||
    !deps.runThoughtAnalyzer ||
    !deps.thoughtAnalyzerDeps
  ) {
    return;
  }
  const parentHandoffId = deps.getParentHandoffId ? await deps.getParentHandoffId(handoffId) : null;
  if (parentHandoffId !== null) return;
  const thoughts = await deps.listThoughtEvents(handoffId);
  if (thoughts.length === 0) return;
  await deps.runThoughtAnalyzer({
    handoffId,
    thoughts,
    mergeStatus: result.status,
    config,
    deps: deps.thoughtAnalyzerDeps,
  });
}

async function reportMergeProgress(ctx: ReconcileRequest, result: MergeResult): Promise<boolean> {
  const { deps, handoffId } = ctx;
  try {
    await deps.postProgress(handoffId, {
      type: "merge-result",
      handoff_id: handoffId,
      ...result,
    });
    return true;
  } catch (err) {
    deps.log.warn(
      {
        handoffId,
        err: String(err),
        ...(err instanceof PenumbraHttpError
          ? { status: err.status, body: err.body, bodyText: err.bodyText }
          : {}),
      },
      "merge-result progress post failed",
    );
    return false;
  }
}

async function emitResult(
  ctx: ReconcileCtx | ReconcileRequest,
  result: MergeResult,
): Promise<void> {
  const { deps, handoffId } = ctx;
  if (result.status !== "cancelled") throwIfCancelled(ctx.signal);
  result.progressReported = await reportMergeProgress(ctx, result);
  if (deps.captureResult) {
    try {
      await deps.captureResult(handoffId, result);
    } catch (err) {
      deps.log.warn({ handoffId, err: String(err) }, "agent performance capture failed");
    }
  }
  if (deps.emitVerdict && result.status !== "cancelled" && "wt" in ctx) {
    try {
      await deps.emitVerdict(await buildVerdict(ctx, result));
    } catch (err) {
      deps.log.warn({ handoffId, err: String(err) }, "reconciler verdict emit failed");
    }
  }
  if (deps.notifyResult) {
    try {
      await deps.notifyResult(handoffId, result);
    } catch (err) {
      deps.log.warn({ handoffId, err: String(err) }, "merge-result notification failed");
    }
  }
  try {
    await runThoughtAnalyzerIfEnabled(ctx, result);
  } catch (err) {
    deps.log.warn({ handoffId, err: String(err) }, "thought analyzer failed");
  }
}

async function emitInvalidInputResult(
  ctx: ReconcileCtx,
  code: NonNullable<MergeResult["error_code"]>,
  details: Record<string, string>,
  extra: Pick<MergeResult, "verification_environment_error"> = {},
): Promise<MergeResult> {
  throwIfCancelled(ctx.signal);
  const { deps, handoffId } = ctx;
  const result: MergeResult = {
    status: "test_failed",
    error_code: code,
    regression_summary: JSON.stringify({ code, ...details }),
    ...extra,
  };
  await deps.postProgress(handoffId, {
    type: "merge-result",
    handoff_id: handoffId,
    ...result,
  });
  if (deps.captureResult) {
    try {
      await deps.captureResult(handoffId, result);
    } catch (err) {
      deps.log.warn({ handoffId, err: String(err) }, "agent performance capture failed");
    }
  }
  if (deps.notifyResult) {
    try {
      await deps.notifyResult(handoffId, result);
    } catch (err) {
      deps.log.warn({ handoffId, err: String(err) }, "merge-result notification failed");
    }
  }
  return result;
}

async function gatherChangedFiles(ctx: ReconcileCtx): Promise<void> {
  const { deps, wt, state, handoffId } = ctx;
  const snapshot = requireSnapshot(ctx);
  const timeout = deps.settings?.reconcileTypecheckTimeoutSec ?? 120;
  try {
    // Use the symmetric-difference operator (`A...B`) consistently with the
    // no-changes gate and shortstat below so that scoping (which packages to
    // typecheck/test) and gating (does the branch differ?) measure the SAME
    // file set: changes B introduced since branching from A.
    const diffRes = await execGit(
      ctx,
      ["diff", "--name-only", snapshot.diffSpec],
      ctx.repoDir,
      timeout,
    );
    const diffFiles = diffRes.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    state.changedFiles = new Set(diffFiles);
    const scope = scopeDiffToPackages(diffFiles, (dir) =>
      existsSync(join(wt.path, dir, "package.json")),
    );
    state.affectedPackages = scope.affectedPackages;
    state.deletedPackages = scope.deletedPackages;
    state.runRootTestShard = scope.runRootTestShard;
  } catch (err) {
    throwIfCancelled(ctx.signal);
    deps.log.warn(
      { handoffId, baseRef: ctx.baseRef, branch: wt.branchName, err: String(err) },
      "gatherChangedFiles diff failed; falling back to unscoped full-repo verification",
    );
    state.affectedPackages = null;
  }
}

async function runTypecheckOnAllPackages(
  ctx: ReconcileCtx,
  timeoutSeconds: number,
): Promise<MergeResult | null> {
  ctx.deps.log.debug({ handoffId: ctx.handoffId }, "running full typecheck in worktree");
  const res = await execCmd(ctx, ["bun", "tsc", "-b"], ctx.wt.path, timeoutSeconds);
  if (res.timedOut) {
    ctx.state.typecheckStatus = "fail";
    const result: MergeResult = {
      status: "typecheck_failed",
      timed_out: true,
      regression_summary: "typecheck timed out",
    };
    await emitResult(ctx, result);
    return result;
  }
  ctx.state.typecheckStatus = "pass";
  return null;
}

async function runScopedTypecheck(
  ctx: ReconcileCtx,
  affectedPackages: string[],
  timeoutSeconds: number,
): Promise<MergeResult | null> {
  for (const packageRoot of affectedPackages) {
    if (!isValidPackageRoot(packageRoot)) {
      return await emitInvalidInputResult(ctx, "invalid_test_package_path", {
        field: "package_root",
        value: packageRoot,
      });
    }
  }
  const affectedClosure = await computeAffectedPackageClosure(ctx);
  ctx.deps.log.debug(
    { handoffId: ctx.handoffId, affectedPackages },
    "running scoped typecheck in worktree",
  );
  const packagesToBuild = affectedClosure.packages.includes("packages/core")
    ? affectedClosure.packages
    : ["packages/core", ...affectedClosure.packages];
  ctx.state.packagesToBuild = packagesToBuild;
  const typecheckCommand = toCommandArgs("bun", ["tsc", "-b", ...packagesToBuild]);
  const res = await execCmd(ctx, typecheckCommand, ctx.wt.path, timeoutSeconds);
  if (res.timedOut) {
    ctx.state.typecheckStatus = "fail";
    const result: MergeResult = {
      status: "typecheck_failed",
      timed_out: true,
      regression_summary: `typecheck timed out for ${packagesToBuild.join(", ")}`,
    };
    await emitResult(ctx, result);
    return result;
  }
  ctx.state.typecheckStatus = "pass";
  return null;
}

async function handleTypecheckErrorWithDiagnostics(
  ctx: ReconcileCtx,
  diagnostics: TypecheckDiagnostic[],
): Promise<MergeResult | null> {
  const { state, deps, handoffId } = ctx;
  const affectedPackagePrefixes = (await computeAffectedPackageClosure(ctx)).prefixes;
  const directHits = diagnostics.filter((diag) => state.changedFiles.has(diag.file));
  const closureHits = diagnostics.filter(
    (diag) =>
      !state.changedFiles.has(diag.file) &&
      affectedPackagePrefixes.some((prefix) => diag.file.startsWith(prefix)),
  );
  const preExisting = diagnostics.filter(
    (diag) =>
      !state.changedFiles.has(diag.file) &&
      !affectedPackagePrefixes.some((prefix) => diag.file.startsWith(prefix)),
  );
  const attributed = [...directHits, ...closureHits];
  if (attributed.length === 0) {
    deps.log.warn(
      {
        component: "reconciler-typecheck-baseline-filter",
        handoff_id: handoffId,
        pre_existing_error_count: preExisting.length,
      },
      "pre-existing typecheck errors detected, not attributed to dispatched agent",
    );
    state.typecheckStatus = "pass";
    return null;
  }
  if (preExisting.length > 0) {
    deps.log.warn(
      {
        component: "reconciler-typecheck-baseline-filter",
        handoff_id: handoffId,
        pre_existing_error_count: preExisting.length,
        attributed_error_count: attributed.length,
      },
      "typecheck errors detected outside the dispatch closure",
    );
  }
  const result: MergeResult = {
    status: "typecheck_failed",
    regression_summary: formatTypecheckDiagnostics(attributed),
  };
  await emitResult(ctx, result);
  return result;
}

async function handleTypecheckErrorUnparsed(
  ctx: ReconcileCtx,
  err: CommandErrorInfo,
  rawText: string,
): Promise<MergeResult> {
  const { state, deps, handoffId } = ctx;
  deps.log.warn(
    {
      component: "reconciler-typecheck-parse-fallback",
      handoff_id: handoffId,
      raw_len: rawText.length,
    },
    "unable to parse typecheck diagnostics, falling back to raw output",
  );
  const affectedPackages = state.affectedPackages;
  const buildPackages =
    state.packagesToBuild ??
    (affectedPackages && affectedPackages.length > 0
      ? affectedPackages.includes("packages/core")
        ? affectedPackages
        : ["packages/core", ...affectedPackages]
      : []);
  const detail = err.stderr || err.stdout || rawText || "typecheck failed";
  const result: MergeResult = {
    status: "typecheck_failed",
    regression_summary:
      affectedPackages && affectedPackages.length > 0
        ? `${buildPackages.join(", ")}: ${detail}`
        : detail,
  };
  await emitResult(ctx, result);
  return result;
}

type DeclaredOutcome =
  | { kind: "environment"; detail: string }
  | { kind: "fail"; command: string; commandIndex: number; how: string; output: string }
  | { kind: "pass" }
  | { kind: "resource_killed" }
  | { kind: "timeout"; command: string };

const DECLARED_OUTPUT_TAIL_CHARS = 16 * 1024;

// The built-in stages read empty output as an environment fault. A declared
// command's exit status is its verdict, so a silent non-zero exit is a fail:
// only a command that never started (no exit code and no signal, e.g. ENOENT)
// or a job scope that failed to launch is the environment's.
function isDeclaredCommandEnvironmentFailure(info: CommandErrorInfo): boolean {
  return (
    (info.exitCode < 0 && info.signal === null) ||
    (info.exitCode === 1 && isResourceScopeLaunchFailure(info.stderr))
  );
}

function declaredCommandErrorOutcome(
  command: string,
  commandIndex: number,
  err: unknown,
): DeclaredOutcome {
  const info = commandErrorInfo(err);
  if (isResourceKilledCommand(info)) return { kind: "resource_killed" };
  if (isDeclaredCommandEnvironmentFailure(info)) {
    return { kind: "environment", detail: `${command}: ${String(err)}` };
  }
  const how = info.signal === null ? `exit code ${String(info.exitCode)}` : `signal ${info.signal}`;
  const output = `${info.stdout}${info.stderr}`.slice(-DECLARED_OUTPUT_TAIL_CHARS);
  return { kind: "fail", command, commandIndex, how, output };
}

// Runs a project's declared gate commands in order, in the worktree, sharing
// one stage deadline. The exit status is the verdict: there is no bun-test
// report to parse and no merge-base baseline to compare against.
async function runDeclaredCommands(
  ctx: ReconcileCtx,
  commands: CommandArgs[],
  timeoutSeconds: number,
): Promise<DeclaredOutcome> {
  const deadline = { expiresAtMs: Date.now() + timeoutSeconds * 1000 };
  for (const [index, argv] of commands.entries()) {
    const command = argv.join(" ");
    try {
      const res = await execCmd(ctx, argv, ctx.wt.path, remainingStageSeconds(deadline));
      if (res.timedOut) return { kind: "timeout", command };
    } catch (err: unknown) {
      if (err instanceof HeavyGateAdmissionError || err instanceof ReconcileCancelled) throw err;
      return declaredCommandErrorOutcome(command, index, err);
    }
  }
  return { kind: "pass" };
}

async function runDeclaredStage(
  ctx: ReconcileCtx,
  stage: "tests" | "typecheck",
  commands: CommandArgs[],
): Promise<MergeResult | null> {
  const { settings } = ctx.deps;
  const timeout =
    stage === "typecheck"
      ? (settings?.reconcileTypecheckTimeoutSec ?? 120)
      : (settings?.reconcileTestTimeoutSec ?? 300);
  const setStatus = (status: CheckStatus): void => {
    if (stage === "typecheck") ctx.state.typecheckStatus = status;
    else ctx.state.testStatus = status;
  };
  const outcome = await runDeclaredCommands(ctx, commands, timeout);
  if (outcome.kind === "pass") {
    if (stage === "tests" && isRedPhaseReconcile(ctx)) {
      return await emitTestFailure(ctx, "RED-phase tests unexpectedly passed");
    }
    setStatus("pass");
    return null;
  }
  if (outcome.kind === "resource_killed") {
    return await emitResourceEnvironmentError(ctx, stage, RESOURCE_KILL_DETAIL, "resource_killed");
  }
  const status = stage === "typecheck" ? "typecheck_failed" : "test_failed";
  if (outcome.kind === "environment") {
    setStatus("error");
    ctx.deps.log.warn(
      { handoffId: ctx.handoffId, stage, err: outcome.detail },
      "verification environment failed; not attributable to dispatched code",
    );
    const result: MergeResult = {
      status,
      regression_summary: `verification environment error (${stage}): ${outcome.detail}`,
      verification_environment_error: true,
    };
    await emitResult(ctx, result);
    return result;
  }
  if (
    outcome.kind === "fail" &&
    stage === "tests" &&
    isRedPhaseReconcile(ctx) &&
    outcome.commandIndex === commands.length - 1
  ) {
    return await emitRedConfirmed(
      ctx,
      `RED-phase declared tests failed as expected (${outcome.command}; no baseline comparison)`,
    );
  }
  setStatus("fail");
  const result: MergeResult =
    outcome.kind === "timeout"
      ? { status, timed_out: true, regression_summary: `${outcome.command} timed out` }
      : { status, regression_summary: declaredFailureSummary(outcome) };
  await emitResult(ctx, result);
  return result;
}

function declaredFailureSummary(outcome: { command: string; how: string; output: string }): string {
  const head = `${outcome.command} failed with ${outcome.how}`;
  return outcome.output.trim() === ""
    ? `${head} and printed nothing`
    : `${head}:\n${outcome.output}`;
}

// A project that declares verify gets its tests verdict only from a worktree
// that owns its node_modules. Say which case this is and what fixes it.
async function declaredTestsEnvironmentDetail(wtPath: string, err: unknown): Promise<string> {
  const nodeModulesPath = join(wtPath, "node_modules");
  const need =
    "the project declares verify in projects.yaml, and verify commands need the worktree's own node_modules";
  const stat = await lstat(nodeModulesPath).catch(() => null);
  if (stat === null) {
    return (
      `${need}, and ${nodeModulesPath} does not exist. ` +
      "The worktree was created without an isolated install, or the project installs no node_modules. " +
      "Dispatch again with isolated_install: true (or run the worker with PENUMBRA_ISOLATED_INSTALL_AUTO=1); " +
      "for a project that has no node_modules, remove verify from its projects.yaml entry."
    );
  }
  if (stat.isSymbolicLink()) {
    return (
      `${need}, but ${nodeModulesPath}: node_modules is a symlink into the main checkout ` +
      "(the dispatch used isolated_install: false, or isolated install is not on by default). " +
      "Dispatch again with isolated_install: true and without isolated_install: false."
    );
  }
  return String(err);
}

async function runDeclaredTestsStage(
  ctx: ReconcileCtx,
  commands: CommandArgs[],
): Promise<MergeResult | null> {
  beginShardPilot(ctx, "declared", [], ctx.deps.settings?.reconcileTestTimeoutSec ?? 300);
  ctx.state.testCommandUsed = commands.map((argv) => argv.join(" ")).join(" && ");
  try {
    await assertOwnedTestNodeModules(ctx.wt.path, "branch");
  } catch (err) {
    return await emitTestEnvironmentError(
      ctx,
      await declaredTestsEnvironmentDetail(ctx.wt.path, err),
    );
  }
  return await runDeclaredStage(ctx, "tests", commands);
}

async function runBuiltInTypecheck(
  ctx: ReconcileCtx,
  affectedPackages: string[] | null,
  timeout: number,
): Promise<MergeResult | null> {
  if (affectedPackages === null || ctx.state.deletedPackages.length > 0) {
    return await runTypecheckOnAllPackages(ctx, timeout);
  }
  if (affectedPackages.length === 0) {
    ctx.deps.log.debug({ handoffId: ctx.handoffId }, "skipping typecheck for docs-only diff");
    ctx.state.typecheckStatus = "skipped";
    return null;
  }
  return await runScopedTypecheck(ctx, affectedPackages, timeout);
}

async function emitTypecheckEnvironmentError(
  ctx: ReconcileCtx,
  err: unknown,
): Promise<MergeResult> {
  ctx.state.typecheckStatus = "error";
  ctx.deps.log.warn(
    { handoffId: ctx.handoffId, stage: "typecheck", err: String(err) },
    "verification environment failed; not attributable to dispatched code",
  );
  const result: MergeResult = {
    status: "typecheck_failed",
    regression_summary: `verification environment error (typecheck): ${String(err)}`,
    verification_environment_error: true,
  };
  await emitResult(ctx, result);
  return result;
}

async function handleTypecheckStageError(
  ctx: ReconcileCtx,
  err: unknown,
  affectedPackages: string[] | null,
): Promise<MergeResult | null> {
  if (err instanceof HeavyGateAdmissionError || err instanceof ReconcileCancelled) throw err;
  const info = commandErrorInfo(err);
  if (isResourceKilledCommand(info)) {
    return await emitResourceEnvironmentError(
      ctx,
      "typecheck",
      RESOURCE_KILL_DETAIL,
      "resource_killed",
    );
  }
  if (isVerificationEnvironmentFailure(info)) {
    return await emitTypecheckEnvironmentError(ctx, err);
  }
  ctx.state.typecheckStatus = "fail";
  const output = `${info.stdout}${info.stderr}`;
  const diagnostics = parseTypecheckDiagnostics(output);
  if (diagnostics.length > 0 && (ctx.state.changedFiles.size > 0 || affectedPackages === null)) {
    return await handleTypecheckErrorWithDiagnostics(ctx, diagnostics);
  }
  return await handleTypecheckErrorUnparsed(ctx, info, output);
}

async function runTypecheckStage(ctx: ReconcileCtx): Promise<MergeResult | null> {
  if (ctx.verify) return await runDeclaredStage(ctx, "typecheck", ctx.verify.typecheck);
  const timeout = ctx.deps.settings?.reconcileTypecheckTimeoutSec ?? 120;
  const affectedPackages = ctx.state.affectedPackages;
  try {
    return await runBuiltInTypecheck(ctx, affectedPackages, timeout);
  } catch (err: unknown) {
    if (err instanceof ReconcileCancelled) throw err;
    return await handleTypecheckStageError(ctx, err, affectedPackages);
  }
}

function didBunTestCommandPass(exitCode: number, report: BunTestReport): boolean {
  if (exitCode === 0) {
    return report.fails === null || (report.fails === 0 && report.errors === 0);
  }
  return isKnownBunTeardownPanicPass(report);
}

function isRunnerCrashWithoutSummary(info: CommandErrorInfo, report: BunTestReport): boolean {
  if (report.reachedSummary) return false;
  const output = `${info.stdout}\n${info.stderr}`;
  return (
    info.exitCode === 133 ||
    info.exitCode === 139 ||
    info.signal === "SIGSEGV" ||
    info.signal === "SIGABRT" ||
    /Bun has crashed|Segmentation fault/i.test(output)
  );
}

async function runParsedBunCommand(
  ctx: ReconcileCtx,
  argv: CommandArgs,
  cwd: string,
  deadline: TestStageDeadline,
): Promise<BunTestCommandOutcome> {
  try {
    const res = await execCmd(ctx, argv, cwd, undefined, deadline);
    const stdout = res.stdout;
    const stderr = res.stderr;
    const report = parseBunTestReport(`${stdout}${stderr}`);
    return {
      timedOut: res.timedOut === true,
      envFailure: false,
      resourceKilled: false,
      passed: res.timedOut === true ? false : didBunTestCommandPass(0, report),
      exitCode: 0,
      stdout,
      stderr,
      report,
    };
  } catch (err: unknown) {
    if (err instanceof HeavyGateAdmissionError || err instanceof ReconcileCancelled) throw err;
    if (err instanceof TestStageDeadlineExhaustedError) return environmentFailureOutcome(err);
    const info = commandErrorInfo(err);
    const report = parseBunTestReport(`${info.stdout}${info.stderr}`);
    return {
      timedOut: false,
      envFailure:
        isVerificationEnvironmentFailure(info) || isRunnerCrashWithoutSummary(info, report),
      resourceKilled: isResourceKilledCommand(info),
      passed: didBunTestCommandPass(info.exitCode, report),
      exitCode: info.exitCode,
      stdout: info.stdout,
      stderr: info.stderr,
      report,
    };
  }
}

async function runBunTestCommand(
  ctx: ReconcileCtx,
  testArgs: string[],
  cwd: string,
  deadline: TestStageDeadline,
): Promise<BunTestCommandOutcome> {
  return await runParsedBunCommand(ctx, toCommandArgs("bun", ["test", ...testArgs]), cwd, deadline);
}

// The repo's real gate shards root-level tests (test/, scripts/) through this
// exact invocation in .github/workflows/check.yml. The reconciler reuses it for
// root-shard diffs instead of an unscoped `bun test`, which cannot finish
// inside reconcileTestTimeoutSec. The gate streams the child's bun-test output
// verbatim, so the same pass/fail parser applies; a non-zero exit without a
// reachable summary fails closed exactly like an unparseable `bun test`.
const ROOT_TEST_SHARD_COMMAND: CommandArgs = [
  "bun",
  "scripts/bun-test-gate.ts",
  "--path-ignore-patterns=packages/**",
  "--path-ignore-patterns=**/console/e2e/**",
  "--path-ignore-patterns=**/visual/**",
  "--path-ignore-patterns=**/dist/**",
  "--path-ignore-patterns=**/scripts/bench*.test.ts",
];
// The merge-base baseline runs the shard's inner `bun test` argv directly —
// the gate only wraps it for panic tolerance, which didBunTestCommandPass
// already applies to parsed output.
const ROOT_TEST_SHARD_TEST_ARGS = ROOT_TEST_SHARD_COMMAND.slice(2);

function safePathToken(value: string): string {
  const token = value.replaceAll(/[^a-zA-Z0-9._-]/g, "_");
  return token.length > 0 ? token.slice(0, 120) : "unknown";
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function mergeBaseLockfileHash(ctx: ReconcileCtx): Promise<string> {
  const snapshot = requireSnapshot(ctx);
  const lockfile = await execGitSafe(
    ctx,
    ["show", `${snapshot.mergeBaseSha}:bun.lock`],
    ctx.repoDir,
  );
  if (lockfile) return sha256Hex(lockfile.stdout);
  try {
    return sha256Hex(await readFile(join(ctx.repoDir, "bun.lock"), "utf8"));
  } catch {
    return "missing";
  }
}

async function testBaselineCacheKey(ctx: ReconcileCtx, testArgs: string[]): Promise<string> {
  const snapshot = requireSnapshot(ctx);
  const installKey = baselineInstallCacheKey(ctx);
  return [
    ctx.repoDir,
    snapshot.mergeBaseSha,
    await mergeBaseLockfileHash(ctx),
    installKey,
    ...testArgs,
  ].join("\0");
}

// The baseline scratch installs with whatever its lockfile selects, which the
// merge-base sha in the key already pins. Only a declared package_manager can
// change the command for the same sha, so it joins the key.
function baselineInstallCacheKey(ctx: ReconcileCtx): string {
  const bunKey = isolatedProvisioning().ISOLATED_INSTALL_CACHE_KEY ?? ISOLATED_INSTALL_CACHE_KEY;
  const declared = ctx.deps.packageManagerFor?.(ctx.projectId);
  return declared === undefined || declared === "bun" ? bunKey : `package_manager:${declared}`;
}

function isolatedProvisioning(): CoreIsolatedProvisioning {
  return core;
}

function coreInstallRunner(ctx: ReconcileCtx): WorktreeCommandRunner | undefined {
  const exec = ctx.deps.exec;
  if (!exec && !ctx.signal) return undefined;
  return async (cmd, args, opts) => {
    const execOpts: ReconcilerExecOptions = { ...opts, cwd: opts?.cwd ?? process.cwd() };
    if (exec) return await whileActive(ctx.signal, () => exec([cmd, ...args], execOpts));

    const result = await runCommand(
      [cmd, ...args],
      execOpts.cwd,
      ctx.deps.log,
      undefined,
      opts?.timeout !== undefined ? opts.timeout / 1000 : undefined,
      {
        signal: ctx.signal,
        env: opts?.env,
        maxBuffer: opts?.maxBuffer,
        skipResourceScope: true,
      },
    );
    if (result.timedOut) throw Object.assign(new Error("install timed out"), { code: "ETIMEDOUT" });
    return result;
  };
}

function isPathInsideOrEqual(parentPath: string, childPath: string): boolean {
  const rel = relative(parentPath, childPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function environmentFailureOutcome(err: unknown): BunTestCommandOutcome {
  const info = commandErrorInfo(err);
  const output = info.stderr || info.stdout || String(err);
  return {
    timedOut: false,
    envFailure: true,
    resourceKilled: isResourceKilledCommand(info),
    passed: false,
    exitCode: info.exitCode,
    stdout: info.stdout,
    stderr: output,
    report: parseBunTestReport(output),
  };
}

// #312: worktree provisioning creates node_modules/@penumbra even when it links nothing, so a
// repo with no @penumbra packages has an empty scope. lstat, so a symlinked scope is never "empty".
async function isEmptyRealDirectory(dirPath: string): Promise<boolean> {
  const dirStat = await lstat(dirPath);
  return dirStat.isDirectory() && (await readdir(dirPath)).length === 0;
}

async function assertOwnedTestNodeModules(envRoot: string, label: string): Promise<void> {
  const rootRealpath = await realpath(envRoot);
  const nodeModulesPath = join(envRoot, "node_modules");
  const nodeModulesStat = await lstat(nodeModulesPath);
  if (nodeModulesStat.isSymbolicLink()) {
    throw new Error(
      `${label} test environment node_modules is a symlink: ${nodeModulesPath}. Recreate the worktree with isolated install before reconciling.`,
    );
  }
  if (!nodeModulesStat.isDirectory()) {
    throw new Error(
      `${label} test environment node_modules is not a directory: ${nodeModulesPath}. Recreate the worktree with isolated install before reconciling.`,
    );
  }

  const penumbraScopePath = join(nodeModulesPath, "@penumbra");
  // #310/#312: a repo with no @penumbra packages (e.g. llamactl) has no scope, or an empty real one.
  // Only a missing or empty real scope skips; other errors, symlinks or a scope without core fail closed.
  try {
    if (await isEmptyRealDirectory(penumbraScopePath)) return;
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  const corePath = join(penumbraScopePath, "core");
  const coreRealpath = await realpath(corePath);
  if (!isPathInsideOrEqual(rootRealpath, coreRealpath)) {
    throw new Error(
      `${label} test environment @penumbra/core resolves outside env: ${coreRealpath}. Recreate the worktree with isolated install before reconciling.`,
    );
  }

  for (const entry of await readdir(penumbraScopePath)) {
    const packagePath = join(penumbraScopePath, entry);
    const packageRealpath = await realpath(packagePath);
    if (!isPathInsideOrEqual(rootRealpath, packageRealpath)) {
      throw new Error(
        `${label} test environment @penumbra/${entry} resolves outside env: ${packageRealpath}. Recreate the worktree with isolated install before reconciling.`,
      );
    }
  }
}

function provisionTestLocalCache(ctx: ReconcileCtx, envRoot: string): void {
  isolatedProvisioning().provisionLocalCache(ctx.repoDir, envRoot);
}

interface TestStageDeadline {
  expiresAtMs: number;
}

function remainingStageMs(deadline: TestStageDeadline): number {
  return deadline.expiresAtMs - Date.now();
}

function remainingStageSeconds(deadline: TestStageDeadline): number {
  return remainingStageMs(deadline) / 1000;
}

async function runBunTestBaseline(
  ctx: ReconcileCtx,
  testArgs: string[],
  timeoutSeconds: number,
): Promise<BunTestCommandOutcome> {
  const { deps, handoffId } = ctx;
  const snapshot = requireSnapshot(ctx);
  const scratchRoot = deps.rebaseScratchRoot ?? join(homedir(), ".penumbra", "rebase-scratch");
  const scratchPath = join(scratchRoot, "test-baseline", safePathToken(handoffId));
  await ctx.heavyStage?.ensureLocal();
  throwIfCancelled(ctx.signal);
  const deadline = { expiresAtMs: Date.now() + timeoutSeconds * 1000 };
  await mkdir(dirname(scratchPath), { recursive: true });
  await cleanupGit(ctx, ["worktree", "remove", "--force", scratchPath], ctx.repoDir);
  await rm(scratchPath, { recursive: true, force: true }).catch(noop);
  try {
    await execGit(
      ctx,
      ["worktree", "add", "--detach", scratchPath, snapshot.mergeBaseSha],
      ctx.repoDir,
    );
    const provisioning = isolatedProvisioning();
    provisioning.prepareEscapingFileDependencyLinks(ctx.repoDir, scratchPath);
    provisioning.provisionLocalCache(ctx.repoDir, scratchPath);
    const installRemainingMs = remainingStageMs(deadline);
    if (installRemainingMs <= 0) throw new Error("baseline deadline exhausted before install");
    await provisioning.runIsolatedInstall(scratchPath, {
      runner: coreInstallRunner(ctx),
      signal: ctx.signal,
      timeoutMs: installRemainingMs,
      packageManager: ctx.deps.packageManagerFor?.(ctx.projectId),
    });
    throwIfCancelled(ctx.signal);
    provisioning.materializeWorkspaceLinks(scratchPath);
    await assertOwnedTestNodeModules(scratchPath, "baseline");
    if (remainingStageMs(deadline) <= 0) {
      throw new Error("baseline deadline exhausted before test run");
    }
    return await runBunTestCommand(ctx, testArgs, scratchPath, deadline);
  } catch (err) {
    throwIfCancelled(ctx.signal);
    if (err instanceof HeavyGateAdmissionError || err instanceof ReconcileCancelled) throw err;
    return environmentFailureOutcome(err);
  } finally {
    await cleanupGit(ctx, ["worktree", "remove", "--force", scratchPath], ctx.repoDir);
    await rm(scratchPath, { recursive: true, force: true }).catch(noop);
  }
}

async function waitForSharedBaseline(
  pending: Promise<BunTestCommandOutcome>,
  signal?: AbortSignal,
): Promise<BunTestCommandOutcome> {
  if (!signal) return await pending;
  throwIfCancelled(signal);
  const interrupted = Promise.withResolvers<never>();
  const onAbort = (): void => {
    interrupted.reject(new ReconcileCancelled());
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([pending, interrupted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function getCachedBunTestBaseline(
  ctx: ReconcileCtx,
  testArgs: string[],
  timeoutSeconds: number,
): Promise<BunTestCommandOutcome> {
  const key = await testBaselineCacheKey(ctx, testArgs);
  const evict = (pending: Promise<BunTestCommandOutcome>): void => {
    if (testBaselineCache.get(key) === pending) testBaselineCache.delete(key);
  };
  for (;;) {
    throwIfCancelled(ctx.signal);
    const shared = testBaselineCache.get(key);
    const pending = shared ?? runBunTestBaseline(ctx, testArgs, timeoutSeconds);
    if (!shared) testBaselineCache.set(key, pending);
    // Only the owner needs to wait for baseline cleanup on cancellation.
    const waiterSignal = shared && ctx.signal;
    try {
      const outcome = await waitForSharedBaseline(pending, waiterSignal);
      if (outcome.envFailure || outcome.timedOut) evict(pending);
      return outcome;
    } catch (err) {
      throwIfCancelled(waiterSignal);
      evict(pending);
      if (!(err instanceof ReconcileCancelled)) throw err;
      // A shared run uses its owner's signal. Still-active waiters retry.
    }
  }
}

function testOutcomeOutput(outcome: BunTestCommandOutcome): string {
  return outcome.stderr || outcome.stdout || outcome.report.rawOutput;
}

function formatNewTestFailures(newKeys: string[], outcome: BunTestCommandOutcome): string {
  if (newKeys.length === 0) {
    return testOutcomeOutput(outcome) || "tests failed";
  }
  const visible = newKeys.slice(0, 20).map((key) => key.replace(/^fail:|^error:/, ""));
  if (newKeys.length > 20) visible.push(`... (${String(newKeys.length - 20)} more)`);
  const detail = testOutcomeOutput(outcome);
  return `new test failures:\n${visible.join("\n")}${detail ? `\n\n${detail}` : ""}`;
}

function findNewFailureKeys(
  branch: BunTestCommandOutcome,
  baseline: BunTestCommandOutcome,
): string[] {
  const baselineKeys = new Set(baseline.report.failureKeys);
  return branch.report.failureKeys.filter((key) => !baselineKeys.has(key));
}

function canCompareAgainstBaseline(outcome: BunTestCommandOutcome): boolean {
  return (
    outcome.report.reachedSummary && !outcome.passed && !outcome.timedOut && !outcome.envFailure
  );
}

function summaryTestCount(output: string): number | null {
  const matches = [...output.matchAll(/Ran\s+(\d+)\s+tests?\b/g)];
  const last = matches.at(-1);
  return last?.[1] ? Number.parseInt(last[1], 10) : null;
}

function isCredibleBunTestBaseline(outcome: BunTestCommandOutcome): boolean {
  const { report } = outcome;
  if (report.pass === null) return false;
  const ran = summaryTestCount(report.output);
  if (ran === null) return false;
  const accountedTests = report.pass + (report.fails ?? 0);
  if (report.pass > ran || accountedTests > ran) return false;
  // A zero-pass baseline whose reported failures are only load errors cannot
  // establish whether branch failures are regressions or missing dependencies.
  return !(
    report.pass === 0 &&
    report.failureKeys.length > 0 &&
    report.failureKeys.every((key) => key.startsWith("error:"))
  );
}

async function emitTestFailure(
  ctx: ReconcileCtx,
  regressionSummary: string,
  timedOut = false,
): Promise<MergeResult> {
  ctx.state.testStatus = "fail";
  const result: MergeResult = {
    status: "test_failed",
    regression_summary: regressionSummary,
    ...(timedOut ? { timed_out: true } : {}),
  };
  await emitResult(ctx, result);
  return result;
}

async function emitTestEnvironmentError(
  ctx: ReconcileCtx,
  regressionSummary: string,
  opts: { timedOut?: boolean } = {},
): Promise<MergeResult> {
  ctx.state.testStatus = "error";
  ctx.deps.log.warn(
    { handoffId: ctx.handoffId, stage: "tests", err: regressionSummary },
    "verification environment failed; not attributable to dispatched code",
  );
  const result: MergeResult = {
    status: "test_failed",
    regression_summary: `verification environment error (tests): ${regressionSummary}`,
    verification_environment_error: true,
    ...(opts.timedOut === true ? { timed_out: true } : {}),
  };
  await emitResult(ctx, result);
  return result;
}

async function emitResourceEnvironmentError(
  ctx: ReconcileCtx,
  stage: "tests" | "typecheck",
  detail: string,
  kind: "resource_admission_timeout" | "resource_killed",
): Promise<MergeResult> {
  if (stage === "typecheck") ctx.state.typecheckStatus = "error";
  else ctx.state.testStatus = "error";
  ctx.deps.log.warn(
    { handoffId: ctx.handoffId, stage, kind, detail },
    "verification hit a host resource limit; not attributable to dispatched code",
  );
  const result: MergeResult = {
    status: stage === "typecheck" ? "typecheck_failed" : "test_failed",
    regression_summary: `verification environment error (${stage}): ${detail}`,
    verification_environment_error: true,
    ...(kind === "resource_killed"
      ? { resource_killed: true as const }
      : { resource_admission_timeout: true as const }),
  };
  await emitResult(ctx, result);
  return result;
}

function stageRunsCommands(state: ReconcileState, stage: "tests" | "typecheck"): boolean {
  const { affectedPackages } = state;
  if (affectedPackages === null || affectedPackages.length > 0) return true;
  return stage === "typecheck" ? state.deletedPackages.length > 0 : state.runRootTestShard;
}

async function runHeavyStage(
  ctx: ReconcileCtx,
  stage: "tests" | "typecheck",
  run: () => Promise<MergeResult | null>,
): Promise<MergeResult | null> {
  const gate = ctx.deps.heavyStageGate;
  const remote = ctx.deps.remoteHeavyRunner?.() ?? null;
  // Declared verify commands run for every diff, docs-only included.
  const runsCommands = ctx.verify !== undefined || stageRunsCommands(ctx.state, stage);
  if (!remote) {
    if (!gate || !runsCommands) return await run();
    const entry = await gate.enter(`reconcile-${stage}`, ctx.signal);
    if (!entry.ok) {
      throwIfCancelled(ctx.signal);
      return await emitResourceEnvironmentError(
        ctx,
        stage,
        entry.reason,
        "resource_admission_timeout",
      );
    }
    try {
      throwIfCancelled(ctx.signal);
      return await run();
    } finally {
      await entry.release();
    }
  }
  if (!runsCommands) return await run();

  type GateLease = Extract<HeavyJobGateEntry, { ok: true }>;
  let entryPromise: Promise<GateLease> | undefined;
  const ensureLocal = async (): Promise<void> => {
    if (!gate) return;
    entryPromise ??= gate.enter(`reconcile-${stage}`, ctx.signal).then((entry) => {
      if (!entry.ok) throw new HeavyGateAdmissionError(entry.reason);
      return entry;
    });
    await entryPromise;
    throwIfCancelled(ctx.signal);
  };
  const disposePreparation = remote.prepare?.(ctx.wt.path, ctx.signal);
  ctx.heavyStage = { stage, ensureLocal, remote };
  try {
    return await run();
  } catch (err) {
    throwIfCancelled(ctx.signal);
    if (err instanceof HeavyGateAdmissionError) {
      return await emitResourceEnvironmentError(
        ctx,
        stage,
        err.reason,
        "resource_admission_timeout",
      );
    }
    throw err;
  } finally {
    disposePreparation?.();
    ctx.heavyStage = undefined;
    if (entryPromise) {
      const entry = await entryPromise.catch(() => undefined);
      if (entry) await entry.release();
    }
  }
}

function isRedPhaseReconcile(ctx: ReconcileCtx): boolean {
  return [ctx.handoff?.branch_name, ctx.wt.branchName].some(
    (branch) => branch?.startsWith("test/red-") === true,
  );
}

async function emitRedConfirmed(
  ctx: ReconcileCtx,
  summary = "RED-phase tests failed as expected",
): Promise<MergeResult> {
  ctx.state.testStatus = "pass";
  const result: MergeResult = {
    status: "red_confirmed",
    regression_summary: summary,
  };
  await emitResult(ctx, result);
  return result;
}

async function emitRedConfirmedWithoutBaseline(
  ctx: ReconcileCtx,
  issue: string,
): Promise<MergeResult> {
  return await emitRedConfirmed(
    ctx,
    `RED-phase tests failed as expected (baseline unavailable: ${issue}; no comparison made)`,
  );
}

function bunTestBaselineIssue(baseline: BunTestCommandOutcome): string | null {
  if (baseline.timedOut) return "baseline tests timed out";
  if (baseline.resourceKilled) return `baseline ${RESOURCE_KILL_DETAIL}`;
  if (baseline.envFailure) {
    return testOutcomeOutput(baseline) || "empty stdout/stderr from baseline test command";
  }
  if (!baseline.report.reachedSummary) {
    return testOutcomeOutput(baseline) || "baseline tests did not reach a summary";
  }
  if (!isCredibleBunTestBaseline(baseline)) {
    return "baseline ran no successful tests and reported only load errors";
  }
  return null;
}

async function confirmRedOutcome(
  ctx: ReconcileCtx,
  testArgs: string[],
  timeoutSeconds: number,
  outcome: BunTestCommandOutcome,
  deferRejection: boolean,
): Promise<MergeResult | null> {
  if (outcome.report.assertionFailureKeys.length === 0) {
    ctx.state.testStatus = "fail";
    return deferRejection ? null : await emitRedRejection(ctx);
  }
  let baseline: BunTestCommandOutcome;
  try {
    baseline = await getCachedBunTestBaseline(ctx, testArgs, timeoutSeconds);
  } catch (err: unknown) {
    if (err instanceof HeavyGateAdmissionError) throw err;
    return await emitRedConfirmedWithoutBaseline(ctx, String(err));
  }
  const issue = bunTestBaselineIssue(baseline);
  if (issue !== null) return await emitRedConfirmedWithoutBaseline(ctx, issue);

  const newFailureKeys = new Set(findNewFailureKeys(outcome, baseline));
  if (outcome.report.assertionFailureKeys.some((key) => newFailureKeys.has(key))) {
    return await emitRedConfirmed(ctx);
  }
  ctx.state.testStatus = "fail";
  return deferRejection ? null : await emitRedRejection(ctx);
}

async function emitRedRejection(ctx: ReconcileCtx): Promise<MergeResult> {
  return await emitTestFailure(
    ctx,
    ctx.state.testStatus === "fail"
      ? "RED branch added no new failing test"
      : "RED-phase tests unexpectedly passed",
  );
}

async function compareOutcomeAgainstBaseline(
  ctx: ReconcileCtx,
  testArgs: string[],
  timeoutSeconds: number,
  outcome: BunTestCommandOutcome,
): Promise<MergeResult | null> {
  const baseline = await getCachedBunTestBaseline(ctx, testArgs, timeoutSeconds);
  const issue = bunTestBaselineIssue(baseline);
  if (baseline.resourceKilled) {
    return await emitResourceEnvironmentError(
      ctx,
      "tests",
      `baseline ${RESOURCE_KILL_DETAIL}`,
      "resource_killed",
    );
  }
  if (issue !== null) return await emitTestEnvironmentError(ctx, issue);
  const newFailureKeys = findNewFailureKeys(outcome, baseline);
  if (newFailureKeys.length === 0) {
    ctx.deps.log.warn(
      { handoffId: ctx.handoffId, testArgs },
      "scoped tests failed only with failures already present at branch base",
    );
    ctx.state.testStatus = "pass";
    return null;
  }
  return await emitTestFailure(ctx, formatNewTestFailures(newFailureKeys, outcome));
}

async function evaluateBunTestOutcome(
  ctx: ReconcileCtx,
  testArgs: string[],
  timeoutSeconds: number,
  outcome: BunTestCommandOutcome,
  opts: { deferRedRejection?: boolean } = {},
): Promise<MergeResult | null> {
  if (outcome.timedOut) {
    return await emitTestEnvironmentError(ctx, "tests timed out", { timedOut: true });
  }
  if (outcome.resourceKilled) {
    return await emitResourceEnvironmentError(
      ctx,
      "tests",
      RESOURCE_KILL_DETAIL,
      "resource_killed",
    );
  }
  if (outcome.envFailure) {
    return await emitTestEnvironmentError(
      ctx,
      testOutcomeOutput(outcome) || "empty stdout/stderr from test command",
    );
  }
  const redPhase = isRedPhaseReconcile(ctx);
  const deferRedRejection = opts.deferRedRejection === true;
  if (outcome.passed) {
    if (redPhase && !deferRedRejection) return await emitRedRejection(ctx);
    if (!redPhase) ctx.state.testStatus = "pass";
    return null;
  }
  if (redPhase) {
    return await confirmRedOutcome(ctx, testArgs, timeoutSeconds, outcome, deferRedRejection);
  }
  if (!canCompareAgainstBaseline(outcome)) {
    return await emitTestFailure(ctx, testOutcomeOutput(outcome) || "tests failed");
  }

  return await compareOutcomeAgainstBaseline(ctx, testArgs, timeoutSeconds, outcome);
}

async function runTestsStage(ctx: ReconcileCtx): Promise<MergeResult | null> {
  if (ctx.verify) return await runDeclaredTestsStage(ctx, ctx.verify.tests);
  const { deps, wt, handoffId, state } = ctx;
  try {
    deps.log.debug({ handoffId }, "scoping tests from git diff");
    const timeout = deps.settings?.reconcileTestTimeoutSec ?? 300;
    const deadline = { expiresAtMs: Date.now() + timeout * 1000 };
    const affectedPackages = state.affectedPackages;

    if (affectedPackages === null) {
      deps.log.debug({ handoffId }, "running full test suite in worktree");
      beginShardPilot(ctx, "full", [], timeout);
      state.testCommandUsed = "bun test";
      provisionTestLocalCache(ctx, wt.path);
      try {
        await assertOwnedTestNodeModules(wt.path, "branch");
      } catch (err) {
        return await emitTestEnvironmentError(ctx, String(err));
      }
      // Deliberate check-then-run TOCTOU: filesystem tampering after this point
      // is outside the reconciler's threat model.
      return await evaluateBunTestOutcome(
        ctx,
        [],
        timeout,
        await runBunTestCommand(ctx, [], wt.path, deadline),
      );
    }
    if (affectedPackages.length === 0 && !state.runRootTestShard) {
      deps.log.debug({ handoffId }, "skipping tests for docs-only diff");
      state.testCommandUsed = "skipped (docs-only diff)";
      state.testStatus = "skipped";
      return null;
    }
    const scopedTestPaths = affectedPackages.map((pkg) => `${pkg}/test/`);
    for (const testPath of scopedTestPaths) {
      if (!isValidTestPackagePath(testPath)) {
        return await emitInvalidInputResult(ctx, "invalid_test_package_path", {
          field: "test_path",
          value: testPath,
        });
      }
    }
    deps.log.debug(
      { handoffId, affectedPackages, rootTestShard: state.runRootTestShard },
      "running scoped tests in worktree",
    );
    provisionTestLocalCache(ctx, wt.path);
    try {
      await assertOwnedTestNodeModules(wt.path, "branch");
    } catch (err) {
      return await emitTestEnvironmentError(ctx, String(err));
    }
    // Deliberate check-then-run TOCTOU: filesystem tampering after this point
    // is outside the reconciler's threat model.
    return await runDiffScopedShards(ctx, scopedTestPaths, deadline, timeout);
  } catch (err: unknown) {
    return await emitTestsStageError(ctx, err);
  }
}

async function emitTestsStageError(ctx: ReconcileCtx, err: unknown): Promise<MergeResult> {
  if (err instanceof HeavyGateAdmissionError || err instanceof ReconcileCancelled) throw err;
  const { deps, handoffId, state } = ctx;
  const info = commandErrorInfo(err);
  if (isResourceKilledCommand(info)) {
    return await emitResourceEnvironmentError(
      ctx,
      "tests",
      RESOURCE_KILL_DETAIL,
      "resource_killed",
    );
  }
  if (isVerificationEnvironmentFailure(info)) {
    state.testStatus = "error";
    deps.log.warn(
      { handoffId, stage: "tests", err: String(err) },
      "verification environment failed; not attributable to dispatched code",
    );
    const result: MergeResult = {
      status: "test_failed",
      regression_summary: `verification environment error (tests): ${String(err)}`,
      verification_environment_error: true,
    };
    await emitResult(ctx, result);
    return result;
  }
  state.testStatus = "fail";
  const result: MergeResult = {
    status: "test_failed",
    regression_summary: info.stderr || info.stdout || String(err),
  };
  await emitResult(ctx, result);
  return result;
}

function guardShardPilot(ctx: ReconcileCtx, call: () => void): void {
  try {
    call();
  } catch (err) {
    ctx.deps.log.warn({ handoffId: ctx.handoffId, err: String(err) }, "shard pilot hook failed");
  }
}

function beginShardPilot(
  ctx: ReconcileCtx,
  scope: ShardPilotScope,
  testPaths: string[],
  timeoutSeconds: number,
): ShardPilotHandle | undefined {
  let handle: ShardPilotHandle | undefined;
  guardShardPilot(ctx, () => {
    handle = ctx.deps.shardPilot?.()?.begin({
      handoffId: ctx.handoffId,
      projectId: ctx.projectId,
      worktreeRoot: ctx.wt.path,
      testPaths,
      scope,
      deadlineMs: timeoutSeconds * 1000,
      signal: ctx.signal,
    });
  });
  return handle;
}

// Reads an existing baseline cache entry without computing its key through git or starting a run.
async function peekBunTestBaseline(
  ctx: ReconcileCtx,
  testArgs: string[],
): Promise<BunTestCommandOutcome | null> {
  try {
    const { mergeBaseSha } = requireSnapshot(ctx);
    const installKey = baselineInstallCacheKey(ctx);
    for (const [key, pending] of testBaselineCache) {
      const parts = key.split("\0");
      if (parts[0] !== ctx.repoDir || parts[1] !== mergeBaseSha || parts[3] !== installKey)
        continue;
      if (parts.slice(4).join("\0") === testArgs.join("\0")) return await pending;
    }
    return null;
  } catch {
    return null;
  }
}

async function runDiffScopedShards(
  ctx: ReconcileCtx,
  scopedTestPaths: string[],
  deadline: TestStageDeadline,
  timeoutSeconds: number,
): Promise<MergeResult | null> {
  const commandsUsed: string[] = [];
  if (scopedTestPaths.length > 0) {
    commandsUsed.push(`bun test ${scopedTestPaths.join(" ")}`);
    ctx.state.testCommandUsed = commandsUsed.join(" && ");
    const scope = ctx.state.runRootTestShard ? "root_shard" : "scoped";
    const pilot = beginShardPilot(ctx, scope, scopedTestPaths, timeoutSeconds);
    let outcome: BunTestCommandOutcome;
    let scopedResult: MergeResult | null;
    try {
      outcome = await runBunTestCommand(ctx, scopedTestPaths, ctx.wt.path, deadline);
      scopedResult = await evaluateBunTestOutcome(ctx, scopedTestPaths, timeoutSeconds, outcome, {
        deferRedRejection: ctx.state.runRootTestShard,
      });
    } catch (err) {
      guardShardPilot(ctx, () => pilot?.abandon(err));
      throw err;
    }
    const settled = {
      outcome,
      result: scopedResult,
      baseline: (): Promise<BunTestCommandOutcome | null> =>
        peekBunTestBaseline(ctx, scopedTestPaths),
    };
    guardShardPilot(ctx, () => pilot?.settle(settled));
    if (scopedResult) return scopedResult;
  }
  if (ctx.state.runRootTestShard) {
    commandsUsed.push(ROOT_TEST_SHARD_COMMAND.join(" "));
    ctx.state.testCommandUsed = commandsUsed.join(" && ");
    const rootResult = await evaluateBunTestOutcome(
      ctx,
      [...ROOT_TEST_SHARD_TEST_ARGS],
      timeoutSeconds,
      await runParsedBunCommand(ctx, ROOT_TEST_SHARD_COMMAND, ctx.wt.path, deadline),
    );
    if (rootResult) return rootResult;
  }
  return null;
}

async function runPrCreationStage(ctx: ReconcileCtx): Promise<MergeResult> {
  const { deps, wt, baseRef, handoffId, handoff, state } = ctx;
  const snapshot = requireSnapshot(ctx);
  deps.log.debug({ handoffId }, "acquired global merge lock");
  try {
    const dispatchPrompt = handoff?.message ?? "<unknown>";
    const agentName = handoff?.to_agent ?? "<unknown>";
    const conversationId = handoff?.conversation_id ?? null;
    const diffNames = await execGit(ctx, ["diff", "--name-only", snapshot.diffSpec], ctx.repoDir);
    if (!diffNames.stdout.trim()) {
      const result: MergeResult = { status: "no_changes" };
      deps.log.info(
        { handoffId, branch: wt.branchName },
        "reconciliation complete — no branch changes",
      );
      await emitResult(ctx, result);
      return result;
    }
    const diffStatsRes = await execGit(ctx, ["diff", snapshot.diffSpec, "--shortstat"], wt.path);
    state.diffStats = parseShortStat(diffStatsRes.stdout);
    if (ctx.mode === "full") {
      await attemptAutoRebase(ctx);
    }
    throwIfCancelled(ctx.signal);
    const shouldOpenPr = ctx.mode === "full" && handoff?.open_pr_on_review === true;
    if (!shouldOpenPr) {
      const result: MergeResult = { status: "verified" };
      deps.log.info(
        { handoffId, branch: wt.branchName },
        "reconciliation complete — verified without PR",
      );
      await emitResult(ctx, result);
      return result;
    }
    const createPR = deps.createDispatchPR ?? createDispatchPR;
    const titleLine = dispatchPrompt.split("\n")[0] ?? "";
    const prResult = await whileActive(ctx.signal, () =>
      createPR(
        {
          branch: wt.branchName,
          baseBranch: baseRef,
          title: `[${agentName}] ${titleLine.slice(0, 60)}`,
          body: renderDispatchPRBody({
            agentName,
            handoffId,
            conversationId,
            prompt: dispatchPrompt,
            typecheckStatus: "pass",
            testCommand: state.testCommandUsed,
            testSummary: "pass",
            diffStats: diffStatsRes.stdout,
          }),
          draft: false,
          cwd: wt.path,
        },
        deps.log,
        {
          run: async (file, args, { cwd, env }) => {
            try {
              const result = await runCommand(
                [file, ...args],
                cwd,
                deps.log,
                undefined,
                undefined,
                {
                  signal: ctx.signal,
                  env,
                  skipResourceScope: true,
                },
              );
              return { ...result, code: 0 };
            } catch (err) {
              if (!(err instanceof CommandFailure)) throw err;
              const { exitCode: code, stdout, stderr } = commandErrorInfo(err);
              return { stdout, stderr, code };
            }
          },
        },
      ),
    );

    const result: MergeResult = {
      status: "pr_opened",
      pr_url: prResult.url,
      pr_number: prResult.number,
    };
    deps.log.info(
      { handoffId, prUrl: prResult.url, prNumber: prResult.number },
      "reconciliation complete — PR opened",
    );
    await emitResult(ctx, result);
    return result;
  } catch (err: unknown) {
    throwIfCancelled(ctx.signal);
    deps.log.error({ handoffId, err: String(err) }, "PR creation failed");
    const result: MergeResult = {
      status: "pr_creation_failed",
      regression_summary: String(err),
      ...(err instanceof PRBaseUnavailableError ? { error_code: err.code } : {}),
    };
    await emitResult(ctx, result);
    return result;
  }
}

async function runReconcileChecks(ctx: ReconcileCtx): Promise<MergeResult | null> {
  throwIfCancelled(ctx.signal);
  if (ctx.mode === "git-only") return null;
  const typecheck = await runHeavyStage(ctx, "typecheck", () => runTypecheckStage(ctx));
  if (typecheck) return typecheck;
  throwIfCancelled(ctx.signal);
  const tests = await runHeavyStage(ctx, "tests", () => runTestsStage(ctx));
  if (!tests) throwIfCancelled(ctx.signal);
  return tests;
}

export function createMergeReconciler(
  deps: ReconcilerDeps,
): (handoffId: string, signal?: AbortSignal) => Promise<MergeResult> {
  async function reconcileWorktree(request: ReconcileRequest): Promise<MergeResult> {
    const { deps, handoffId, signal } = request;
    throwIfCancelled(signal);
    const wt = deps.worktreeManager.getWorktree(handoffId);
    if (!wt) {
      deps.log.debug({ handoffId }, "no worktree found for reconciliation, skipping");
      return { status: "merged" };
    }

    deps.log.info({ handoffId, path: wt.path }, "starting worktree reconciliation");
    const startedAtMs = Date.now();
    const handoff = await whileActive(signal, () => deps.getHandoff(handoffId));
    const projectId = handoff?.project_id ?? wt.projectId ?? undefined;
    const mode = deps.reconcileModeFor?.(projectId) ?? "full";
    if (mode === "off") {
      deps.log.info({ handoffId, projectId }, "reconcile disabled for project; skipping");
      return { status: "merged" };
    }
    // Compute baseRef up front so the rebase/verdict/no-changes/diffStats stages
    // all share the same value. Validation happens after the ctx is in scope.
    const baseRef =
      handoff?.branch_base && handoff.branch_base !== "main" ? handoff.branch_base : "main";
    const repoDir = await whileActive(signal, () => resolveReconcileRepoDir(request, handoff, wt));

    const ctx: ReconcileCtx = {
      ...request,
      handoff,
      mode,
      projectId,
      verify: deps.verifyCommandsFor?.(projectId),
      wt,
      baseRef,
      repoDir,
      startedAtMs,
      snapshot: null,
      packageJsonCache: new Map<string, WorkspacePackageJson | null>(),
      state: {
        typecheckStatus: "skipped",
        testStatus: "skipped",
        diffStats: { filesChanged: 0, linesAdded: 0, linesDeleted: 0 },
        rebaseOutcome: { attempted: false, result: "skipped" },
        affectedPackages: null,
        deletedPackages: [],
        packagesToBuild: null,
        changedFiles: new Set<string>(),
        runRootTestShard: false,
        testCommandUsed: "bun test",
      },
    };

    if (!isValidGitRef(wt.branchName)) {
      return await emitInvalidInputResult(ctx, "invalid_branch", {
        field: "branch",
        value: wt.branchName,
      });
    }
    if (!isValidGitRef(baseRef)) {
      return await emitInvalidInputResult(ctx, "invalid_branch_base", {
        field: "branch_base",
        value: baseRef,
      });
    }

    const unresolvedBase = await resolveReconcileSnapshot(ctx);
    if (unresolvedBase) {
      deps.log.warn(
        { handoffId, baseRef, repoDir: ctx.repoDir, tried: unresolvedBase },
        "reconcile branch_base does not resolve in the project repo",
      );
      return await emitInvalidInputResult(
        ctx,
        "invalid_branch_base",
        {
          field: "branch_base",
          value: baseRef,
          reason: "unresolvable",
          tried: unresolvedBase.join(", "),
        },
        { verification_environment_error: true },
      );
    }
    await gatherChangedFiles(ctx);

    const checksResult = await runReconcileChecks(ctx);
    if (checksResult) return checksResult;

    return await globalMergeLock.withLock(async () => {
      throwIfCancelled(signal);
      return await runPrCreationStage(ctx);
    });
  }

  return async (handoffId, signal) => {
    const request = { deps, handoffId, signal };
    try {
      return await reconcileWorktree(request);
    } catch (err) {
      if (!(err instanceof ReconcileCancelled)) throw err;
      deps.log.info({ handoffId }, "reconciliation cancelled");
      const result: MergeResult = { status: "cancelled" };
      await emitResult(request, result);
      return result;
    }
  };
}
