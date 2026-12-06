import type { HeavyJobGate } from "@penumbra/core";

import { isResourceKill, wrapResourceScopeArgv } from "@penumbra/core";
import { accessSync, constants, existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";

import {
  analyzeHeavyCommand,
  classifyHeavyCommand,
  type HeavyCommandAnalysis,
  type HeavyCommandClass,
} from "./heavy-command-classifier.js";
import {
  buildTesthostArgv,
  buildTesthostEnv,
  interpretTesthostExit,
  remoteArgvFor,
  type RemoteHeavyClass,
  type ResolvedRemoteHeavyConfig,
  TESTHOST_FORWARDED_ENV,
} from "./testhost-executor.js";

export { analyzeHeavyCommand, classifyHeavyCommand };
export type { HeavyCommandAnalysis, HeavyCommandClass };

export interface SpawnSandboxedOpts {
  argv: string[];
  cwd: string;
  envOverride?: Record<string, string>;
  timeoutMs: number;
  outputMaxBytes: number;
  signal?: AbortSignal;
  /** Override the sandbox PATH; default '/usr/bin:/bin' */
  path?: string;
  /**
   * Seatbelt (sandbox-exec -p) profile text. When set, the child is spawned
   * via /usr/bin/sandbox-exec — the OS write-deny backstop for permission
   * profile dispatches. Fails closed via SandboxUnavailableError when
   * sandbox-exec is unavailable; an unsandboxed profile spawn is never run.
   */
  sandboxProfile?: string;
  /**
   * When the command classifies as heavy (see classifyHeavyCommand), the spawn
   * first waits on the host-wide heavy-job lock and the memory floor, so
   * agent-run lint/typecheck/test/build commands queue behind reconciler stages
   * instead of driving the host into a global OOM (penumbra#250).
   */
  heavyJobGate?: HeavyJobGate;
  /** Worktree jail root used as testhost-run's --worktree when remote heavy execution is configured. */
  worktreeRoot?: string;
  /** Hot-reloading remote executor config getter; null keeps the local heavy-job path. */
  remoteHeavy?: () => ResolvedRemoteHeavyConfig | null;
  /** jobs.jsonl tag for a remote terminal check. */
  remoteTag?: string;
}

export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

export class SandboxUnavailableError extends Error {
  readonly code = "sandbox_unavailable" as const;

  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/**
 * Assert sandbox-exec can be spawned. Fails closed: a profile dispatch on a
 * platform without sandbox-exec must refuse rather than silently run
 * unsandboxed. `platform`/`exists` are injectable for tests.
 */
export function assertSandboxExecAvailable(deps?: {
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
}): void {
  const platform = deps?.platform ?? process.platform;
  const exists = deps?.exists ?? existsSync;
  if (platform !== "darwin" || !exists(SANDBOX_EXEC_PATH)) {
    throw new SandboxUnavailableError(
      `sandbox-exec unavailable (platform=${platform}); refusing permission-profile spawn unsandboxed`,
    );
  }
}

/**
 * Wrap an argv in `sandbox-exec -p <profile>`. Fails closed via
 * assertSandboxExecAvailable. `platform`/`exists` are injectable for tests.
 */
export function wrapSandboxExecArgv(
  argv: string[],
  profile: string,
  deps?: { platform?: NodeJS.Platform; exists?: (path: string) => boolean },
): string[] {
  assertSandboxExecAvailable(deps);
  return [SANDBOX_EXEC_PATH, "-p", profile, ...argv];
}

export interface SpawnSandboxedResult {
  exitCode: number;
  signal: NodeJS.Signals | null;
  output: string;
  truncated: boolean;
  durationMs: number;
  argv: string[];
  envKeys: string[];
  /** "resource": SIGKILLed by something other than Penumbra — a scope MemoryMax or host OOM kill. */
  killReason?: "timeout" | "output_overflow" | "cancelled" | "resource";
  executor?: "testhost" | "local";
  executorFallbackReason?: string;
}

type Subprocess = ReturnType<typeof Bun.spawn>;

const BASE_ENV_KEYS = ["PATH", "HOME", "CI", "TERM"] as const;
const PASS_THROUGH_ENV_KEYS = ["LANG", "LC_ALL"] as const;

function isExecutableMissingError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const message = (err as { message?: unknown }).message;
  if (typeof message !== "string") return false;
  return /Executable not found/i.test(message);
}

function buildSandboxEnv(opts: SpawnSandboxedOpts): Record<string, string> {
  const env: Record<string, string> = {
    PATH: opts.path ?? "/usr/bin:/bin",
    HOME: opts.cwd,
    CI: "true",
    TERM: "dumb",
  };
  for (const key of PASS_THROUGH_ENV_KEYS) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  for (const [k, v] of Object.entries(opts.envOverride ?? {})) env[k] = v;
  return env;
}

/**
 * Returns the env var names the sandbox will expose to a child, matching
 * buildSandboxEnv's shape without the values. Kept in lockstep with
 * buildSandboxEnv via shared BASE_ENV_KEYS / PASS_THROUGH_ENV_KEYS constants so
 * security-audit events cannot silently drift from the real spawn env.
 */
export function computeSandboxEnvKeys(envOverride?: Record<string, string>): string[] {
  const keys = new Set<string>(BASE_ENV_KEYS);
  for (const key of PASS_THROUGH_ENV_KEYS) {
    if (process.env[key] !== undefined) keys.add(key);
  }
  for (const key of Object.keys(envOverride ?? {})) keys.add(key);
  return [...keys];
}

function signalSpawnedProcess(proc: Subprocess, signal: NodeJS.Signals): void {
  const pid = proc.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* process group may already be gone */
    }
  }
  try {
    proc.kill(signal);
  } catch {
    /* signal delivery may race with natural exit */
  }
}

const KILL_ESCALATION_MS = 2000;

interface StreamRead {
  done: Promise<void>;
  cancel: () => void;
}

function readStream(s: ReadableStream<Uint8Array> | null, ingest: (c: string) => void): StreamRead {
  if (!s) return { done: Promise.resolve(), cancel: (): void => undefined };
  const reader = s.getReader();
  const dec = new TextDecoder();
  const done = (async (): Promise<void> => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        ingest(dec.decode(chunk.value, { stream: true }));
      }
      const tail = dec.decode();
      if (tail) ingest(tail);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* releaseLock may throw if stream already finalized */
      }
    }
  })();
  return {
    done,
    cancel: (): void => {
      void reader.cancel().catch(() => undefined);
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    /* the process group may already be gone */
  }
}

async function terminateProcessGroup(pid: number): Promise<void> {
  killProcessGroup(pid, "SIGTERM");
  const escalation = setTimeout(() => {
    killProcessGroup(pid, "SIGKILL");
  }, 5000);
  const deadline = Date.now() + 5400;
  while (processGroupAlive(pid) && Date.now() < deadline) {
    await delay(100);
  }
  clearTimeout(escalation);
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function basename(token: string): string {
  const idx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return idx >= 0 ? token.slice(idx + 1) : token;
}

function executableOnPath(binary: string, searchPath: string): boolean {
  return searchPath
    .split(delimiter)
    .filter(Boolean)
    .some((dir) => isExecutableFile(join(dir, binary)));
}

function bunAvailableForRemote(argv: readonly string[], searchPath: string): boolean {
  const first = argv[0];
  if (
    first !== undefined &&
    isAbsolute(first) &&
    (basename(first) === "bun" || basename(first) === "bunx")
  ) {
    return isExecutableFile(first);
  }
  return executableOnPath("bun", searchPath);
}

async function cwdInsideWorktreeRoot(worktreeRoot: string, cwd: string): Promise<boolean> {
  try {
    const [rootReal, cwdReal] = await Promise.all([realpath(worktreeRoot), realpath(cwd)]);
    const rel = relative(rootReal, cwdReal);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  } catch {
    return false;
  }
}

function envOverrideIsForwarded(envOverride: Record<string, string> | undefined): boolean {
  const forwarded: readonly string[] = TESTHOST_FORWARDED_ENV;
  return Object.keys(envOverride ?? {}).every((key) => forwarded.includes(key));
}

interface RunSpawnedControl {
  timeoutMs?: number;
  holdUntilGroupExits?: boolean;
}

interface SandboxSpawnContext {
  innerArgv: string[];
  argv: string[];
  env: Record<string, string>;
  envKeys: string[];
  analysis: HeavyCommandAnalysis | null;
}

interface RemoteAttempt {
  cfg: ResolvedRemoteHeavyConfig;
  jobClass: RemoteHeavyClass;
  remoteArgv: string[];
  sandboxPath: string;
}

type SpawnKillReason = NonNullable<SpawnSandboxedResult["killReason"]>;

interface SpawnTerminationState {
  killReason?: SpawnKillReason;
}

interface SpawnTerminationHooks {
  /** Stop waiting on the output pipes (called after the group SIGKILL). */
  forceKill?: () => void;
  /** True while stdout/stderr are still being read. */
  pipesOpen?: () => boolean;
}

interface SpawnTerminationControls {
  outputOverflow: () => void;
  cleanup: () => void;
}

interface OutputCapture {
  ingest: (chunk: string) => void;
  snapshot: () => { output: string; truncated: boolean };
}

type SpawnedProcessOutcome = { ok: true; proc: Subprocess } | { ok: false };

async function runLocalHeavySpawn(
  opts: SpawnSandboxedOpts,
  argv: string[],
  env: Record<string, string>,
  envKeys: string[],
  analysis: HeavyCommandAnalysis | null,
): Promise<SpawnSandboxedResult> {
  const jobClass = analysis?.jobClass ?? null;
  if (!opts.heavyJobGate || jobClass === null) {
    return await runSpawned(opts, argv, env, envKeys, {
      holdUntilGroupExits: analysis?.background === true,
    });
  }

  const entry = await opts.heavyJobGate.enter(`terminal-${jobClass}`, opts.signal);
  if (!entry.ok) {
    return {
      exitCode: 1,
      signal: null,
      output: `penumbra: ${jobClass} command not started: ${entry.reason}\n`,
      truncated: false,
      durationMs: 0,
      argv,
      envKeys,
      killReason: opts.signal?.aborted ? "cancelled" : "resource",
    };
  }
  try {
    return await runSpawned(opts, argv, env, envKeys, {
      holdUntilGroupExits: analysis?.background === true,
    });
  } finally {
    await entry.release();
  }
}

function prepareSandboxSpawn(opts: SpawnSandboxedOpts): SandboxSpawnContext {
  const innerArgv = opts.argv;
  const env = buildSandboxEnv(opts);
  // sandbox-exec (macOS) runs inside the memory scope (Linux); the two never
  // coexist on one host today, but the order keeps the cap outermost.
  const argv = wrapResourceScopeArgv(
    opts.sandboxProfile !== undefined
      ? wrapSandboxExecArgv(innerArgv, opts.sandboxProfile)
      : innerArgv,
    { label: "terminal", childEnv: env },
  );
  return {
    innerArgv,
    argv,
    env,
    envKeys: Object.keys(env),
    analysis: analyzeHeavyCommand(innerArgv),
  };
}

function newSessionRefusal(context: SandboxSpawnContext): SpawnSandboxedResult | null {
  if (context.analysis?.newSession !== true) return null;
  return {
    exitCode: 1,
    signal: null,
    output: `penumbra: ${context.analysis.jobClass} command refused: setsid detaches it from the heavy-job gate; run it in the foreground\n`,
    truncated: false,
    durationMs: 0,
    argv: context.argv,
    envKeys: context.envKeys,
  };
}

async function remoteAttemptFor(
  opts: SpawnSandboxedOpts,
  analysis: HeavyCommandAnalysis | null,
): Promise<RemoteAttempt | null> {
  const cfg = opts.remoteHeavy?.() ?? null;
  if (cfg === null || !cfg.terminals || analysis === null) return null;
  if (analysis.jobClass === "build" || analysis.background || opts.worktreeRoot === undefined) {
    return null;
  }
  if (!envOverrideIsForwarded(opts.envOverride)) return null;
  const remoteArgv = remoteArgvFor(opts.argv);
  if (remoteArgv === null) return null;
  const sandboxPath = opts.path ?? "/usr/bin:/bin";
  if (!(await cwdInsideWorktreeRoot(opts.worktreeRoot, opts.cwd))) return null;
  if (!bunAvailableForRemote(opts.argv, sandboxPath)) return null;
  return { cfg, jobClass: analysis.jobClass, remoteArgv, sandboxPath };
}

function remoteTesthostEnv(opts: SpawnSandboxedOpts, sandboxPath: string): Record<string, string> {
  return buildTesthostEnv(
    { ...process.env, ...(opts.envOverride ?? {}) },
    { path: sandboxPath, home: homedir() },
  );
}

function terminalRemoteVerdict(
  result: SpawnSandboxedResult,
  jobClass: RemoteHeavyClass,
): ReturnType<typeof interpretTesthostExit> {
  if (result.killReason === "timeout") return { ran: true, timedOut: true };
  if (result.killReason === "cancelled" || result.killReason === "output_overflow") {
    return { ran: true, timedOut: false };
  }
  if (result.exitCode < 0 || result.signal !== null) {
    return { ran: false, reason: "client_signaled" };
  }
  return interpretTesthostExit(result.exitCode, result.output, jobClass);
}

async function runRemoteHeavySpawn(
  opts: SpawnSandboxedOpts,
  context: SandboxSpawnContext,
  attempt: RemoteAttempt,
): Promise<SpawnSandboxedResult> {
  const testhostArgv = buildTesthostArgv(attempt.cfg, {
    worktreeRoot: opts.worktreeRoot ?? opts.cwd,
    cwd: opts.cwd,
    jobClass: attempt.jobClass,
    timeoutMs: opts.timeoutMs,
    tag: opts.remoteTag ?? "penumbra:terminal",
    argv: attempt.remoteArgv,
  });
  const testhostEnv = remoteTesthostEnv(opts, attempt.sandboxPath);
  const remoteResult = await runSpawned(opts, testhostArgv, testhostEnv, Object.keys(testhostEnv), {
    timeoutMs: opts.timeoutMs + attempt.cfg.deadlineSlackMs,
  });
  const verdict = terminalRemoteVerdict(remoteResult, attempt.jobClass);
  if (!verdict.ran) {
    if (opts.signal?.aborted) return { ...remoteResult, output: "", truncated: false };
    const localResult = await runLocalHeavySpawn(
      opts,
      context.argv,
      context.env,
      context.envKeys,
      context.analysis,
    );
    return { ...localResult, executor: "local", executorFallbackReason: verdict.reason };
  }
  return {
    ...remoteResult,
    exitCode: verdict.timedOut
      ? 124
      : remoteResult.killReason === "cancelled"
        ? 130
        : remoteResult.exitCode,
    executor: "testhost",
    killReason: verdict.timedOut ? "timeout" : remoteResult.killReason,
  };
}

export async function spawnSandboxed(opts: SpawnSandboxedOpts): Promise<SpawnSandboxedResult> {
  const context = prepareSandboxSpawn(opts);
  const refusal = newSessionRefusal(context);
  if (refusal !== null) return refusal;

  const remoteAttempt = await remoteAttemptFor(opts, context.analysis);
  if (remoteAttempt !== null) return await runRemoteHeavySpawn(opts, context, remoteAttempt);

  return await runLocalHeavySpawn(
    opts,
    context.argv,
    context.env,
    context.envKeys,
    context.analysis,
  );
}

function spawnProcess(
  opts: SpawnSandboxedOpts,
  argv: string[],
  env: Record<string, string>,
): SpawnedProcessOutcome {
  try {
    return {
      ok: true,
      proc: Bun.spawn(argv, {
        cwd: opts.cwd,
        env,
        detached: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    };
  } catch (err) {
    if (isExecutableMissingError(err)) return { ok: false };
    throw err;
  }
}

function missingExecutableResult(
  argv: string[],
  envKeys: string[],
  start: number,
): SpawnSandboxedResult {
  return {
    exitCode: 127,
    signal: null,
    output: "",
    truncated: false,
    durationMs: Math.round(performance.now() - start),
    argv,
    envKeys,
  };
}

function createOutputCapture(maxBytes: number, onOverflow: () => void): OutputCapture {
  let buf = "";
  let truncated = false;
  return {
    ingest(chunk: string): void {
      if (truncated) return;
      const currentBytes = Buffer.byteLength(buf, "utf8");
      const chunkBytes = Buffer.byteLength(chunk, "utf8");
      if (currentBytes + chunkBytes <= maxBytes) {
        buf += chunk;
        return;
      }
      const remaining = maxBytes - currentBytes;
      buf += chunk.slice(0, Math.max(0, remaining));
      truncated = true;
      onOverflow();
    },
    snapshot(): { output: string; truncated: boolean } {
      return { output: buf, truncated };
    },
  };
}

/**
 * Whether the spawn is still being waited on: the leader is running, or a descendant
 * keeps the output pipes open after the leader exited. A process group that survives
 * with closed pipes is left to holdUntilProcessGroupExits.
 */
function spawnStillWaited(leaderExited: boolean, hooks: SpawnTerminationHooks): boolean {
  return !leaderExited || hooks.pipesOpen?.() === true;
}

function installSpawnTermination(
  proc: Subprocess,
  opts: SpawnSandboxedOpts,
  effectiveTimeoutMs: number,
  state: SpawnTerminationState,
  hooks: SpawnTerminationHooks = {},
): SpawnTerminationControls {
  let leaderExited = proc.exitCode !== null;
  void proc.exited.then(
    () => {
      leaderExited = true;
    },
    () => {
      leaderExited = true;
    },
  );
  let killEscalationHandle: ReturnType<typeof setTimeout> | undefined;
  const clearEscalation = (): void => {
    if (killEscalationHandle !== undefined) clearTimeout(killEscalationHandle);
    killEscalationHandle = undefined;
  };
  // SIGKILL the whole process group and stop waiting on its pipes: a descendant that
  // outlived the leader may hold stdout/stderr open indefinitely.
  const forceKill = (): void => {
    clearEscalation();
    signalSpawnedProcess(proc, "SIGKILL");
    hooks.forceKill?.();
  };
  const hasLeaderExited = (): boolean => leaderExited || proc.exitCode !== null;
  const escalate = (): void => {
    if (hasLeaderExited()) {
      forceKill();
      return;
    }
    signalSpawnedProcess(proc, "SIGTERM");
    killEscalationHandle ??= setTimeout(forceKill, KILL_ESCALATION_MS);
  };
  const timeoutHandle = setTimeout(() => {
    if (!spawnStillWaited(hasLeaderExited(), hooks)) return;
    state.killReason ??= "timeout";
    escalate();
  }, effectiveTimeoutMs);
  const onAbort = (): void => {
    if (!spawnStillWaited(hasLeaderExited(), hooks)) return;
    state.killReason ??= "cancelled";
    escalate();
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    outputOverflow(): void {
      state.killReason = "output_overflow";
      escalate();
    },
    cleanup(): void {
      clearTimeout(timeoutHandle);
      clearEscalation();
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    },
  };
}

async function holdUntilProcessGroupExits(
  proc: Subprocess,
  start: number,
  effectiveTimeoutMs: number,
  signal: AbortSignal | undefined,
  state: SpawnTerminationState,
): Promise<void> {
  if (!proc.pid || process.platform === "win32") return;
  const holdDeadlineMs = start + effectiveTimeoutMs;
  while (processGroupAlive(proc.pid)) {
    if (signal?.aborted === true) {
      state.killReason ??= "cancelled";
      await terminateProcessGroup(proc.pid);
      break;
    }
    const remainingMs = holdDeadlineMs - performance.now();
    if (remainingMs <= 0) {
      state.killReason ??= "timeout";
      await terminateProcessGroup(proc.pid);
      break;
    }
    await delay(Math.min(500, Math.max(1, remainingMs)));
  }
}

async function runSpawned(
  opts: SpawnSandboxedOpts,
  argv: string[],
  env: Record<string, string>,
  envKeys: string[],
  control: RunSpawnedControl = {},
): Promise<SpawnSandboxedResult> {
  const start = performance.now();
  const spawned = spawnProcess(opts, argv, env);
  if (!spawned.ok) return missingExecutableResult(argv, envKeys, start);
  const proc = spawned.proc;
  const state: SpawnTerminationState = {};
  const effectiveTimeoutMs = control.timeoutMs ?? opts.timeoutMs;
  const terminationHooks: SpawnTerminationHooks = {};
  const termination = installSpawnTermination(
    proc,
    opts,
    effectiveTimeoutMs,
    state,
    terminationHooks,
  );
  const capture = createOutputCapture(opts.outputMaxBytes, termination.outputOverflow);
  const stdoutRead = readStream(proc.stdout as ReadableStream<Uint8Array> | null, capture.ingest);
  const stderrRead = readStream(proc.stderr as ReadableStream<Uint8Array> | null, capture.ingest);
  const pipesDone = Promise.all([stdoutRead.done, stderrRead.done]);
  let pipesOpen = true;
  void pipesDone.then(
    () => {
      pipesOpen = false;
    },
    () => {
      pipesOpen = false;
    },
  );
  terminationHooks.forceKill = (): void => {
    stdoutRead.cancel();
    stderrRead.cancel();
  };
  terminationHooks.pipesOpen = (): boolean => pipesOpen;

  try {
    await pipesDone;
    await proc.exited;
    if (control.holdUntilGroupExits === true) {
      await holdUntilProcessGroupExits(proc, start, effectiveTimeoutMs, opts.signal, state);
    }
  } finally {
    termination.cleanup();
  }

  const durationMs = Math.round(performance.now() - start);
  const exitCode = proc.exitCode ?? -1;
  const sig = proc.signalCode ?? null;
  const output = capture.snapshot();

  return {
    exitCode,
    signal: sig,
    output: output.output,
    truncated: output.truncated,
    durationMs,
    argv,
    envKeys,
    killReason: state.killReason ?? resourceKillReason(proc.exitCode, sig),
  };
}

function resourceKillReason(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): "resource" | undefined {
  return isResourceKill({ exitCode, signal }) ? "resource" : undefined;
}
