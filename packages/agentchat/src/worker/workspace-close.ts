import * as fsp from "node:fs/promises";
import * as path from "node:path";

import type { SeedListing, SeedListingEntry } from "./workspace-seed.js";

// The close-time walk for a non-git dispatch (docs/non-git-project-contexts.md section 6.1,
// step 6). It compares the attempt directory with the seed listing by lstat only: a link is
// counted as an entry and never followed, and directories are walked but not counted.

export interface WorkspaceChanges {
  files_created: number;
  files_modified: number;
  files_deleted: number;
  bytes_written: number;
  /** The walk stopped at its entry cap, so the counts are a lower bound. */
  truncated: boolean;
}

export const CLOSE_WALK_MAX_ENTRIES = 100_000;

interface Seen {
  size: number;
  mtimeMs: number;
  isFile: boolean;
}

interface CloseWalk {
  attemptDir: string;
  seen: Map<string, Seen>;
  left: number;
}

/** Returns false once the entry cap is reached. */
async function walk(state: CloseWalk, rel: string): Promise<boolean> {
  const dir = rel === "" ? state.attemptDir : path.join(state.attemptDir, rel);
  for (const name of (await fsp.readdir(dir)).sort()) {
    if (state.left <= 0) return false;
    state.left -= 1;
    const child = rel === "" ? name : `${rel}/${name}`;
    const info = await fsp.lstat(path.join(state.attemptDir, child));
    if (!info.isDirectory()) {
      state.seen.set(child, { size: info.size, mtimeMs: info.mtimeMs, isFile: info.isFile() });
    } else if (!(await walk(state, child))) {
      return false;
    }
  }
  return true;
}

function unchanged(now: Seen, before: SeedListingEntry): boolean {
  return now.isFile && now.size === before.size && now.mtimeMs === before.mtime_ms;
}

function count(seen: Map<string, Seen>, listing: SeedListing, complete: boolean): WorkspaceChanges {
  const changes: WorkspaceChanges = {
    files_created: 0,
    files_modified: 0,
    files_deleted: 0,
    bytes_written: 0,
    truncated: !complete,
  };
  const seeded = new Map(
    listing.entries.filter((e) => e.type === "file").map((e) => [e.path, e] as const),
  );
  for (const [rel, now] of seen) {
    const before = seeded.get(rel);
    if (before !== undefined && unchanged(now, before)) continue;
    if (before === undefined) changes.files_created += 1;
    else changes.files_modified += 1;
    if (now.isFile) changes.bytes_written += now.size;
  }
  // A truncated walk cannot tell a deleted file from one it did not reach.
  if (complete) {
    changes.files_deleted = [...seeded.keys()].filter((rel) => !seen.has(rel)).length;
  }
  return changes;
}

export class AttemptNotDirectoryError extends Error {
  readonly code = "attempt_not_directory";

  constructor(attemptDir: string) {
    super(`attempt directory is not a real directory: ${attemptDir}`);
    this.name = "AttemptNotDirectoryError";
  }
}

export async function diffWorkspace(
  attemptDir: string,
  listing: SeedListing,
  maxEntries = CLOSE_WALK_MAX_ENTRIES,
): Promise<WorkspaceChanges> {
  // readdir follows a link, so an attempt directory the agent swapped for a symlink would
  // count another tree. Only a real directory is walked.
  if (!(await fsp.lstat(attemptDir)).isDirectory()) throw new AttemptNotDirectoryError(attemptDir);
  const state: CloseWalk = { attemptDir, seen: new Map(), left: maxEntries };
  const complete = await walk(state, "");
  return count(state.seen, listing, complete);
}
