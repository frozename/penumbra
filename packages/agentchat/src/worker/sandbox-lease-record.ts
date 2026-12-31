import {
  type SandboxLeaseAcquiredEventMeta,
  SandboxLeaseAcquiredEventMetaSchema,
  type SandboxLeaseReleasedEventMeta,
  SandboxLeaseReleasedEventMetaSchema,
} from "@penumbra/api-contract";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";

import type { RemoteHeavyLeg, ResolvedRemoteHeavyConfig } from "./testhost-executor.js";

import { readStream } from "./subprocess-io.js";

/**
 * Lease identity for `llamactl sandbox run`, read from the `--lease-record` file
 * llamactl creates after the lease ended. The command's stdout and stderr carry the
 * child's own output, so nothing here is ever derived from them: a child printing a
 * LEASE line cannot produce an event. A record that is missing, unreadable, over
 * LEASE_RECORD_MAX_BYTES, not JSON or not the v1 shape posts nothing.
 */

export const LEASE_RECORD_MAX_BYTES = 64 * 1024;
const LEASE_RECORD_MAX_LEASES = 16;
const CAPABILITY_PROBE_TIMEOUT_MS = 10_000;
const CAPABILITY_PROBE_MAX_BYTES = 64 * 1024;
const LEASE_RECORD_USAGE_RE = /\bsandbox run\b.*--lease-record\b/;

const LeaseRecordSchema = z.strictObject({
  v: z.literal(1),
  leases: z
    .array(
      z.strictObject({
        ...SandboxLeaseAcquiredEventMetaSchema.shape,
        ...SandboxLeaseReleasedEventMetaSchema.shape,
      }),
    )
    .min(1)
    .max(LEASE_RECORD_MAX_LEASES),
});

export type SandboxLeaseEvent =
  | { kind: "sandbox.lease_acquired"; meta: SandboxLeaseAcquiredEventMeta }
  | { kind: "sandbox.lease_released"; meta: SandboxLeaseReleasedEventMeta };

/** Posts the events of one record, in order. Must not throw. */
export type SandboxLeaseEmit = (events: SandboxLeaseEvent[]) => void;

/** Whether `<command> run` accepts `--lease-record`; read once per client command. */
export type LeaseRecordSupport = (
  command: readonly string[],
  env: Record<string, string>,
  cwd: string,
) => Promise<boolean>;

export interface LeaseRecordOpenInput {
  cfg: ResolvedRemoteHeavyConfig;
  leg: RemoteHeavyLeg;
  env: Record<string, string>;
  cwd: string;
  worktreeRoot: string;
}

export interface LeaseRecordHandle {
  readonly path: string;
  /** Reads the record once, removes it and posts its events. Never throws. */
  collect(): Promise<void>;
}

export interface SandboxLeaseRecords {
  /** A fresh record path for one run, or undefined to run the command without one. */
  open(input: LeaseRecordOpenInput): Promise<LeaseRecordHandle | undefined>;
}

function leaseEventsOf(text: string): SandboxLeaseEvent[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const parsed = LeaseRecordSchema.safeParse(raw);
  if (!parsed.success) return [];
  return parsed.data.leases.flatMap(({ outcome, rc, ...acquired }): SandboxLeaseEvent[] => [
    { kind: "sandbox.lease_acquired", meta: acquired },
    {
      kind: "sandbox.lease_released",
      meta: { lease_id: acquired.lease_id, outcome, ...(rc === undefined ? {} : { rc }) },
    },
  ]);
}

async function readBounded(path: string): Promise<string | undefined> {
  // O_NONBLOCK: a FIFO planted at the path opens without waiting for a writer,
  // and is then refused as not a regular file.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > LEASE_RECORD_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(LEASE_RECORD_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > LEASE_RECORD_MAX_BYTES
      ? undefined
      : buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Reads a lease record once and removes it, whatever it held. */
export async function readLeaseRecord(path: string): Promise<SandboxLeaseEvent[]> {
  try {
    const text = await readBounded(path);
    return text === undefined ? [] : leaseEventsOf(text);
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

function covers(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

async function recordDirectory(dir: string, worktreeRoot: string): Promise<string | undefined> {
  if (!isAbsolute(dir)) return undefined;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const [real, root] = await Promise.all([realpath(dir), realpath(worktreeRoot)]);
    return covers(root, real) ? undefined : real;
  } catch {
    return undefined;
  }
}

export function createSandboxLeaseRecords(deps: {
  /** The worker's state directory for records; never inside a dispatch workspace. */
  dir: string;
  supports: LeaseRecordSupport;
  emit: SandboxLeaseEmit;
}): SandboxLeaseRecords {
  return {
    async open(input): Promise<LeaseRecordHandle | undefined> {
      if (input.cfg.backend !== "llamactl" || input.leg !== "primary") return undefined;
      if (!(await deps.supports(input.cfg.command, input.env, input.cwd))) return undefined;
      const dir = await recordDirectory(deps.dir, input.worktreeRoot);
      if (dir === undefined) return undefined;
      const path = join(dir, `${randomUUID()}.json`);
      return {
        path,
        async collect(): Promise<void> {
          const events = await readLeaseRecord(path).catch(() => []);
          if (events.length > 0) deps.emit(events);
        },
      };
    },
  };
}

async function probeHelp(
  spawn: typeof Bun.spawn,
  command: readonly string[],
  env: Record<string, string>,
  cwd: string,
  timeoutMs: number,
): Promise<boolean | undefined> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = spawn([...command, "--help"], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return undefined;
  }
  let text = "";
  const read = readStream(proc.stdout as ReadableStream<Uint8Array> | null, (chunk) => {
    if (text.length < CAPABILITY_PROBE_MAX_BYTES) text += chunk;
  });
  const probe = { timedOut: false };
  const timer = setTimeout(() => {
    probe.timedOut = true;
    proc.kill("SIGKILL");
    read.cancel();
  }, timeoutMs);
  try {
    const exitCode = await proc.exited;
    await read.done.catch(() => undefined);
    if (probe.timedOut) return undefined;
    return exitCode === 0 && LEASE_RECORD_USAGE_RE.test(text);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads `<command> --help` once per client command and PATH, and answers whether its
 * `sandbox run` usage names `--lease-record`. An older llamactl, whose usage does not,
 * keeps getting its command unchanged. A probe that could not start or timed out is
 * not remembered, so a later command asks again.
 */
export function createLeaseRecordSupport(
  deps: { spawn?: typeof Bun.spawn; timeoutMs?: number } = {},
): LeaseRecordSupport {
  const known = new Map<string, boolean>();
  return async (command, env, cwd): Promise<boolean> => {
    const key = JSON.stringify([command, env["PATH"] ?? ""]);
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    const answer = await probeHelp(
      deps.spawn ?? Bun.spawn,
      command,
      env,
      cwd,
      deps.timeoutMs ?? CAPABILITY_PROBE_TIMEOUT_MS,
    );
    if (answer !== undefined) known.set(key, answer);
    return answer === true;
  };
}
