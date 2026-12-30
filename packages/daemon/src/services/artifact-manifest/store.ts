import { ArtifactManifestV1Schema } from "@penumbra/api-contract";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// Emitted manifests live under the daemon's storage root, one file per
// handoff, never inside the attempt workspace: a daemon restart serves them
// again for as long as the workspace they describe exists.
export const STORED_MANIFEST_DIR = "artifact-manifests";

// Blobs stay readable at least this long after emission: worktree GC keeps a
// workspace with a younger manifest.
export const ARTIFACT_MANIFEST_RETENTION_MS = 24 * 60 * 60_000;

const StoredManifestSchema = z.object({
  manifest: ArtifactManifestV1Schema,
  // The real path of the workspace the entries are relative to; never served.
  workspace_root: z.string().min(1),
});
export type StoredManifest = z.infer<typeof StoredManifestSchema>;

const SAFE_HANDOFF_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function storedManifestFile(storageRoot: string, handoffId: string): string | null {
  return SAFE_HANDOFF_ID.test(handoffId)
    ? join(storageRoot, STORED_MANIFEST_DIR, `${handoffId}.json`)
    : null;
}

/** Writes the record atomically; false when the handoff id cannot name a file. */
export function writeStoredManifest(storageRoot: string, record: StoredManifest): boolean {
  const file = storedManifestFile(storageRoot, record.manifest.handoff_id);
  if (file === null) return false;
  mkdirSync(join(storageRoot, STORED_MANIFEST_DIR), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, file);
  return true;
}

export function readStoredManifest(storageRoot: string, handoffId: string): StoredManifest | null {
  const file = storedManifestFile(storageRoot, handoffId);
  if (file === null) return null;
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = StoredManifestSchema.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.manifest.handoff_id === handoffId ? parsed.data : null;
  } catch {
    return null;
  }
}

function emittedMs(record: StoredManifest): number {
  return Date.parse(record.manifest.emitted_at);
}

/** True while the handoff's manifest is younger than the retention window. */
export function manifestRetainsWorkspace(
  storageRoot: string,
  handoffId: string,
  nowMs: number,
): boolean {
  const record = readStoredManifest(storageRoot, handoffId);
  return record !== null && nowMs - emittedMs(record) < ARTIFACT_MANIFEST_RETENTION_MS;
}

/** Removes records past the retention window whose workspace no longer exists. */
export function pruneStoredManifests(storageRoot: string, nowMs: number): string[] {
  const dir = join(storageRoot, STORED_MANIFEST_DIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const handoffId = name.slice(0, -".json".length);
    const record = readStoredManifest(storageRoot, handoffId);
    if (record === null) continue;
    if (nowMs - emittedMs(record) < ARTIFACT_MANIFEST_RETENTION_MS) continue;
    if (existsSync(record.workspace_root)) continue;
    rmSync(join(dir, name), { force: true });
    removed.push(handoffId);
  }
  return removed;
}

export interface ArtifactManifestGcHooks {
  retains(handoffId: string, nowMs: number): boolean;
  prune(nowMs: number): void;
}

/** What worktree GC asks while PENUMBRA_ARTIFACT_MANIFEST is on. */
export function artifactManifestGcHooks(storageRoot: string): ArtifactManifestGcHooks {
  return {
    retains: (handoffId, nowMs) => manifestRetainsWorkspace(storageRoot, handoffId, nowMs),
    prune: (nowMs): void => {
      pruneStoredManifests(storageRoot, nowMs);
    },
  };
}
