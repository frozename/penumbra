import {
  ARTIFACT_MANIFEST_MAX_ENTRIES,
  ARTIFACT_MANIFEST_MAX_EXCLUDED,
  type ArtifactManifestEntry,
  type ArtifactManifestExclusion,
  type ArtifactManifestExclusionReason,
  ArtifactManifestPathSchema,
} from "@penumbra/api-contract";
import {
  hasSensitiveReadContent,
  isSensitiveReadPath,
} from "@penumbra/core/redaction/secret-shapes";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";

import { entrySource, type ExportSet, mediaTypeFor } from "./rules.js";

export interface ScanLimits {
  readonly maxEntries: number;
  readonly maxExcluded: number;
  /** A file larger than this is excluded as too_large and never read. */
  readonly maxFileBytes: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
  maxEntries: ARTIFACT_MANIFEST_MAX_ENTRIES,
  maxExcluded: ARTIFACT_MANIFEST_MAX_EXCLUDED,
  maxFileBytes: 64 * 1024 * 1024,
};

export const SCAN_CHUNK_BYTES = 1024 * 1024;
// Longer than any match of the credential shapes, so a match split across two
// chunks is still seen whole in the second window.
const SCAN_OVERLAP_CHARS = 1024;

type Scanned =
  | { kind: "file"; path: string; bytes: number; sha256: string }
  | { kind: "excluded"; path: string; reason: ArtifactManifestExclusionReason }
  | { kind: "absent" };

export interface ManifestFiles {
  entries: ArtifactManifestEntry[];
  excluded: ArtifactManifestExclusion[];
  truncated: boolean;
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

/**
 * A hard link shares its inode with another name that may lie outside the
 * workspace, so a regular file with more than one link is never listed or served.
 */
export function isHardLinked(stat: Stats): boolean {
  return stat.nlink > 1;
}

/**
 * Opens a regular file without following a link in its last component; null
 * when it is not one, or when it is hard-linked.
 */
export async function openRegularNoFollow(path: string): Promise<FileHandle | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  const stat = await handle.stat();
  if (stat.isFile() && !isHardLinked(stat)) return handle;
  await handle.close();
  return null;
}

/** sha256 and length of the file's bytes, and whether they hold credential material. */
async function readAndInspect(
  handle: FileHandle,
  maxBytes: number,
): Promise<{ bytes: number; sha256: string; credential: boolean } | "too_large"> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
  let bytes = 0;
  let tail = "";
  let credential = false;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, bytes);
    if (bytesRead === 0) break;
    bytes += bytesRead;
    if (bytes > maxBytes) return "too_large";
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    const window = tail + chunk.toString("latin1");
    credential ||= hasSensitiveReadContent(window);
    tail = window.slice(-SCAN_OVERLAP_CHARS);
  }
  return { bytes, sha256: hash.digest("hex"), credential };
}

async function placement(
  root: string,
  full: string,
): Promise<ArtifactManifestExclusionReason | null> {
  let real: string;
  try {
    real = await realpath(full);
  } catch {
    return "outside_workspace";
  }
  if (!real.startsWith(`${root}/`)) return "outside_workspace";
  return real === full ? null : "symlink";
}

async function scanFile(root: string, path: string, maxFileBytes: number): Promise<Scanned> {
  if (!ArtifactManifestPathSchema.safeParse(path).success) return { kind: "absent" };
  const full = join(root, path);
  const stat = await lstatOrNull(full);
  if (stat === null) return { kind: "absent" };
  if (stat.isSymbolicLink()) return { kind: "excluded", path, reason: "symlink" };
  if (!stat.isFile()) return { kind: "absent" };
  const misplaced = await placement(root, full);
  if (misplaced !== null) return { kind: "excluded", path, reason: misplaced };
  if (isHardLinked(stat)) return { kind: "excluded", path, reason: "outside_workspace" };
  // The path rule the delegated read tools apply: dotfile credential stores,
  // key material and the like are credentials whatever their bytes hold.
  if (isSensitiveReadPath(path)) return { kind: "excluded", path, reason: "credential_content" };
  if (stat.size > maxFileBytes) return { kind: "excluded", path, reason: "too_large" };
  const handle = await openRegularNoFollow(full);
  if (handle === null) return { kind: "absent" };
  try {
    const read = await readAndInspect(handle, maxFileBytes);
    if (read === "too_large") return { kind: "excluded", path, reason: "too_large" };
    if (read.credential) return { kind: "excluded", path, reason: "credential_content" };
    return { kind: "file", path, bytes: read.bytes, sha256: read.sha256 };
  } finally {
    await handle.close();
  }
}

function toEntry(
  file: { path: string; bytes: number; sha256: string },
  exportSet: ExportSet,
): ArtifactManifestEntry {
  return {
    path: file.path,
    kind: "file",
    bytes: file.bytes,
    sha256: file.sha256,
    media_type: mediaTypeFor(file.path),
    declared_type: null,
    produced_by_step: null,
    source: entrySource({ ...file, regular: true }, exportSet),
  };
}

/**
 * The manifest's entries and exclusions for the given workspace-relative
 * paths, in path order. `root` must be a resolved real path. Paths that are
 * not safe workspace-relative POSIX paths are left out entirely.
 */
export async function collectManifestFiles(
  root: string,
  paths: readonly string[],
  exportSet: ExportSet,
  limits: ScanLimits = DEFAULT_SCAN_LIMITS,
): Promise<ManifestFiles> {
  const out: ManifestFiles = { entries: [], excluded: [], truncated: false };
  for (const path of [...new Set(paths)].toSorted()) {
    const scanned = await scanFile(root, path, limits.maxFileBytes);
    if (scanned.kind === "absent") continue;
    if (scanned.kind === "excluded") {
      if (out.excluded.length < limits.maxExcluded) {
        out.excluded.push({ path: scanned.path, reason: scanned.reason });
      } else out.truncated = true;
      continue;
    }
    if (out.entries.length >= limits.maxEntries) {
      out.truncated = true;
      break;
    }
    out.entries.push(toEntry(scanned, exportSet));
  }
  return out;
}
