import type { ShadowSkipReason } from "@penumbra/core/db/shadow-pairs";

import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { signalSubprocessGroup } from "./subprocess-io.js";

export interface ShadowSnapshot {
  root: string;
  dispose: () => Promise<void>;
}

export interface SnapshotBudget {
  bytes: number;
  files: number;
  timeMs: number;
}

export const DEFAULT_SNAPSHOT_BUDGET: SnapshotBudget = {
  bytes: 512 * 1024 * 1024,
  files: 50_000,
  timeMs: 10_000,
};

export class ShadowSnapshotError extends Error {
  constructor(
    readonly reason: ShadowSkipReason,
    message: string = reason,
  ) {
    super(message);
  }
}

type Entry =
  | { key: string; kind: "absent" }
  | { key: string; kind: "link"; target: string; stamp: string }
  | { key: string; kind: "file"; mode: number; bytes: number; stamp: string };

export interface ShadowFingerprint {
  source: string;
  digest: string;
  entries: Entry[];
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function withinFileBudget(size: number, budget: SnapshotBudget): void {
  if (size > budget.files) throw new ShadowSnapshotError("budget_files");
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ShadowSnapshotError("unrepresentable_name");
  }
}

function pathFromBytes(bytes: Uint8Array): string {
  const key = decodeUtf8(bytes);
  if (
    isAbsolute(key) ||
    key.split(sep).some((p) => p === "" || p === ".." || p === "." || p.toLowerCase() === ".git")
  ) {
    throw new ShadowSnapshotError("unrepresentable_name");
  }
  return key;
}

function parseInventory(
  bytes: Buffer,
  staged: boolean,
  keys: Set<string>,
  budget: SnapshotBudget,
): Buffer {
  let start = 0;
  for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
    const record = bytes.subarray(start, end);
    start = end + 1;
    const tab = staged ? record.indexOf(9) : -1;
    if (staged && record.subarray(0, 7).toString() === "160000 ") {
      throw new ShadowSnapshotError("unrepresentable_gitlink");
    }
    keys.add(pathFromBytes(record.subarray(tab + 1)));
    withinFileBudget(keys.size, budget);
  }
  const remainder = bytes.subarray(start);
  if (remainder.length > 65_536) throw new ShadowSnapshotError("unrepresentable_name");
  return remainder;
}

async function gitInventory(
  cwd: string,
  signal: AbortSignal,
  budget: SnapshotBudget,
  staged: boolean,
  keys: Set<string>,
): Promise<void> {
  signal.throwIfAborted();
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.excludesFile=/dev/null",
      "ls-files",
      "-z",
      ...(staged ? ["--stage"] : ["--others", "--exclude-standard"]),
    ],
    {
      cwd,
      // Explicit allowlist. In particular, nothing can redirect this Git call to another index.
      // Penumbra's own host-side git never runs repository hooks: the fence is
      // part of the same hardened env.
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
      },
      detached: true,
      stdin: "ignore",
      stderr: "ignore",
      stdout: "pipe",
    },
  );
  const reader = proc.stdout.getReader();
  const abort = (): void => {
    signalSubprocessGroup(proc, "SIGKILL");
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    let remainder: Buffer = Buffer.alloc(0);
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      signal.throwIfAborted();
      remainder = parseInventory(Buffer.concat([remainder, chunk.value]), staged, keys, budget);
    }
    signal.throwIfAborted();
    if ((await proc.exited) !== 0 || remainder.length !== 0) {
      throw new ShadowSnapshotError("snapshot_failed");
    }
  } finally {
    abort();
    signal.removeEventListener("abort", abort);
    await proc.exited;
  }
}

function missingFile(error: unknown): null {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw error;
}

function linkStaysInside(root: string, parent: string, target: string): boolean {
  if (isAbsolute(target) || !inside(root, resolve(parent, target))) return false;
  let descends = false;
  for (const part of target.split(sep)) {
    if (part.toLowerCase() === ".git") return false;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      // A preceding component can itself be a symlink.
      if (descends) return false;
    } else descends = true;
  }
  return true;
}

export function fileStamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function fingerprintEntry(root: string, key: string): Promise<Entry> {
  const path = join(root, key);
  const parent = dirname(path);
  const physical = await realpath(parent).catch(missingFile);
  if (physical === null) return { key, kind: "absent" };
  if (physical !== parent) throw new ShadowSnapshotError("unrepresentable_symlink");
  const info = await lstat(path, { bigint: true }).catch(missingFile);
  if (!info) return { key, kind: "absent" };
  const stamp = fileStamp(info);
  if (info.isSymbolicLink()) {
    const target = decodeUtf8(await readlink(path, { encoding: "buffer" }));
    if (!linkStaysInside(root, parent, target)) {
      throw new ShadowSnapshotError(
        "unrepresentable_symlink",
        "shadow symlink leaves the snapshot",
      );
    }
    return { key, kind: "link", target, stamp };
  }
  if (!info.isFile()) throw new ShadowSnapshotError("unrepresentable_file_kind");
  return { key, kind: "file", mode: Number(info.mode), bytes: Number(info.size), stamp };
}

async function fingerprintBatch(source: string, keys: string[]): Promise<Entry[]> {
  const batch = await Promise.allSettled(keys.map((key) => fingerprintEntry(source, key)));
  return batch.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

function entryBytes(entry: Entry): number {
  if (entry.kind === "file") return entry.bytes;
  if (entry.kind === "link") return Buffer.byteLength(entry.target);
  return 0;
}

export async function fingerprintShadowInputs(
  root: string,
  signal: AbortSignal,
  budget: SnapshotBudget,
): Promise<ShadowFingerprint> {
  const source = await realpath(root);
  const keys = new Set<string>();
  await gitInventory(source, signal, budget, true, keys);
  await gitInventory(source, signal, budget, false, keys);
  const ordered = [...keys].sort();
  const entries: Entry[] = [];
  const hash = createHash("sha256");
  let bytes = 0;
  for (let at = 0; at < ordered.length; at += 16) {
    signal.throwIfAborted();
    const batch = await fingerprintBatch(source, ordered.slice(at, at + 16));
    for (const entry of batch) {
      bytes += entryBytes(entry);
      if (bytes > budget.bytes) throw new ShadowSnapshotError("budget_bytes");
      hash.update(JSON.stringify(entry)).update("\n");
      entries.push(entry);
    }
  }
  signal.throwIfAborted();
  return { source, entries, digest: hash.digest("hex") };
}

async function copyRegular(
  source: string,
  root: string,
  entry: Extract<Entry, { kind: "file" }>,
  signal: AbortSignal,
): Promise<void> {
  const from = join(source, entry.key);
  const parent = dirname(from);
  if ((await realpath(parent).catch(missingFile)) !== parent) {
    throw new ShadowSnapshotError("input_changed");
  }
  const input = await open(
    from,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((err: unknown) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") throw new ShadowSnapshotError("input_changed");
    throw err;
  });
  try {
    const stat = await input.stat({ bigint: true });
    if (!stat.isFile() || fileStamp(stat) !== entry.stamp) {
      throw new ShadowSnapshotError("input_changed");
    }
    const output = await open(join(root, entry.key), "wx", entry.mode & 0o777);
    try {
      const chunk = Buffer.allocUnsafe(128 * 1024);
      let copied = 0;
      while (copied < entry.bytes) {
        signal.throwIfAborted();
        const { bytesRead } = await input.read(
          chunk,
          0,
          Math.min(chunk.length, entry.bytes - copied),
        );
        if (bytesRead === 0) throw new ShadowSnapshotError("input_changed");
        await output.writeFile(chunk.subarray(0, bytesRead));
        copied += bytesRead;
      }
      if (fileStamp(await input.stat({ bigint: true })) !== entry.stamp)
        throw new ShadowSnapshotError("input_changed");
      await output.chmod(entry.mode & 0o777);
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

async function copyEntry(
  source: string,
  root: string,
  entry: Entry,
  signal: AbortSignal,
): Promise<void> {
  if (entry.kind === "absent") return;
  signal.throwIfAborted();
  const to = join(root, entry.key);
  await mkdir(dirname(to), { recursive: true });
  if (entry.kind === "link") await symlink(entry.target, to);
  else await copyRegular(source, root, entry, signal);
}

export async function captureShadowSnapshot(
  req: { worktreeRoot: string; cwd: string },
  signal: AbortSignal,
  before: ShadowFingerprint,
  budget: SnapshotBudget,
): Promise<ShadowSnapshot> {
  if (!inside(req.worktreeRoot, req.cwd)) throw new ShadowSnapshotError("unrepresentable_cwd");
  signal.throwIfAborted();
  const root = await mkdtemp(
    join(await realpath(tmpdir()), `penumbra-shadow-${String(process.pid)}-`),
  );
  const dispose = (): Promise<void> => rm(root, { recursive: true, force: true });

  try {
    for (let at = 0; at < before.entries.length; at += 16) {
      const batch = await Promise.allSettled(
        before.entries
          .slice(at, at + 16)
          .map((entry) => copyEntry(before.source, root, entry, signal)),
      );
      for (const result of batch) if (result.status === "rejected") throw result.reason;
    }
    const after = await fingerprintShadowInputs(req.worktreeRoot, signal, budget).catch(
      (err: unknown) => {
        if (err instanceof ShadowSnapshotError && err.reason !== "snapshot_failed") {
          throw new ShadowSnapshotError("input_changed");
        }
        throw err;
      },
    );
    if (before.source !== after.source || before.digest !== after.digest) {
      throw new ShadowSnapshotError("input_changed");
    }
    const snapshotCwd = resolve(root, relative(req.worktreeRoot, req.cwd));
    await mkdir(snapshotCwd, { recursive: true });
    if (!inside(root, await realpath(snapshotCwd)))
      throw new ShadowSnapshotError("unrepresentable_cwd");
    signal.throwIfAborted();
    return { root, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function ownerIsRunning(pid: string | undefined): boolean {
  if (pid === undefined) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function cleanStaleShadowSnapshots(): Promise<void> {
  const temp = await realpath(tmpdir());
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of await readdir(temp, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /^penumbra-shadow-(?:(\d+)-)?[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (!match || ownerIsRunning(match[1])) continue;
    const path = join(temp, entry.name);
    const info = await lstat(path).catch(missingFile);
    if (info?.isDirectory() === true && info.mtimeMs < cutoff)
      await rm(path, { recursive: true, force: true });
  }
}
