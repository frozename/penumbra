import type { Logger } from "@penumbra/core";

import { SHADOW_CHECK_CLASSES } from "@penumbra/core/normalize/shadow-check-output";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

import type { SandboxLeaseRecords } from "./sandbox-lease-record.js";

import { DEFAULT_SNAPSHOT_BUDGET } from "./shadow-snapshot.js";
import {
  processGroupAlive,
  readStream,
  signalSubprocessGroup,
  type Subprocess,
  utf8Prefix,
} from "./subprocess-io.js";
import { interpretTesthostExit } from "./testhost-exit.js";

export {
  interpretTesthostExit,
  TESTHOST_NOT_RUN_EXIT,
  TESTHOST_USAGE_EXIT,
  type TesthostVerdict,
} from "./testhost-exit.js";

export type RemoteHeavyLeg = "primary" | "shadow";
export const DEFAULT_REMOTE_OUTPUT_MAX_BYTES = 1024 * 1024;

export const REMOTE_HEAVY_CLASSES = SHADOW_CHECK_CLASSES;
export type RemoteHeavyClass = (typeof REMOTE_HEAVY_CLASSES)[number];
/** The configured remote-heavy mode (`remote.backend` in config): which client command runs the check. */
export type RemoteHeavyBackend = "testhost" | "llamactl" | "shadow";
/** Where a remote heavy check actually ran: the testhost-run client or the cell sandbox client. */
export type RemoteHeavyExecutor = "testhost" | "cell";
export const TESTHOST_FORWARDED_ENV = [
  "CLAUDECODE",
  "LANG",
  "LC_ALL",
  "TZ",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
] as const;
const TESTHOST_CONTROL_ENV = [
  "TESTHOST_CONFIG",
  "TESTHOST_VAR",
  "TESTHOST_DISABLE",
  "PENUMBRA_REMOTE_HEAVY",
] as const;

const CLASS_CAP_MS: Record<RemoteHeavyClass, number> = {
  test: 300_000,
  typecheck: 600_000,
  lint: 300_000,
};

export interface ResolvedRemoteHeavyConfig {
  backend: RemoteHeavyBackend;
  command: string[];
  sandboxCommand?: string[];
  shadowRate?: number;
  shadowMaxConcurrent?: number;
  shadowFingerprintWaitMs?: number;
  shadowSnapshotBudget?: Partial<import("./shadow-snapshot.js").SnapshotBudget>;
  terminals: boolean;
  reconciler: boolean;
  /** #713: refusal policy; absent means "local" (the historical host fallback). */
  onRefusal?: "local" | "block";
  deadlineSlackMs: number;
}

interface RemoteHeavyConfigInput {
  remote?: {
    enabled?: boolean;
    backend?: RemoteHeavyBackend;
    command?: string[];
    sandbox_command?: string[];
    shadow_rate?: number;
    shadow_max_concurrent?: number;
    shadow_fingerprint_wait_ms?: number;
    shadow_snapshot_max_bytes?: number;
    shadow_snapshot_max_files?: number;
    shadow_snapshot_timeout_ms?: number;
    terminals?: boolean;
    reconciler?: boolean;
    on_refusal?: "local" | "block";
    deadline_slack_s?: number;
  };
}

function resolveShadowControls(
  remote: NonNullable<RemoteHeavyConfigInput["remote"]>,
): Partial<ResolvedRemoteHeavyConfig> {
  return {
    shadowRate: remote.shadow_rate ?? 1,
    shadowMaxConcurrent: remote.shadow_max_concurrent ?? 2,
    shadowFingerprintWaitMs: remote.shadow_fingerprint_wait_ms ?? 250,
    shadowSnapshotBudget: {
      bytes: remote.shadow_snapshot_max_bytes ?? DEFAULT_SNAPSHOT_BUDGET.bytes,
      files: remote.shadow_snapshot_max_files ?? DEFAULT_SNAPSHOT_BUDGET.files,
      timeMs: remote.shadow_snapshot_timeout_ms ?? DEFAULT_SNAPSHOT_BUDGET.timeMs,
    },
  };
}

export function resolveRemoteHeavyConfig(
  raw: RemoteHeavyConfigInput | undefined,
): ResolvedRemoteHeavyConfig | null {
  const remote = raw?.remote;
  if (remote?.enabled !== true) return null;
  const backend = remote.backend ?? "testhost";
  const sandboxCommand =
    remote.sandbox_command === undefined ? undefined : [...remote.sandbox_command];
  if (backend !== "testhost" && (!sandboxCommand || sandboxCommand.length === 0)) return null;
  const command =
    backend === "llamactl"
      ? sandboxCommand
      : remote.command === undefined
        ? undefined
        : [...remote.command];
  if (command === undefined || command.length === 0) return null;
  return {
    backend,
    command,
    ...(sandboxCommand === undefined ? {} : { sandboxCommand }),
    ...(backend === "shadow" ? resolveShadowControls(remote) : {}),
    terminals: remote.terminals ?? true,
    reconciler: remote.reconciler ?? true,
    ...(remote.on_refusal === undefined ? {} : { onRefusal: remote.on_refusal }),
    deadlineSlackMs: (remote.deadline_slack_s ?? 420) * 1000,
  };
}

/**
 * Maps the configured remote-heavy mode (`backend`) to the executor that runs the check.
 * Single source of truth for both the spawn result's `executor` label and the remote heavy
 * log line, so the two sites cannot drift. Exhaustive over `RemoteHeavyBackend`: a new
 * backend is a compile error (`never`), never a silent default.
 */
export function remoteHeavyExecutorFor(backend: RemoteHeavyBackend): RemoteHeavyExecutor {
  switch (backend) {
    case "testhost":
      return "testhost";
    case "shadow":
      // The shadow backend keeps the testhost command authoritative.
      return "testhost";
    case "llamactl":
      return "cell";
    default: {
      const exhaustive: never = backend;
      throw new Error(`unmapped remote heavy backend: ${String(exhaustive)}`);
    }
  }
}

export interface RemoteHeavyPlacement {
  prefer: string;
  requireOs: string;
}

function commandForLeg(cfg: ResolvedRemoteHeavyConfig, leg: RemoteHeavyLeg): string[] {
  return leg === "shadow" ? (cfg.sandboxCommand ?? []) : cfg.command;
}

export function buildTesthostArgv(
  cfg: ResolvedRemoteHeavyConfig,
  req: {
    worktreeRoot: string;
    cwd: string;
    jobClass: RemoteHeavyClass;
    timeoutMs?: number;
    tag: string;
    argv: string[];
    placement?: RemoteHeavyPlacement;
    /** `llamactl sandbox run --lease-record <file>`: where the client writes the lease record. */
    leaseRecord?: string;
  },
  leg: RemoteHeavyLeg = "primary",
): string[] {
  const cwd = relative(req.worktreeRoot, req.cwd) || ".";
  return [
    ...commandForLeg(cfg, leg),
    "run",
    ...(req.leaseRecord === undefined ? [] : ["--lease-record", req.leaseRecord]),
    "--worktree",
    req.worktreeRoot,
    "--cwd",
    cwd,
    "--class",
    req.jobClass,
    "--local",
    "defer",
    "--shadow",
    "never",
    ...(req.timeoutMs ? ["--timeout", String(Math.max(1, Math.ceil(req.timeoutMs / 1000)))] : []),
    ...(req.placement
      ? ["--prefer", req.placement.prefer, "--require-os", req.placement.requireOs]
      : []),
    "--tag",
    req.tag,
    "--",
    ...req.argv,
  ];
}

export function buildTesthostEnv(
  source: Record<string, string | undefined>,
  opts: { path: string; home: string },
): Record<string, string> {
  const env: Record<string, string> = { PATH: opts.path, HOME: opts.home };
  for (const key of TESTHOST_FORWARDED_ENV) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  for (const key of TESTHOST_CONTROL_ENV) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function basename(token: string): string {
  const idx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return idx >= 0 ? token.slice(idx + 1) : token;
}

const SHELL_BASENAMES = new Set(["bash", "sh", "zsh", "dash"]);

const REMOTE_WRAPPER_BASENAMES = new Set(["env", "nice", "timeout", "nohup", "setsid"]);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SAFE_REMOTE_SCRIPT_RE = /^[A-Za-z0-9_@%+=:,./ -]+$/;

function isDashCFlag(token: string | undefined): boolean {
  return token !== undefined && token.length >= 2 && token.startsWith("-") && token.endsWith("c");
}

function isRemoteWrapperOrAssignment(token: string | undefined): boolean {
  if (token === undefined) return true;
  return ASSIGNMENT_RE.test(token) || REMOTE_WRAPPER_BASENAMES.has(basename(token));
}

export function remoteArgvFor(argv: readonly string[]): string[] | null {
  const first = argv[0];
  if (first === undefined) return null;
  const firstBase = basename(first);
  if (SHELL_BASENAMES.has(firstBase) && isDashCFlag(argv[1])) {
    const script = argv[2] ?? "";
    if (!SAFE_REMOTE_SCRIPT_RE.test(script)) return null;
    const tokens = script.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || isRemoteWrapperOrAssignment(tokens[0])) return null;
    return tokens;
  }
  if (SHELL_BASENAMES.has(firstBase) || isRemoteWrapperOrAssignment(first)) return null;
  return [...argv];
}

export interface RemoteHeavyRunRequest {
  argv: string[];
  cwd: string;
  worktreeRoot: string;
  jobClass: RemoteHeavyClass;
  timeoutMs?: number;
  tag: string;
  repo?: string;
  outputMaxBytes?: number;
  signal?: AbortSignal;
  /** Caps the launch at the attempt's remaining wall clock (#713 retry clamp). */
  maxDurationMs?: number;
  placement?: RemoteHeavyPlacement;
  /** Adds firstOutputAtMs (epoch ms of the first stdout/stderr chunk, null if none) to the result. */
  recordTimings?: true;
}

export type RemoteHeavyRunResult =
  | {
      ran: false;
      reason: string;
      durationMs: number;
      truncated?: boolean;
      firstOutputAtMs?: number | null;
    }
  | {
      ran: true;
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      durationMs: number;
      truncated?: boolean;
      firstOutputAtMs?: number | null;
    };

/** Runs remote heavy requests against the configured client; carries no routing policy. */
export interface RemoteHeavyClientRunner {
  run(req: RemoteHeavyRunRequest, leg?: RemoteHeavyLeg): Promise<RemoteHeavyRunResult>;
  prepare?(worktreeRoot: string, signal?: AbortSignal): () => void;
}

/** The merge reconciler's runner. */
export interface RemoteHeavyRunner extends RemoteHeavyClientRunner {
  /**
   * The configured backend this runner executes on. Required so DEC-6 fails closed: the
   * reconciler routes project builds remotely only under testhost or shadow.
   */
  readonly backend: RemoteHeavyBackend;
}

export function remoteHeavyRunnerForConfig(
  raw: RemoteHeavyConfigInput | undefined,
  runner: RemoteHeavyRunner,
): RemoteHeavyRunner | null {
  const resolved = resolveRemoteHeavyConfig(raw);
  return resolved?.reconciler === true ? runner : null;
}

function isSpawnFailure(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && /Executable not found/i.test(message);
}

function canAccess(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}

function pythonScriptArgument(command: readonly string[]): string | undefined {
  const executable = basename(command[0] ?? "");
  if (!/^python(?:\d(?:\.\d+)?)?(?:\.exe)?$/i.test(executable)) return undefined;
  return command.slice(1).find((token) => !token.startsWith("-"));
}

function configuredClientAvailable(command: readonly string[], cwd: string): boolean {
  const executable = command[0];
  if (executable === undefined) return false;
  if (isAbsolute(executable) && !canAccess(executable, constants.X_OK)) return false;
  const script = pythonScriptArgument(command);
  if (script === undefined) return true;
  const scriptPath = isAbsolute(script) ? script : resolve(cwd, script);
  return canAccess(scriptPath, constants.R_OK);
}

interface TesthostRunnerDeps {
  spawn?: typeof Bun.spawn;
  env?: Record<string, string | undefined>;
  home?: string;
  log?: Pick<Logger, "info" | "warn">;
  /** Lease records for the dispatch a request belongs to; only llamactl runs use them. */
  leaseRecordsFor?: (req: RemoteHeavyRunRequest) => SandboxLeaseRecords | undefined;
}

interface PreparedTesthostSpawn {
  argv: string[];
  env: Record<string, string>;
}

interface TesthostLifecycle {
  timedOutByDeadline: boolean;
  aborted: boolean;
}

interface TesthostCompletion {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  lifecycle: TesthostLifecycle;
  truncated: boolean;
  firstOutputAtMs: number | null;
}

type TesthostSpawnOutcome = { ok: true; proc: Subprocess } | { ok: false };

function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}

function prepareTesthostSpawn(
  cfg: ResolvedRemoteHeavyConfig,
  req: RemoteHeavyRunRequest,
  deps: TesthostRunnerDeps,
  leg: RemoteHeavyLeg,
  leaseRecord?: string,
): PreparedTesthostSpawn {
  const sourceEnv = deps.env ?? Bun.env;
  return {
    argv: buildTesthostArgv(
      cfg,
      {
        worktreeRoot: req.worktreeRoot,
        cwd: req.cwd,
        jobClass: req.jobClass,
        timeoutMs: req.timeoutMs,
        tag: req.tag,
        argv: req.argv,
        placement: req.placement,
        ...(leaseRecord === undefined ? {} : { leaseRecord }),
      },
      leg,
    ),
    env: buildTesthostEnv(sourceEnv, {
      path: sourceEnv.PATH ?? "/usr/bin:/bin",
      home: deps.home ?? homedir(),
    }),
  };
}

function spawnTesthostClient(
  spawnFn: typeof Bun.spawn,
  prepared: PreparedTesthostSpawn,
  cwd: string,
): TesthostSpawnOutcome {
  try {
    return {
      ok: true,
      proc: spawnFn(prepared.argv, {
        cwd,
        env: prepared.env,
        detached: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    };
  } catch (err) {
    if (isSpawnFailure(err)) return { ok: false };
    throw err;
  }
}

// Once the client's process group is gone, give its pipes this long to drain before the
// readers are cancelled: a grandchild that escaped the group (setsid) can hold them forever.
// While the group is alive the deadline/abort termination owns the wait.
const PIPE_DRAIN_GRACE_MS = 2000;
const PIPE_POLL_MS = 100;

async function drainPipes(
  proc: Subprocess,
  pipesDone: Promise<unknown>,
  cancelReaders: () => void,
): Promise<void> {
  const drained = pipesDone.then(
    () => true,
    () => true,
  );
  let groupGoneAt: number | undefined;
  for (;;) {
    const done = await Promise.race([drained, Bun.sleep(PIPE_POLL_MS).then(() => false)]);
    if (done) break;
    const groupAlive = processGroupAlive(proc.pid);
    if (groupAlive) {
      groupGoneAt = undefined;
      continue;
    }
    groupGoneAt ??= Date.now();
    if (Date.now() - groupGoneAt >= PIPE_DRAIN_GRACE_MS) {
      cancelReaders();
      break;
    }
  }
  await pipesDone.catch(() => undefined);
}

function installTermination(
  proc: Subprocess,
  req: RemoteHeavyRunRequest,
  timeoutMs: number,
): { lifecycle: TesthostLifecycle; cleanup: () => void } {
  const lifecycle: TesthostLifecycle = { timedOutByDeadline: false, aborted: false };
  let terminateInitiated = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const terminate = (delayMs: number): void => {
    if (!terminateInitiated) {
      terminateInitiated = true;
      signalSubprocessGroup(proc, "SIGTERM");
    } else if (delayMs !== 1000) return;
    if (escalation) clearTimeout(escalation);
    escalation = setTimeout(() => {
      signalSubprocessGroup(proc, "SIGKILL");
    }, delayMs);
    if (typeof escalation === "object") escalation.unref();
  };
  const deadline = setTimeout(() => {
    lifecycle.timedOutByDeadline = true;
    terminate(5000);
  }, timeoutMs);
  const onAbort = (): void => {
    lifecycle.aborted = true;
    terminate(1000);
  };
  if (req.signal) {
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    lifecycle,
    cleanup: (): void => {
      clearTimeout(deadline);
      if (req.signal) req.signal.removeEventListener("abort", onAbort);
    },
  };
}

async function captureTesthostRun(
  proc: Subprocess,
  req: RemoteHeavyRunRequest,
  cfg: ResolvedRemoteHeavyConfig,
  leg: RemoteHeavyLeg,
): Promise<TesthostCompletion> {
  const configuredTimeoutMs = req.timeoutMs ?? CLASS_CAP_MS[req.jobClass];
  let stdout = "";
  let stderr = "";
  let remaining =
    req.outputMaxBytes ??
    (leg === "shadow" ? DEFAULT_REMOTE_OUTPUT_MAX_BYTES : Number.POSITIVE_INFINITY);
  let truncated = false;
  let firstOutputAtMs: number | null = null;
  const trim = (chunk: string): string => {
    firstOutputAtMs ??= Date.now();
    const bytes = Buffer.from(chunk);
    if (bytes.length <= remaining) {
      remaining -= bytes.length;
      return chunk;
    }
    truncated = true;
    const prefix = utf8Prefix(bytes, remaining);
    remaining = 0;
    return prefix;
  };
  const stdoutRead = readStream(proc.stdout as ReadableStream<Uint8Array> | null, (chunk) => {
    stdout += trim(chunk);
  });
  const stderrRead = readStream(proc.stderr as ReadableStream<Uint8Array> | null, (chunk) => {
    stderr += trim(chunk);
  });
  const cancelReaders = (): void => {
    stdoutRead.cancel();
    stderrRead.cancel();
  };
  const termination = installTermination(proc, req, configuredTimeoutMs + cfg.deadlineSlackMs);
  const pipesDone = Promise.all([stdoutRead.done, stderrRead.done]);
  // Observed in drainPipes; this only prevents an unhandled rejection before proc.exited.
  pipesDone.catch(() => undefined);
  try {
    await proc.exited;
    if (termination.lifecycle.aborted) {
      const deadline = Date.now() + 2500;
      while (processGroupAlive(proc.pid) && Date.now() < deadline) await Bun.sleep(50);
    }
    await drainPipes(proc, pipesDone, cancelReaders);
  } finally {
    termination.cleanup();
  }
  return {
    stdout,
    stderr,
    exitCode: proc.exitCode,
    signalCode: proc.signalCode ?? null,
    lifecycle: termination.lifecycle,
    truncated,
    firstOutputAtMs,
  };
}

function resultFromCompletion(
  completion: TesthostCompletion,
  jobClass: RemoteHeavyClass,
  durationMs: number,
): RemoteHeavyRunResult {
  const { stdout, stderr, lifecycle } = completion;
  if (completion.truncated && (completion.exitCode === null || completion.signalCode !== null)) {
    return { ran: false, reason: "client_signaled", durationMs, truncated: true };
  }
  if (lifecycle.timedOutByDeadline) {
    return {
      ran: true,
      exitCode: 124,
      stdout,
      stderr,
      timedOut: true,
      durationMs,
      ...(completion.truncated ? { truncated: true } : {}),
    };
  }
  if (lifecycle.aborted) {
    return {
      ran: true,
      exitCode: 130,
      stdout,
      stderr,
      timedOut: false,
      durationMs,
      ...(completion.truncated ? { truncated: true } : {}),
    };
  }
  if (completion.exitCode === null || completion.signalCode !== null) {
    return { ran: false, reason: "client_signaled", durationMs };
  }
  const verdict = interpretTesthostExit(completion.exitCode, stderr, jobClass);
  const evidence = completion.truncated ? { truncated: true } : {};
  return verdict.ran
    ? {
        ran: true,
        exitCode: completion.exitCode,
        stdout,
        stderr,
        timedOut: verdict.timedOut,
        durationMs,
        ...evidence,
      }
    : { ran: false, reason: verdict.reason, durationMs, ...evidence };
}

function shouldWarnForResult(result: RemoteHeavyRunResult): boolean {
  if (result.ran) return false;
  return (
    result.reason !== "disabled" &&
    result.reason !== "lock_not_acquired" &&
    !result.reason.startsWith("defer:")
  );
}

function logTesthostResult(
  log: Pick<Logger, "info" | "warn">,
  cfg: ResolvedRemoteHeavyConfig | null,
  req: RemoteHeavyRunRequest,
  result: RemoteHeavyRunResult,
  stderr = "",
  leg: RemoteHeavyLeg = "primary",
): void {
  // A null config means remote heavy is disabled: name that explicitly rather than
  // attributing the call to a backend that never ran.
  const message =
    cfg === null
      ? "remote heavy execution (mode=none, executor=none)"
      : `remote heavy execution (mode=${cfg.backend}, executor=${leg === "shadow" ? "cell" : remoteHeavyExecutorFor(cfg.backend)})`;
  const summary = {
    tag: req.tag,
    backend: cfg?.backend ?? null,
    argv0: cfg === null ? null : (commandForLeg(cfg, leg)[0] ?? null),
    output_truncated: result.truncated === true,
    ran: result.ran,
    ...(result.ran
      ? { exit_code: result.exitCode, timed_out: result.timedOut }
      : { reason: result.reason }),
    duration_ms: result.durationMs,
  };
  if (shouldWarnForResult(result)) {
    log.warn({ ...summary, stderr_tail: stderr.slice(-500) }, message);
  } else {
    log.info(summary, message);
  }
}

interface RemoteLegExecution<T> {
  value: T;
  audit: RemoteHeavyRunResult;
  stderr?: string;
}

function immediateResult(
  reason: string,
  durationMs: number,
): RemoteLegExecution<RemoteHeavyRunResult> {
  const result: RemoteHeavyRunResult = { ran: false, reason, durationMs };
  return { value: result, audit: result };
}

async function executeTesthostRun(
  req: RemoteHeavyRunRequest,
  cfg: ResolvedRemoteHeavyConfig | null,
  deps: TesthostRunnerDeps,
  leg: RemoteHeavyLeg,
): Promise<RemoteLegExecution<RemoteHeavyRunResult>> {
  const start = performance.now();
  if (cfg === null) return immediateResult("disabled", 0);
  if (!configuredClientAvailable(commandForLeg(cfg, leg), req.cwd)) {
    return immediateResult("spawn_failed", elapsedMs(start));
  }

  const { env } = prepareTesthostSpawn(cfg, req, deps, leg);
  const { worktreeRoot, cwd } = req;
  const lease = await deps.leaseRecordsFor?.(req)?.open({ cfg, leg, env, cwd, worktreeRoot });
  const prepared = prepareTesthostSpawn(cfg, req, deps, leg, lease?.path);
  const spawned = spawnTesthostClient(deps.spawn ?? Bun.spawn, prepared, req.cwd);
  if (!spawned.ok) return immediateResult("spawn_failed", elapsedMs(start));

  const completion = await captureTesthostRun(spawned.proc, req, cfg, leg);
  await lease?.collect();
  const completed = resultFromCompletion(completion, req.jobClass, elapsedMs(start));
  const result = req.recordTimings
    ? { ...completed, firstOutputAtMs: completion.firstOutputAtMs }
    : completed;
  return { value: result, audit: result, stderr: completion.stderr };
}

export function createRemoteHeavyLegRunner<C extends ResolvedRemoteHeavyConfig | null, T>(
  getConfig: () => C,
  execute: (
    config: C,
    req: RemoteHeavyRunRequest,
    leg: RemoteHeavyLeg,
  ) => Promise<RemoteLegExecution<T>>,
  log?: Pick<Logger, "info" | "warn">,
): (req: RemoteHeavyRunRequest, leg?: RemoteHeavyLeg) => Promise<T> {
  return async (req, leg = "primary") => {
    const cfg = getConfig();
    const { value, audit, stderr } = await execute(cfg, req, leg);
    if (log) logTesthostResult(log, cfg, req, audit, stderr, leg);
    return value;
  };
}

export function createTesthostRunner(
  getConfig: () => ResolvedRemoteHeavyConfig | null,
  deps: TesthostRunnerDeps = {},
): RemoteHeavyClientRunner {
  return {
    run: createRemoteHeavyLegRunner(
      getConfig,
      (cfg, req, leg) => executeTesthostRun(req, cfg, deps, leg),
      deps.log,
    ),
  };
}
