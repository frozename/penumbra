import type { ProjectErrorCode, WorkspaceContext } from "@penumbra/api-contract";

import { type BigIntStats, constants } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

import type { WorkspaceLayout } from "./workspace-context.js";

import { fileStamp } from "./shadow-snapshot.js";

// The seed walk for a non-git dispatch (docs/non-git-project-contexts.md section 6.1, steps 3
// and 4). Nothing calls this yet.
//
// node:fs has no openat, so directories and files are checked by realpath and by
// device/inode stamps around each listing and open. Decision D12 accepts the residual race
// that only descriptor-relative opens close, because v1 inputs are operator-approved. An
// openat walk is required before inputs come from anyone else.

export type SeedFailureCode = Extract<
  ProjectErrorCode,
  | "workspace_source_changed"
  | "workspace_root_unavailable"
  | "workspace_disk_full"
  | "workspace_seed_too_large"
>;

export const SEED_SKIP_REASONS = [
  "symlink",
  "special",
  "git_metadata",
  "other_device",
  "hard_link",
] as const;
export type SeedSkipReason = (typeof SEED_SKIP_REASONS)[number];

export const SEED_LISTING_FILE = "seed.json";

export interface SeedListingEntry {
  /** Relative to the attempt directory, `/`-separated. */
  path: string;
  type: "file" | "dir";
  /** Size, mtime and mode of the seeded copy, so the close-time walk compares like with like. */
  size: number;
  mtime_ms: number;
  mode: number;
}

export interface SeedListing {
  v: 1;
  kind: WorkspaceContext["kind"];
  entries: SeedListingEntry[];
  skipped: { path: string; reason: SeedSkipReason }[];
}

/** Test seams, called at each step of the walk. */
export interface SeedHooks {
  afterLstat?: (rel: string, info: BigIntStats) => void;
  beforeList?: (rel: string) => void | Promise<void>;
  beforeOpen?: (rel: string) => void | Promise<void>;
  afterOpen?: (rel: string) => void | Promise<void>;
}

export type SeedResult =
  | {
      ok: true;
      files: number;
      directories: number;
      bytes: number;
      skipped: Record<SeedSkipReason, number>;
      durationMs: number;
      listing: SeedListing;
    }
  | { ok: false; code: SeedFailureCode; message: string };

export interface SeedWorkspaceInput {
  /** A context already accepted by validateWorkspaceContext. */
  context: WorkspaceContext;
  layout: WorkspaceLayout;
  hooks?: SeedHooks;
}

class SeedFailure extends Error {
  constructor(
    readonly code: SeedFailureCode,
    message: string,
  ) {
    super(message);
  }
}

const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Permission bits only: setuid, setgid and sticky are dropped.
const PERMISSION_BITS = 0o777;
const CHUNK_BYTES = 128 * 1024;

interface Walk {
  source: string;
  dest: string;
  dev: bigint | null;
  limits: WorkspaceContext["seed_limits"];
  hooks: SeedHooks;
  listing: SeedListing;
  skipped: Record<SeedSkipReason, number>;
  visited: number;
  files: number;
  directories: number;
  bytes: number;
}

function changed(message: string): SeedFailure {
  return new SeedFailure("workspace_source_changed", message);
}

function sourceError(err: unknown): never {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ELOOP") throw changed("a source path became a symlink during the seed walk");
  if (code === "ENOENT" || code === "ENOTDIR") {
    throw changed("a source entry changed during the seed walk");
  }
  throw err;
}

// A fault on the attempt side is the workspaces root's, not the source's. ENOSPC and EDQUOT
// stay disk-full, and EEXIST stays the case-folding collision it means for a copy.
function destError(err: unknown): never {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOSPC" || code === "EDQUOT" || code === "EEXIST") throw err;
  throw new SeedFailure(
    "workspace_root_unavailable",
    `the attempt directory cannot be written (${code ?? "unknown error"})`,
  );
}

async function checkDirectory(from: string): Promise<BigIntStats> {
  const real = await fsp.realpath(from).catch(sourceError);
  if (real !== from) throw changed("a source directory no longer resolves to its expected path");
  const info = await fsp.lstat(from, { bigint: true }).catch(sourceError);
  if (!info.isDirectory()) throw changed("a source directory is no longer a directory");
  return info;
}

function visit(walk: Walk): void {
  walk.visited += 1;
  if (walk.visited > walk.limits.max_files) {
    throw new SeedFailure("workspace_seed_too_large", "the source exceeds the seed file limit");
  }
}

function skip(walk: Walk, rel: string, reason: SeedSkipReason): void {
  walk.skipped[reason] += 1;
  walk.listing.skipped.push({ path: rel, reason });
}

async function copyFile(walk: Walk, rel: string, info: BigIntStats): Promise<void> {
  const from = path.join(walk.source, rel);
  const parent = path.dirname(from);
  await walk.hooks.beforeOpen?.(rel);
  if ((await fsp.realpath(parent).catch(sourceError)) !== parent) {
    throw changed("a source file's directory no longer resolves to its expected path");
  }
  const input = await fsp.open(from, OPEN_FLAGS).catch(sourceError);
  try {
    const stamp = fileStamp(info);
    const opened = await input.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || fileStamp(opened) !== stamp) {
      throw changed("a source file changed between its lstat and its open");
    }
    await walk.hooks.afterOpen?.(rel);
    const size = Number(info.size);
    const output = await fsp.open(path.join(walk.dest, rel), "wx", 0o600).catch(destError);
    try {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      for (let copied = 0; copied < size; ) {
        const { bytesRead } = await input.read(chunk, 0, Math.min(CHUNK_BYTES, size - copied));
        if (bytesRead === 0) throw changed("a source file shrank during the copy");
        await output.write(chunk, 0, bytesRead).catch(destError);
        copied += bytesRead;
      }
      if (fileStamp(await input.stat({ bigint: true })) !== stamp) {
        throw changed("a source file changed during the copy");
      }
      await output.chmod(Number(info.mode) & PERMISSION_BITS).catch(destError);
      await output.utimes(info.atime, info.mtime).catch(destError);
      const copy = await output.stat().catch(destError);
      walk.listing.entries.push({
        path: rel,
        type: "file",
        size: copy.size,
        mtime_ms: copy.mtimeMs,
        mode: copy.mode & 0o7777,
      });
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  walk.files += 1;
}

function skipReason(walk: Walk, info: BigIntStats): SeedSkipReason | null {
  if (info.isSymbolicLink()) return "symlink";
  if (info.dev !== walk.dev) return "other_device";
  if (info.isDirectory()) return null;
  if (!info.isFile()) return "special";
  if (info.nlink !== 1n) return "hard_link";
  return null;
}

async function seedEntry(walk: Walk, rel: string): Promise<void> {
  visit(walk);
  if (path.basename(rel).toLowerCase() === ".git") {
    skip(walk, rel, "git_metadata");
    return;
  }
  const info = await fsp.lstat(path.join(walk.source, rel), { bigint: true }).catch(sourceError);
  walk.hooks.afterLstat?.(rel, info);
  const reason = skipReason(walk, info);
  if (reason !== null) {
    skip(walk, rel, reason);
    return;
  }
  if (info.isDirectory()) {
    await seedDirectory(walk, rel, info);
    return;
  }
  if (walk.bytes + Number(info.size) > walk.limits.max_bytes) {
    throw new SeedFailure("workspace_seed_too_large", "the source exceeds the seed byte limit");
  }
  walk.bytes += Number(info.size);
  await copyFile(walk, rel, info);
}

async function seedDirectory(walk: Walk, rel: string, expected?: BigIntStats): Promise<void> {
  const from = rel === "" ? walk.source : path.join(walk.source, rel);
  const before = await checkDirectory(from);
  if (expected && (expected.dev !== before.dev || expected.ino !== before.ino)) {
    throw changed("a source directory was replaced during the seed walk");
  }
  walk.dev ??= before.dev;
  let entry: SeedListingEntry | undefined;
  const to = path.join(walk.dest, rel);
  if (rel !== "") {
    await fsp.mkdir(to, { mode: 0o700 }).catch(destError);
    entry = { path: rel, type: "dir", size: 0, mtime_ms: 0, mode: 0 };
    walk.listing.entries.push(entry);
  }
  await walk.hooks.beforeList?.(rel);
  const names = (await fsp.readdir(from).catch(sourceError)).sort();
  const after = await fsp.lstat(from, { bigint: true }).catch(sourceError);
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
    throw changed("a source directory was replaced while it was listed");
  }
  for (const name of names) await seedEntry(walk, rel === "" ? name : `${rel}/${name}`);
  if (entry) {
    walk.directories += 1;
    await fsp.chmod(to, (Number(before.mode) & PERMISSION_BITS) | 0o700).catch(destError);
    await fsp.utimes(to, before.atime, before.mtime).catch(destError);
    const copy = await fsp.lstat(to).catch(destError);
    Object.assign(entry, { size: copy.size, mtime_ms: copy.mtimeMs, mode: copy.mode & 0o7777 });
  }
}

async function prepareDirectories(layout: WorkspaceLayout): Promise<void> {
  try {
    await fsp.mkdir(layout.handoffDir, { recursive: true, mode: 0o700 });
    for (const dir of [layout.attemptDir, layout.stateDir]) {
      await fsp.mkdir(dir, { mode: 0o700 });
      await fsp.chmod(dir, 0o700);
      if ((await fsp.realpath(dir)) !== dir) throw new Error("path escaped the workspaces root");
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOSPC" || code === "EDQUOT") throw err;
    throw new SeedFailure(
      "workspace_root_unavailable",
      code === "EEXIST"
        ? "the attempt or state directory already exists"
        : "the attempt and state directories cannot be created",
    );
  }
}

// Any other error fails closed as workspace_source_changed, the catch-all code for a seed that
// could not be taken as it stood. Attempt-side faults were already mapped by destError. The
// message names the cause when it is a known one.
function unexpectedMessage(code: string | undefined): string {
  if (code === "EACCES" || code === "EPERM") return `a source entry cannot be read (${code})`;
  if (code === "EEXIST") {
    return "two source names map to one attempt path (EEXIST), as on a case-insensitive attempt volume";
  }
  return `the seed walk failed (${code ?? "unknown error"})`;
}

function toFailure(err: unknown): { ok: false; code: SeedFailureCode; message: string } {
  if (err instanceof SeedFailure) return { ok: false, code: err.code, message: err.message };
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOSPC" || code === "EDQUOT") {
    return { ok: false, code: "workspace_disk_full", message: "no space left for the seed" };
  }
  return { ok: false, code: "workspace_source_changed", message: unexpectedMessage(code) };
}

/**
 * Create `attempt-<n>` and `state-<n>`, copy the source into the attempt directory under the
 * seed rules, and write the listing to `state-<n>/seed.json`. Every listed entry, seeded or
 * skipped, counts toward `max_files`; seeded file sizes count toward `max_bytes`.
 */
export async function seedWorkspace(input: SeedWorkspaceInput): Promise<SeedResult> {
  const started = performance.now();
  const { context, layout } = input;
  const walk: Walk = {
    source: context.source_root ?? "",
    dest: layout.attemptDir,
    dev: null,
    limits: context.seed_limits,
    hooks: input.hooks ?? {},
    listing: { v: 1, kind: context.kind, entries: [], skipped: [] },
    skipped: { symlink: 0, special: 0, git_metadata: 0, other_device: 0, hard_link: 0 },
    visited: 0,
    files: 0,
    directories: 0,
    bytes: 0,
  };
  try {
    await prepareDirectories(layout);
    if (context.kind === "directory" && context.source_root !== null) {
      await seedDirectory(walk, "");
    }
    const listingFile = path.join(layout.stateDir, SEED_LISTING_FILE);
    const body = `${JSON.stringify(walk.listing)}\n`;
    await fsp.writeFile(listingFile, body, { flag: "wx", mode: 0o600 }).catch(destError);
  } catch (err) {
    return toFailure(err);
  }
  return {
    ok: true,
    files: walk.files,
    directories: walk.directories,
    bytes: walk.bytes,
    skipped: walk.skipped,
    durationMs: performance.now() - started,
    listing: walk.listing,
  };
}
