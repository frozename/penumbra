import type { Logger } from "@penumbra/core";

import { homedir } from "node:os";
import { relative } from "node:path";

export type RemoteHeavyClass = "test" | "typecheck" | "lint";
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
  command: string[];
  terminals: boolean;
  reconciler: boolean;
  deadlineSlackMs: number;
}

interface RemoteHeavyConfigInput {
  remote?: {
    enabled?: boolean;
    command?: string[];
    terminals?: boolean;
    reconciler?: boolean;
    deadline_slack_s?: number;
  };
}

export function resolveRemoteHeavyConfig(
  raw: RemoteHeavyConfigInput | undefined,
): ResolvedRemoteHeavyConfig | null {
  const remote = raw?.remote;
  if (remote?.enabled !== true || remote.command === undefined || remote.command.length === 0) {
    return null;
  }
  return {
    command: [...remote.command],
    terminals: remote.terminals ?? true,
    reconciler: remote.reconciler ?? true,
    deadlineSlackMs: (remote.deadline_slack_s ?? 420) * 1000,
  };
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

export function interpretTesthostExit(exitCode: number, stderrOrCombined: string): TesthostVerdict {
  if (exitCode === TESTHOST_NOT_RUN_EXIT) {
    const defer = /^testhost-run: DEFER (.*)$/m.exec(stderrOrCombined);
    if (defer?.[1] !== undefined) return { ran: false, reason: `defer:${defer[1].trim()}` };
    if (/^testhost-run: heavy-job lock .* not acquired/m.test(stderrOrCombined)) {
      return { ran: false, reason: "lock_not_acquired" };
    }
    return { ran: true, timedOut: false };
  }
  if (exitCode === TESTHOST_USAGE_EXIT && /^testhost-run: /m.test(stderrOrCombined)) {
    return { ran: false, reason: "usage" };
  }
  if (exitCode === 127 && stderrOrCombined.length === 0) {
    return { ran: false, reason: "spawn_failed" };
  }
  if (exitCode === 124 && /^testhost-exec: \S+ timed out after/m.test(stderrOrCombined)) {
    return { ran: true, timedOut: true };
  }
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

type Subprocess = ReturnType<typeof Bun.spawn>;

async function readTextStream(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* releaseLock may throw if the stream is already finalized */
    }
  }
}

function signalSubprocess(proc: Subprocess, signal: NodeJS.Signals): void {
  if (proc.pid && process.platform !== "win32") {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      /* the process group may already be gone */
    }
  }
  try {
    proc.kill(signal);
  } catch {
    /* signal delivery may race with natural exit */
  }
}

function isSpawnFailure(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT" || code === "EACCES") return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && /Executable not found/i.test(message);
}

function noopLog(): Pick<Logger, "info" | "warn"> {
  return {
    info: (): void => undefined,
    warn: (): void => undefined,
  };
}

export function createTesthostRunner(
  getConfig: () => ResolvedRemoteHeavyConfig | null,
  deps: {
    spawn?: typeof Bun.spawn;
    env?: Record<string, string | undefined>;
    home?: string;
    log?: Pick<Logger, "info" | "warn">;
  } = {},
): RemoteHeavyRunner {
  const log = deps.log ?? noopLog();
  return {
    async run(req: RemoteHeavyRunRequest): Promise<RemoteHeavyRunResult> {
      const start = performance.now();
      const cfg = getConfig();
      if (cfg === null) {
        const result: RemoteHeavyRunResult = { ran: false, reason: "disabled", durationMs: 0 };
        log.info(
          { tag: req.tag, argv0: null, ran: false, reason: "disabled", duration_ms: 0 },
          "testhost remote heavy execution",
        );
        return result;
      }

      const sourceEnv = deps.env ?? process.env;
      const argv = buildTesthostArgv(cfg, {
        worktreeRoot: req.worktreeRoot,
        cwd: req.cwd,
        jobClass: req.jobClass,
        timeoutMs: req.timeoutMs,
        tag: req.tag,
        argv: req.argv,
      });
      const env = buildTesthostEnv(sourceEnv, {
        path: sourceEnv.PATH ?? "/usr/bin:/bin",
        home: deps.home ?? homedir(),
      });
      const spawnFn = deps.spawn ?? Bun.spawn;
      let proc: Subprocess;
      try {
        proc = spawnFn(argv, {
          cwd: req.cwd,
          env,
          detached: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
      } catch (err) {
        if (!isSpawnFailure(err)) throw err;
        const durationMs = Math.round(performance.now() - start);
        log.warn(
          {
            tag: req.tag,
            argv0: cfg.command[0],
            ran: false,
            reason: "spawn_failed",
            duration_ms: durationMs,
            stderr_tail: "",
          },
          "testhost remote heavy execution",
        );
        return { ran: false, reason: "spawn_failed", durationMs };
      }

      const lifecycle = { timedOutByDeadline: false, aborted: false };
      let terminateInitiated = false;
      let killEscalation: ReturnType<typeof setTimeout> | undefined;
      const terminate = (): void => {
        if (terminateInitiated || proc.exitCode !== null) return;
        terminateInitiated = true;
        signalSubprocess(proc, "SIGTERM");
        killEscalation = setTimeout(() => {
          signalSubprocess(proc, "SIGKILL");
        }, 5000);
      };
      const configuredTimeoutMs = req.timeoutMs ?? CLASS_CAP_MS[req.jobClass];
      const deadline = setTimeout(() => {
        lifecycle.timedOutByDeadline = true;
        terminate();
      }, configuredTimeoutMs + cfg.deadlineSlackMs);
      const onAbort = (): void => {
        lifecycle.aborted = true;
        terminate();
      };
      if (req.signal) {
        if (req.signal.aborted) onAbort();
        else req.signal.addEventListener("abort", onAbort, { once: true });
      }

      let stdout = "";
      let stderr = "";
      try {
        await Promise.all([
          readTextStream(proc.stdout as ReadableStream<Uint8Array> | null).then((text) => {
            stdout = text;
          }),
          readTextStream(proc.stderr as ReadableStream<Uint8Array> | null).then((text) => {
            stderr = text;
          }),
          proc.exited,
        ]);
      } finally {
        clearTimeout(deadline);
        if (killEscalation) clearTimeout(killEscalation);
        if (req.signal) req.signal.removeEventListener("abort", onAbort);
      }

      const durationMs = Math.round(performance.now() - start);
      let result: RemoteHeavyRunResult;
      if (lifecycle.timedOutByDeadline) {
        result = { ran: true, exitCode: 124, stdout, stderr, timedOut: true, durationMs };
      } else if (lifecycle.aborted) {
        result = { ran: true, exitCode: 130, stdout, stderr, timedOut: false, durationMs };
      } else {
        const exitCode = proc.exitCode ?? -1;
        const verdict = interpretTesthostExit(exitCode, stderr);
        result = verdict.ran
          ? {
              ran: true,
              exitCode,
              stdout,
              stderr,
              timedOut: verdict.timedOut,
              durationMs,
            }
          : { ran: false, reason: verdict.reason, durationMs };
      }

      const summary = {
        tag: req.tag,
        argv0: cfg.command[0],
        ran: result.ran,
        ...(result.ran
          ? { exit_code: result.exitCode, timed_out: result.timedOut }
          : { reason: result.reason }),
        duration_ms: durationMs,
      };
      if (!result.ran && (result.reason === "usage" || result.reason === "spawn_failed")) {
        log.warn(
          { ...summary, stderr_tail: stderr.slice(-500) },
          "testhost remote heavy execution",
        );
      } else {
        log.info(summary, "testhost remote heavy execution");
      }
      return result;
    },
  };
}
