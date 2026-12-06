import type { HeavyJobGate } from "@penumbra/core";

import { isResourceKill, wrapResourceScopeArgv } from "@penumbra/core";
import { accessSync, constants, existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";

import {
  buildTesthostArgv,
  buildTesthostEnv,
  interpretTesthostExit,
  remoteArgvFor,
  type ResolvedRemoteHeavyConfig,
  TESTHOST_FORWARDED_ENV,
} from "./testhost-executor.js";

export type HeavyCommandClass = "lint" | "typecheck" | "test" | "build";

const SHELL_BASENAMES = new Set(["bash", "sh", "zsh", "dash"]);
const INFO_FLAGS = new Set(["--version", "-v", "--help", "-h"]);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION_RE = /^\d+(?:\.\d+)?(?:ms|[smhdw])?$/;
const SINGLE_WRAPPERS = new Set(["env", "nice", "npx", "bunx", "nohup", "setsid"]);
const TWO_TOKEN_WRAPPERS = new Map<string, ReadonlySet<string>>([
  ["pnpm", new Set(["exec", "dlx"])],
  ["yarn", new Set(["dlx"])],
  ["bun", new Set(["x", "exec"])],
]);
const DIRECT_CLASS = new Map<string, HeavyCommandClass>([
  ["eslint", "lint"],
  ["tsc", "typecheck"],
  ["vue-tsc", "typecheck"],
  ["vitest", "test"],
  ["jest", "test"],
]);

function basename(token: string): string {
  const idx = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return idx >= 0 ? token.slice(idx + 1) : token;
}

function isDashCFlag(token: string | undefined): boolean {
  return token !== undefined && token.length >= 2 && token.startsWith("-") && token.endsWith("c");
}

interface ScriptSegment {
  tokens: string[];
  backgrounded: boolean;
}

function splitScript(script: string): ScriptSegment[] {
  const segments: ScriptSegment[] = [];
  const separatorRe = /&&|\|\||[;|\n\r]|(?<![>&])&(?![&>])/g;
  const push = (text: string, backgrounded: boolean): void => {
    const tokens = text.split(/\s+/).filter(Boolean);
    if (tokens.length > 0) segments.push({ tokens, backgrounded });
  };
  let start = 0;
  for (;;) {
    const match = separatorRe.exec(script);
    if (match === null) break;
    push(script.slice(start, match.index), match[0] === "&");
    start = match.index + match[0].length;
  }
  push(script.slice(start), false);
  return segments;
}

const REDIRECT_OPERATOR_RE = /^(?:\d+)?(?:>>?|<)$|^&>$/;
const ATTACHED_REDIRECT_RE = /^(?:\d+)?(?:>>?|<)/;

function normalizeRedirections(tokens: readonly string[]): string[] {
  const normalized: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    if (REDIRECT_OPERATOR_RE.test(token)) {
      i++;
      continue;
    }
    if (token.startsWith("&>") || ATTACHED_REDIRECT_RE.test(token)) continue;
    const redirectIndex = token.search(/[<>]/);
    if (redirectIndex >= 0) {
      const prefix = token.slice(0, redirectIndex);
      if (prefix.length > 0 && !/^\d+$/.test(prefix)) normalized.push(prefix);
      continue;
    }
    normalized.push(token);
  }
  return normalized;
}

const SCRIPT_CLASS = new Map<string, HeavyCommandClass>([
  ["lint", "lint"],
  ["typecheck", "typecheck"],
  ["type-check", "typecheck"],
  ["tsc", "typecheck"],
  ["check", "typecheck"],
  ["test", "test"],
  ["build", "build"],
]);

function mapScriptName(script: string | undefined): HeavyCommandClass | null {
  if (script === undefined) return null;
  return SCRIPT_CLASS.get(script.split(":")[0] ?? "") ?? null;
}

interface WrapperInspection {
  index: number;
  nohup: boolean;
  setsid: boolean;
}

/** Advances past one leading wrapper token pair; returns -1 when none matches. */
function stripStep(tokens: readonly string[], i: number, wrappers: WrapperInspection): number {
  const t = tokens[i] ?? "";
  if (ASSIGNMENT_RE.test(t) || SINGLE_WRAPPERS.has(t)) {
    if (t === "nohup") wrappers.nohup = true;
    if (t === "setsid") wrappers.setsid = true;
    return i + 1;
  }
  if (t === "timeout") {
    const next = tokens[i + 1];
    return next !== undefined && DURATION_RE.test(next) ? i + 2 : i + 1;
  }
  const next = tokens[i + 1];
  if (next !== undefined && (TWO_TOKEN_WRAPPERS.get(t)?.has(next) ?? false)) return i + 2;
  return -1;
}

function inspectWrappers(tokens: readonly string[]): WrapperInspection {
  const wrappers: WrapperInspection = { index: 0, nohup: false, setsid: false };
  for (;;) {
    const next = stripStep(tokens, wrappers.index, wrappers);
    if (next < 0) return wrappers;
    wrappers.index = next;
  }
}

function matchBunOrNpm(head: string, rest: string[]): HeavyCommandClass | null {
  if (head !== "bun" && head !== "npm") return null;
  if (rest[1] === "test") return "test";
  if (rest[1] !== undefined) {
    const direct = DIRECT_CLASS.get(rest[1]);
    if (direct !== undefined) return direct;
  }
  return rest[1] === "run" ? mapScriptName(rest[2]) : null;
}

function matchPackageRunner(head: string, rest: string[]): HeavyCommandClass | null {
  if (head !== "pnpm" && head !== "yarn") return null;
  const sub = rest[1];
  if (sub === undefined) return null;
  return mapScriptName(sub === "run" ? rest[2] : sub);
}

function matchRunner(head: string, rest: string[]): HeavyCommandClass | null {
  return matchBunOrNpm(head, rest) ?? matchPackageRunner(head, rest);
}

function classifySegment(
  tokens: readonly string[],
): { jobClass: HeavyCommandClass; nohup: boolean; setsid: boolean } | null {
  const normalized = normalizeRedirections(tokens);
  const wrappers = inspectWrappers(normalized);
  const rest = normalized.slice(wrappers.index);
  if (rest.length === 0 || rest.some((tok) => INFO_FLAGS.has(tok))) return null;
  const head = basename(rest[0] ?? "");
  const jobClass = DIRECT_CLASS.get(head) ?? matchRunner(head, rest);
  return jobClass === null ? null : { jobClass, nohup: wrappers.nohup, setsid: wrappers.setsid };
}

function segmentsOf(argv: readonly string[]): readonly ScriptSegment[] {
  const first = argv[0];
  if (first === undefined || !SHELL_BASENAMES.has(basename(first)) || !isDashCFlag(argv[1])) {
    return [{ tokens: [...argv], backgrounded: false }];
  }
  return splitScript(argv[2] ?? "");
}

export interface HeavyCommandAnalysis {
  jobClass: HeavyCommandClass;
  background: boolean;
  newSession: boolean;
}

export function analyzeHeavyCommand(argv: readonly string[]): HeavyCommandAnalysis | null {
  for (const seg of segmentsOf(argv)) {
    const classification = classifySegment(seg.tokens);
    if (classification !== null) {
      return {
        jobClass: classification.jobClass,
        background: seg.backgrounded || classification.nohup || classification.setsid,
        newSession: classification.setsid,
      };
    }
  }
  return null;
}

/**
 * Classify a spawn argv as a heavy repo command (lint / typecheck / test /
 * build) or null. Pure: no I/O. Shell `-c` scripts are split into segments on
 * `&&`, `||`, `;`, `|`, a lone background `&`, and newlines; the first heavy
 * segment wins.
 */
export function classifyHeavyCommand(argv: readonly string[]): HeavyCommandClass | null {
  return analyzeHeavyCommand(argv)?.jobClass ?? null;
}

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

function killProc(proc: Subprocess): ReturnType<typeof setTimeout> | undefined {
  const kill = (signal: NodeJS.Signals): void => {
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
  };

  kill("SIGTERM");
  return setTimeout(() => {
    kill("SIGKILL");
  }, 2000);
}

function clearKillEscalation(handle: ReturnType<typeof setTimeout> | undefined): void {
  if (handle) clearTimeout(handle);
}

function replaceKillEscalation(
  current: ReturnType<typeof setTimeout> | undefined,
  proc: Subprocess,
): ReturnType<typeof setTimeout> | undefined {
  clearKillEscalation(current);
  return killProc(proc);
}

async function readStream(
  s: ReadableStream<Uint8Array> | null,
  ingest: (c: string) => void,
): Promise<void> {
  if (!s) return;
  const reader = s.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      ingest(dec.decode(value, { stream: true }));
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
  }, 2000);
  const deadline = Date.now() + 2400;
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

export async function spawnSandboxed(opts: SpawnSandboxedOpts): Promise<SpawnSandboxedResult> {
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
  const envKeys = Object.keys(env);
  const analysis = analyzeHeavyCommand(innerArgv);

  if (analysis?.newSession === true) {
    return {
      exitCode: 1,
      signal: null,
      output: `penumbra: ${analysis.jobClass} command refused: setsid detaches it from the heavy-job gate; run it in the foreground\n`,
      truncated: false,
      durationMs: 0,
      argv,
      envKeys,
    };
  }

  const cfg = opts.remoteHeavy?.() ?? null;
  if (
    cfg !== null &&
    cfg.terminals &&
    analysis !== null &&
    analysis.jobClass !== "build" &&
    !analysis.background &&
    opts.worktreeRoot !== undefined &&
    envOverrideIsForwarded(opts.envOverride)
  ) {
    const jobClass = analysis.jobClass;
    const remoteArgv = remoteArgvFor(innerArgv);
    const sandboxPath = opts.path ?? "/usr/bin:/bin";
    if (
      remoteArgv !== null &&
      (await cwdInsideWorktreeRoot(opts.worktreeRoot, opts.cwd)) &&
      bunAvailableForRemote(innerArgv, sandboxPath)
    ) {
      const testhostArgv = buildTesthostArgv(cfg, {
        worktreeRoot: opts.worktreeRoot,
        cwd: opts.cwd,
        jobClass,
        timeoutMs: opts.timeoutMs,
        tag: opts.remoteTag ?? "penumbra:terminal",
        argv: remoteArgv,
      });
      const testhostEnv = buildTesthostEnv(process.env, {
        path: sandboxPath,
        home: homedir(),
      });
      const remoteResult = await runSpawned(
        opts,
        testhostArgv,
        testhostEnv,
        Object.keys(testhostEnv),
        { timeoutMs: opts.timeoutMs + cfg.deadlineSlackMs },
      );
      const verdict = interpretTesthostExit(remoteResult.exitCode, remoteResult.output);
      if (!verdict.ran) {
        if (opts.signal?.aborted) {
          return { ...remoteResult, output: "", truncated: false };
        }
        const localResult = await runLocalHeavySpawn(opts, argv, env, envKeys, analysis);
        return {
          ...localResult,
          executor: "local",
          executorFallbackReason: verdict.reason,
        };
      }
      return {
        ...remoteResult,
        executor: "testhost",
        killReason: verdict.timedOut ? "timeout" : remoteResult.killReason,
      };
    }
  }

  return await runLocalHeavySpawn(opts, argv, env, envKeys, analysis);
}

async function runSpawned(
  opts: SpawnSandboxedOpts,
  argv: string[],
  env: Record<string, string>,
  envKeys: string[],
  control: RunSpawnedControl = {},
): Promise<SpawnSandboxedResult> {
  const start = performance.now();
  let proc: Subprocess;
  try {
    proc = Bun.spawn(argv, {
      cwd: opts.cwd,
      env,
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    if (isExecutableMissingError(err)) {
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
    throw err;
  }

  let buf = "";
  let truncated = false;
  let killReason: SpawnSandboxedResult["killReason"];
  let killEscalationHandle: ReturnType<typeof setTimeout> | undefined;

  const ingest = (chunk: string): void => {
    if (truncated) return;
    const currentBytes = Buffer.byteLength(buf, "utf8");
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    if (currentBytes + chunkBytes > opts.outputMaxBytes) {
      const remaining = opts.outputMaxBytes - currentBytes;
      buf += chunk.slice(0, Math.max(0, remaining));
      truncated = true;
      killReason = "output_overflow";
      killEscalationHandle = replaceKillEscalation(killEscalationHandle, proc);
      return;
    }
    buf += chunk;
  };

  const effectiveTimeoutMs = control.timeoutMs ?? opts.timeoutMs;
  const timeoutHandle = setTimeout(() => {
    if (proc.exitCode !== null) return;
    killReason ??= "timeout";
    killEscalationHandle = replaceKillEscalation(killEscalationHandle, proc);
  }, effectiveTimeoutMs);

  const onAbort = (): void => {
    if (proc.exitCode !== null) return;
    killReason ??= "cancelled";
    killEscalationHandle = replaceKillEscalation(killEscalationHandle, proc);
  };

  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    await Promise.all([
      readStream(proc.stdout as ReadableStream<Uint8Array> | null, ingest),
      readStream(proc.stderr as ReadableStream<Uint8Array> | null, ingest),
    ]);
    await proc.exited;
    clearTimeout(timeoutHandle);
    if (control.holdUntilGroupExits === true && proc.pid && process.platform !== "win32") {
      const holdDeadlineMs = start + effectiveTimeoutMs;
      while (processGroupAlive(proc.pid)) {
        const remainingMs = holdDeadlineMs - performance.now();
        if (remainingMs <= 0) {
          killReason ??= "timeout";
          await terminateProcessGroup(proc.pid);
          break;
        }
        await delay(Math.min(500, Math.max(1, remainingMs)));
      }
    }
  } finally {
    clearTimeout(timeoutHandle);
    clearKillEscalation(killEscalationHandle);
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
  }

  const durationMs = Math.round(performance.now() - start);
  const exitCode = proc.exitCode ?? -1;
  const sig = proc.signalCode ?? null;

  return {
    exitCode,
    signal: sig,
    output: buf,
    truncated,
    durationMs,
    argv,
    envKeys,
    killReason: killReason ?? resourceKillReason(proc.exitCode, sig),
  };
}

function resourceKillReason(
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): "resource" | undefined {
  return isResourceKill({ exitCode, signal }) ? "resource" : undefined;
}
