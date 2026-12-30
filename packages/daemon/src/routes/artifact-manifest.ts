import type { Services } from "@penumbra/core";

import { type ArtifactManifestEntry, Sha256HexSchema } from "@penumbra/api-contract";
import { createHash } from "node:crypto";
import { type FileHandle, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import { openRegularNoFollow } from "../services/artifact-manifest/scan.js";
import { readStoredManifest, type StoredManifest } from "../services/artifact-manifest/store.js";
import { json } from "./_helpers.js";

type ManifestRouteServices = Pick<Services, "handoffReader" | "settings" | "storageRoot">;

const STREAM_CHUNK_BYTES = 256 * 1024;

function failure(code: string, status: number): Response {
  return json({ error: { code } }, status);
}

/** The flag and handoff checks both routes answer first, or the stored manifest. */
function lookup(
  services: ManifestRouteServices,
  handoffId: string,
): Response | StoredManifest | null {
  if (!services.settings.artifactManifest) return failure("feature_disabled", 409);
  if (services.handoffReader.get(handoffId) === null) return failure("handoff_not_found", 404);
  return readStoredManifest(services.storageRoot, handoffId);
}

export function artifactManifestRoute(
  _req: Request,
  handoffId: string,
  services: ManifestRouteServices,
): Response {
  const found = lookup(services, handoffId);
  if (found instanceof Response) return found;
  if (found === null) return failure("no_manifest", 404);
  return json(found.manifest);
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Opens a listed file without following a link anywhere below the workspace
 * root and without leaving it; null when the path no longer names such a file.
 */
async function openListedFile(root: string, path: string): Promise<FileHandle | null> {
  const segments = path.split("/");
  let dir = root;
  for (const segment of segments.slice(0, -1)) {
    dir = join(dir, segment);
    if (!(await isRealDirectory(dir))) return null;
  }
  const full = join(root, path);
  const handle = await openRegularNoFollow(full);
  if (handle === null) return null;
  try {
    if ((await realpath(full)) === full) return handle;
  } catch {
    /* removed after the open */
  }
  await handle.close();
  return null;
}

/** sha256 of the file's first `bytes + 1` bytes and how many there were. */
async function digestOf(
  handle: FileHandle,
  bytes: number,
): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(STREAM_CHUNK_BYTES);
  let size = 0;
  while (size <= bytes) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
    if (bytesRead === 0) break;
    size += bytesRead;
    hash.update(buffer.subarray(0, bytesRead));
  }
  return { sha256: hash.digest("hex"), size };
}

/**
 * The listed bytes, hashed again while they are sent. The last chunk is held
 * back until the digest is known, so a file changed during the send never
 * reaches the reader whole: the stream errors instead.
 */
function verifiedStream(handle: FileHandle, entry: ArtifactManifestEntry): ReadableStream {
  const hash = createHash("sha256");
  let offset = 0;
  const finish = async (): Promise<void> => {
    await handle.close().catch(() => undefined);
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      try {
        const want = Math.min(STREAM_CHUNK_BYTES, entry.bytes - offset);
        const chunk = Buffer.alloc(want);
        const { bytesRead } =
          want === 0 ? { bytesRead: 0 } : await handle.read(chunk, 0, want, offset);
        if (want > 0 && bytesRead === 0) throw new Error("blob_changed");
        offset += bytesRead;
        hash.update(chunk.subarray(0, bytesRead));
        if (offset === entry.bytes && hash.digest("hex") !== entry.sha256) {
          throw new Error("blob_changed");
        }
        if (bytesRead > 0) controller.enqueue(new Uint8Array(chunk.subarray(0, bytesRead)));
        if (offset === entry.bytes) {
          await finish();
          controller.close();
        }
      } catch (err) {
        await finish();
        controller.error(err);
      }
    },
    async cancel(): Promise<void> {
      await finish();
    },
  });
}

export type ListedContent =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: "content_not_in_manifest" | "content_too_large" | "blob_changed" };

/**
 * The whole bytes of a file the handoff's stored manifest lists under `sha256`,
 * read as the blob route reads them (no link anywhere below the workspace
 * root, never leaving it) and hashed again; a listed file over `maxBytes` is
 * not read.
 */
export async function readListedContent(
  storageRoot: string,
  handoffId: string,
  sha256: string,
  maxBytes: number,
): Promise<ListedContent> {
  const found = readStoredManifest(storageRoot, handoffId);
  const entry = found?.manifest.entries.find((e) => e.sha256 === sha256);
  if (found === null || entry === undefined) return { ok: false, code: "content_not_in_manifest" };
  if (entry.bytes > maxBytes) return { ok: false, code: "content_too_large" };
  const handle = (await isRealDirectory(found.workspace_root))
    ? await openListedFile(found.workspace_root, entry.path)
    : null;
  if (handle === null) return { ok: false, code: "blob_changed" };
  try {
    const buffer = Buffer.alloc(entry.bytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    const bytes = buffer.subarray(0, size);
    return size === entry.bytes && createHash("sha256").update(bytes).digest("hex") === sha256
      ? { ok: true, bytes }
      : { ok: false, code: "blob_changed" };
  } finally {
    await handle.close();
  }
}

export async function artifactBlobRoute(
  req: Request,
  handoffId: string,
  services: ManifestRouteServices,
): Promise<Response> {
  const found = lookup(services, handoffId);
  if (found instanceof Response) return found;
  const sha256 = new URL(req.url).searchParams.get("sha256") ?? "";
  const entry = Sha256HexSchema.safeParse(sha256).success
    ? found?.manifest.entries.find((e) => e.sha256 === sha256)
    : undefined;
  if (found === null || entry === undefined || !(await isRealDirectory(found.workspace_root))) {
    return failure("blob_not_found", 404);
  }
  const handle = await openListedFile(found.workspace_root, entry.path);
  if (handle === null) return failure("blob_changed", 409);
  const current = await digestOf(handle, entry.bytes);
  if (current.size !== entry.bytes || current.sha256 !== entry.sha256) {
    await handle.close();
    return failure("blob_changed", 409);
  }
  return new Response(verifiedStream(handle, entry), {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(entry.bytes),
      "x-penumbra-sha256": entry.sha256,
    },
  });
}
