import type { Logger } from "@penumbra/core";

import { SHADOW_CHECK_CLASSES } from "@penumbra/core/normalize/shadow-check-output";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";

import {
  processGroupAlive,
  readStream,
  signalSubprocessGroup,
  type Subprocess,
} from "./subprocess-io.js";

export const REMOTE_HEAVY_CLASSES = SHADOW_CHECK_CLASSES;
export type RemoteHeavyClass = (typeof REMOTE_HEAVY_CLASSES)[number];
/** The configured remote-heavy mode (`remote.backend` in config): which client command runs the check. */
export type RemoteHeavyBackend = "testhost" | "llamactl" | "shadow";
/** Where a remote heavy check actually ran: the testhost-run client or the cell sandbox client. */
export type RemoteHeavyExecutor = "testhost" | "cell";
export const TESTHOST_NOT_RUN_EXIT = 75;
export const TESTHOST_USAGE_EXIT = 64;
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
  terminals: boolean;
  reconciler: boolean;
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
    terminals?: boolean;
    reconciler?: boolean;
    deadline_slack_s?: number;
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
    ...(backend === "shadow"
      ? {
          shadowRate: remote.shadow_rate ?? 1,
          shadowMaxConcurrent: remote.shadow_max_concurrent ?? 2,
        }
      : {}),
    terminals: remote.terminals ?? true,
    reconciler: remote.reconciler ?? true,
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

export function buildTesthostArgv(
  cfg: ResolvedRemoteHeavyConfig,
  req: {
    worktreeRoot: string;
    cwd: string;
    jobClass: RemoteHeavyClass;
    timeoutMs?: number;
    tag: string;
    argv: string[];
  },
): string[] {
  const cwd = relative(req.worktreeRoot, req.cwd) || ".";
  return [
    ...cfg.command,
    "run",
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

export type TesthostVerdict = { ran: false; reason: string } | { ran: true; timedOut: boolean };

const ANY_DOCUMENTED_CHECK_EXIT_CODES: ReadonlySet<number> = new Set([0, 1, 2]);
const DOCUMENTED_CHECK_EXIT_CODES: Record<RemoteHeavyClass, ReadonlySet<number>> = {
  test: new Set([0, 1]),
  typecheck: new Set([0, 1, 2]),
  lint: new Set([0, 1, 2]),
};
const PYTHON_OPEN_FAILURE_RE =
  /python(?:\d(?:\.\d+)?)?(?:\.exe)?: can't open file .*\[Errno (?:1|2|13)\]/i;
// Interpreter-level startup failures printed before any client code runs, e.g. a
// macOS TCC denial while Python initializes its import system or reads its cwd.
const PYTHON_FATAL_STARTUP_RE =
  /^(?:Fatal Python error: |(?:PermissionError|OSError): \[Errno (?:1|13)\] )/;
const PYTHON_TRACEBACK_PREFIX = "Traceback (most recent call last):";
const PYTHON_FRAME_RE = /^ {2}File "([^"\r\n]+)", line \d+, in /;
const TESTHOST_SCRIPT_PATH_RE = /(?:^|[/\\])testhost-run(?:\.py)?$/;
const PYTHON_STARTUP_WINDOW_CHARS = 2048;

// Python 3.13+ colors tracebacks when FORCE_COLOR is set (it is forwarded), even under -I.
const ANSI_SGR_RE = new RegExp(`${String.fromCodePoint(0x1b)}\\[[0-9;]*m`, "g");
const PYTHON_EXCEPTION_LINE_RE = /^[A-Za-z_][\w.]*(?::(?: .*)?)?$/;

function stripAnsi(text: string): string {
  return text.replaceAll(ANSI_SGR_RE, "");
}

function isTracebackTailLine(line: string): boolean {
  return (
    line.trim().length === 0 ||
    /^\s/.test(line) ||
    line.startsWith("testhost-run:") ||
    PYTHON_EXCEPTION_LINE_RE.test(line)
  );
}

function startupLines(text: string): string[] {
  return text
    .slice(0, PYTHON_STARTUP_WINDOW_CHARS)
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.trim().length > 0 &&
        !line.startsWith("testhost-run:") &&
        !/^python\d*: warning: confstr\(\) failed with code \d+: couldn't get path of DARWIN_USER_TEMP_DIR; using \/tmp instead$/.test(
          line,
        ),
    );
}

function pythonOpenFailureAtStartup(text: string): boolean {
  const first = startupLines(text)[0];
  if (first === undefined) return false;
  return PYTHON_OPEN_FAILURE_RE.test(first) || PYTHON_FATAL_STARTUP_RE.test(first);
}

function tracebackFrames(block: readonly string[]): string[] {
  const frames: string[] = [];
  for (const line of block) {
    const frame = PYTHON_FRAME_RE.exec(line);
    if (frame?.[1] !== undefined) frames.push(frame[1]);
  }
  return frames;
}

function pythonInterpreterStartupTraceback(block: readonly string[]): boolean {
  if (!block.some((line) => /^(?:PermissionError|OSError): /.test(line))) return false;
  const frames = tracebackFrames(block);
  return frames.length > 0 && frames.every((frame) => frame.startsWith("<frozen "));
}

/**
 * Only the client's own failure is classified: an interpreter startup traceback that opens
 * the output (frozen bootstrap frames only, e.g. a macOS TCC PermissionError), or a final
 * traceback whose outermost frame is the testhost-run script itself. A traceback printed
 * by the remote check is check output and leaves the documented exit-code semantics intact.
 */
function pythonClientTracebackFailure(text: string): "spawn_failed" | "client_crashed" | null {
  const startup = startupLines(text);
  if (
    startup[0]?.startsWith(PYTHON_TRACEBACK_PREFIX) === true &&
    pythonInterpreterStartupTraceback(startup)
  ) {
    return "spawn_failed";
  }
  const lines = text.split(/\r?\n/);
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]?.startsWith(PYTHON_TRACEBACK_PREFIX) === true) {
      last = i;
      break;
    }
  }
  if (last < 0) return null;
  const block = lines.slice(last);
  // The client's own crash ends the output. A traceback followed by unindented,
  // non-exception lines (e.g. a remote `bun test` summary after a nested testhost-run
  // child crashed) is check output.
  if (!block.slice(1).every(isTracebackTailLine)) return null;
  const outermost = tracebackFrames(block)[0];
  return outermost !== undefined && TESTHOST_SCRIPT_PATH_RE.test(outermost)
    ? "client_crashed"
    : null;
}

function unexpectedExit(exitCode: number): TesthostVerdict {
  return { ran: false, reason: `unexpected_exit:${String(exitCode)}` };
}

function interpretNotRunExit(stderrOrCombined: string, markerStderr: string): TesthostVerdict {
  const defer = /^testhost-run: DEFER (.*)$/m.exec(stderrOrCombined);
  if (defer?.[1] !== undefined) return { ran: false, reason: `defer:${defer[1].trim()}` };
  if (/^testhost-run: heavy-job lock .* not acquired/m.test(stderrOrCombined)) {
    return { ran: false, reason: "lock_not_acquired" };
  }
  const sandboxDefer = /^llamactl sandbox: DEFER (\S(?:.*\S)?)\r?$/m.exec(markerStderr);
  if (sandboxDefer?.[1] !== undefined) return { ran: false, reason: `defer:${sandboxDefer[1]}` };
  return { ran: false, reason: "not_run" };
}

function interpretClientFailure(
  exitCode: number,
  stderrOrCombined: string,
): TesthostVerdict | null {
  if (pythonOpenFailureAtStartup(stderrOrCombined)) {
    return { ran: false, reason: "spawn_failed" };
  }
  const tracebackFailure = pythonClientTracebackFailure(stderrOrCombined);
  if (tracebackFailure !== null) return { ran: false, reason: tracebackFailure };
  if (exitCode === 127 && stderrOrCombined.length === 0) {
    return { ran: false, reason: "spawn_failed" };
  }
  return null;
}

function interpretTimeoutExit(
  exitCode: number,
  stderrOrCombined: string,
  markerStderr: string,
): TesthostVerdict | null {
  if (exitCode !== 124) return null;
  return /^testhost-exec: \S+ timed out after/m.test(stderrOrCombined) ||
    /^sandbox-exec: \S+ timed out after \d+(?:\.\d+)?s\r?$/m.test(markerStderr)
    ? { ran: true, timedOut: true }
    : unexpectedExit(exitCode);
}

export function interpretTesthostExit(
  exitCode: number,
  rawStderrOrCombined: string,
  jobClass?: RemoteHeavyClass,
  rawMarkerStderr = rawStderrOrCombined,
): TesthostVerdict {
  const stderrOrCombined = stripAnsi(rawStderrOrCombined);
  const markerStderr = stripAnsi(rawMarkerStderr);
  if (exitCode === TESTHOST_NOT_RUN_EXIT)
    return interpretNotRunExit(stderrOrCombined, markerStderr);
  if (exitCode === TESTHOST_USAGE_EXIT) return { ran: false, reason: "usage" };
  const clientFailure = interpretClientFailure(exitCode, stderrOrCombined);
  if (clientFailure !== null) return clientFailure;
  const timeout = interpretTimeoutExit(exitCode, stderrOrCombined, markerStderr);
  if (timeout !== null) return timeout;
  const documented =
    jobClass === undefined
      ? ANY_DOCUMENTED_CHECK_EXIT_CODES
      : DOCUMENTED_CHECK_EXIT_CODES[jobClass];
  if (!documented.has(exitCode)) return unexpectedExit(exitCode);
  return { ran: true, timedOut: false };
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
  signal?: AbortSignal;
}

export type RemoteHeavyRunResult =
  | { ran: false; reason: string; durationMs: number }
  | {
      ran: true;
      exitCode: number;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      durationMs: number;
    };

export interface RemoteHeavyRunner {
  run(req: RemoteHeavyRunRequest): Promise<RemoteHeavyRunResult>;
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

function noopLog(): Pick<Logger, "info" | "warn"> {
  return {
    info: (): void => undefined,
    warn: (): void => undefined,
  };
}

interface TesthostRunnerDeps {
  spawn?: typeof Bun.spawn;
  env?: Record<string, string | undefined>;
  home?: string;
  log?: Pick<Logger, "info" | "warn">;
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
}

type TesthostSpawnOutcome = { ok: true; proc: Subprocess } | { ok: false };

function elapsedMs(start: number): number {
  return Math.round(performance.now() - start);
}

function prepareTesthostSpawn(
  cfg: ResolvedRemoteHeavyConfig,
  req: RemoteHeavyRunRequest,
  deps: TesthostRunnerDeps,
): PreparedTesthostSpawn {
  const sourceEnv = deps.env ?? process.env;
  return {
    argv: buildTesthostArgv(cfg, {
      worktreeRoot: req.worktreeRoot,
      cwd: req.cwd,
      jobClass: req.jobClass,
      timeoutMs: req.timeoutMs,
      tag: req.tag,
      argv: req.argv,
    }),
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
): Promise<TesthostCompletion> {
  const configuredTimeoutMs = req.timeoutMs ?? CLASS_CAP_MS[req.jobClass];
  let stdout = "";
  let stderr = "";
  const stdoutRead = readStream(proc.stdout as ReadableStream<Uint8Array> | null, (chunk) => {
    stdout += chunk;
  });
  const stderrRead = readStream(proc.stderr as ReadableStream<Uint8Array> | null, (chunk) => {
    stderr += chunk;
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
  };
}

function resultFromCompletion(
  completion: TesthostCompletion,
  jobClass: RemoteHeavyClass,
  durationMs: number,
): RemoteHeavyRunResult {
  const { stdout, stderr, lifecycle } = completion;
  if (lifecycle.timedOutByDeadline) {
    return { ran: true, exitCode: 124, stdout, stderr, timedOut: true, durationMs };
  }
  if (lifecycle.aborted) {
    return { ran: true, exitCode: 130, stdout, stderr, timedOut: false, durationMs };
  }
  if (completion.exitCode === null || completion.signalCode !== null) {
    return { ran: false, reason: "client_signaled", durationMs };
  }
  const verdict = interpretTesthostExit(completion.exitCode, stderr, jobClass);
  return verdict.ran
    ? {
        ran: true,
        exitCode: completion.exitCode,
        stdout,
        stderr,
        timedOut: verdict.timedOut,
        durationMs,
      }
    : { ran: false, reason: verdict.reason, durationMs };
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
): void {
  // A null config means remote heavy is disabled: name that explicitly rather than
  // attributing the call to a backend that never ran.
  const message =
    cfg === null
      ? "remote heavy execution (mode=none, executor=none)"
      : `remote heavy execution (mode=${cfg.backend}, executor=${remoteHeavyExecutorFor(cfg.backend)})`;
  const summary = {
    tag: req.tag,
    backend: cfg?.backend ?? null,
    argv0: cfg?.command[0] ?? null,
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

function immediateResult(
  log: Pick<Logger, "info" | "warn">,
  cfg: ResolvedRemoteHeavyConfig | null,
  req: RemoteHeavyRunRequest,
  reason: string,
  durationMs: number,
): RemoteHeavyRunResult {
  const result: RemoteHeavyRunResult = { ran: false, reason, durationMs };
  logTesthostResult(log, cfg, req, result);
  return result;
}

async function executeTesthostRun(
  req: RemoteHeavyRunRequest,
  getConfig: () => ResolvedRemoteHeavyConfig | null,
  deps: TesthostRunnerDeps & { log: Pick<Logger, "info" | "warn"> },
): Promise<RemoteHeavyRunResult> {
  const start = performance.now();
  const cfg = getConfig();
  if (cfg === null) return immediateResult(deps.log, null, req, "disabled", 0);
  if (!configuredClientAvailable(cfg.command, req.cwd)) {
    return immediateResult(deps.log, cfg, req, "spawn_failed", elapsedMs(start));
  }

  const prepared = prepareTesthostSpawn(cfg, req, deps);
  const spawned = spawnTesthostClient(deps.spawn ?? Bun.spawn, prepared, req.cwd);
  if (!spawned.ok) {
    return immediateResult(deps.log, cfg, req, "spawn_failed", elapsedMs(start));
  }

  const completion = await captureTesthostRun(spawned.proc, req, cfg);
  const durationMs = elapsedMs(start);
  const result = resultFromCompletion(completion, req.jobClass, durationMs);
  logTesthostResult(deps.log, cfg, req, result, completion.stderr);
  return result;
}

export function createTesthostRunner(
  getConfig: () => ResolvedRemoteHeavyConfig | null,
  deps: TesthostRunnerDeps = {},
): RemoteHeavyRunner {
  const log = deps.log ?? noopLog();
  return {
    run(req: RemoteHeavyRunRequest): Promise<RemoteHeavyRunResult> {
      return executeTesthostRun(req, getConfig, { ...deps, log });
    },
  };
}
