import { hooklessGitArgv } from "@penumbra/core/worktree/git-hooks";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ResolvedShardPilotConfig } from "./shard-pilot-config.js";

import { isBunTestFile, parseShardTimings } from "./shard-pilot-plan.js";
import { readStream, signalSubprocessGroup } from "./subprocess-io.js";
import { buildTesthostEnv } from "./testhost-executor.js";

export interface SlotProbeResult {
  admitted: number;
  busy: number;
  down: boolean;
}

export type TimingsStatus = "unconfigured" | "absent" | "invalid" | "stale" | "loaded";

export interface TimingsLoad {
  status: TimingsStatus;
  timingsMs: Record<string, number>;
}

export interface ShardPilotIoDeps {
  spawn?: typeof Bun.spawn;
  env?: Record<string, string | undefined>;
  home?: string;
}

interface Captured {
  exitCode: number | null;
  stdout: string;
}

/**
 * Runs a short client command in its own process group. On abort the whole group is killed, so
 * a child the client started (an ssh leg of the probe) cannot outlive it or hold the pipe open.
 */
async function runCapture(
  spawn: typeof Bun.spawn,
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string>; signal: AbortSignal },
): Promise<Captured> {
  opts.signal.throwIfAborted();
  const proc = spawn(argv, {
    ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
    ...(opts.env === undefined ? {} : { env: opts.env }),
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let stdout = "";
  const read = readStream(proc.stdout, (chunk) => {
    stdout += chunk;
  });
  const onAbort = (): void => {
    signalSubprocessGroup(proc, "SIGKILL");
    read.cancel();
  };
  opts.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (opts.signal.aborted) onAbort();
    await read.done;
    const exitCode = await proc.exited;
    opts.signal.throwIfAborted();
    return { exitCode, stdout };
  } finally {
    opts.signal.removeEventListener("abort", onAbort);
  }
}

// Mirrors testhost-run's slot check: a slot is busy while another process holds its flock.
// The shared lock is released at once and never blocks; a missing lock file is a free slot.
const SLOT_LOCK_CHECK = `import fcntl, json, sys
busy = []
for path in sys.argv[1:]:
    try:
        fh = open(path, 'rb')
    except FileNotFoundError:
        busy.append(False)
        continue
    try:
        fcntl.flock(fh, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fcntl.flock(fh, fcntl.LOCK_UN)
        busy.append(False)
    except BlockingIOError:
        busy.append(True)
    finally:
        fh.close()
print(json.dumps(busy))
`;

function pythonFor(command: readonly string[]): string {
  const first = command[0] ?? "";
  const base = first.slice(first.lastIndexOf("/") + 1);
  return /^python\d*(?:\.\d+)?$/.test(base) ? first : "python3";
}

function parseProbe(stdout: string, host: string): { admitted: number; down: boolean } {
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  const entry = parsed[host] as { health?: unknown; admitted?: unknown } | undefined;
  if (entry === undefined) throw new Error(`probe output has no entry for the pilot host`);
  const raw: unknown = entry.admitted;
  const admitted: unknown = Array.isArray(raw) ? (raw as unknown[])[0] : raw;
  if (typeof admitted !== "number" || !Number.isInteger(admitted) || admitted < 0) {
    throw new Error("probe output has no admitted slot count");
  }
  return { admitted, down: entry.health === null || entry.health === undefined };
}

export function slotLockPaths(cfg: ResolvedShardPilotConfig, slots: number): string[] {
  return Array.from({ length: slots }, (_, i) =>
    join(cfg.slotLockDir, `remote-${cfg.host}-${String(i)}.lock`),
  );
}

/**
 * Admission probe for the pilot host only: `testhost-run probe --host <host>` (never `status`,
 * which health-checks every configured host) plus a non-blocking check of the local slot locks.
 */
export function createSlotProbe(
  deps: ShardPilotIoDeps = {},
): (cfg: ResolvedShardPilotConfig, signal: AbortSignal) => Promise<SlotProbeResult> {
  return async (cfg, signal) => {
    const spawn = deps.spawn ?? Bun.spawn;
    const source = deps.env ?? Bun.env;
    const env = buildTesthostEnv(source, {
      path: source.PATH ?? "/usr/bin:/bin",
      home: deps.home ?? homedir(),
    });
    const probe = await runCapture(spawn, [...cfg.remote.command, "probe", "--host", cfg.host], {
      env,
      signal,
    });
    const { admitted, down } = parseProbe(probe.stdout, cfg.host);
    if (down || admitted === 0) return { admitted, busy: 0, down };
    const locks = await runCapture(
      spawn,
      [pythonFor(cfg.remote.command), "-I", "-c", SLOT_LOCK_CHECK, ...slotLockPaths(cfg, admitted)],
      { env, signal },
    );
    const busy = JSON.parse(locks.stdout) as unknown;
    if (locks.exitCode !== 0 || !Array.isArray(busy)) throw new Error("slot lock check failed");
    return { admitted, busy: busy.filter((entry) => entry === true).length, down };
  };
}

export function createTestFileLister(
  deps: Pick<ShardPilotIoDeps, "spawn"> = {},
): (worktreeRoot: string, testPaths: readonly string[], signal: AbortSignal) => Promise<string[]> {
  return async (worktreeRoot, testPaths, signal) => {
    const listed = await runCapture(
      deps.spawn ?? Bun.spawn,
      // Penumbra's own host-side git never runs repository hooks.
      [
        "git",
        ...hooklessGitArgv([
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          ...testPaths,
        ]),
      ],
      { cwd: worktreeRoot, signal },
    );
    if (listed.exitCode !== 0) throw new Error(`git ls-files exited ${String(listed.exitCode)}`);
    return [...new Set(listed.stdout.split("\0"))]
      .filter((path) => path !== "" && isBunTestFile(path))
      .filter((path) => existsSync(join(worktreeRoot, path)))
      .sort();
  };
}

export async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

export async function loadShardTimings(
  path: string | null,
  nowMs: number,
  maxAgeMs: number,
): Promise<TimingsLoad> {
  if (path === null) return { status: "unconfigured", timingsMs: {} };
  let text: string;
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
    text = await readFile(path, "utf8");
  } catch {
    return { status: "absent", timingsMs: {} };
  }
  const timingsMs = parseShardTimings(text);
  if (timingsMs === null) return { status: "invalid", timingsMs: {} };
  if (nowMs - mtimeMs > maxAgeMs) return { status: "stale", timingsMs: {} };
  return { status: "loaded", timingsMs };
}
