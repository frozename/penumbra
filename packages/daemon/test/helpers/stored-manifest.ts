import type { Attribution } from "@penumbra/api-contract";
import type { Services } from "@penumbra/core";

import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { manifestDigest } from "@src/services/artifact-manifest/rules.js";
import { writeStoredManifest } from "@src/services/artifact-manifest/store.js";

/** Stores a manifest for a handoff as emission would, with one entry and one exclusion. */
export function seedStoredManifest(
  services: Pick<Services, "storageRoot">,
  handoffId: string,
  attribution: Attribution | null,
): void {
  const entries = [
    {
      path: "outputs/table.csv",
      kind: "file" as const,
      bytes: 22,
      sha256: "39d75fbd0afe0afa00c8f5124b7ccc464e6a88e2d5ff333618a376c73d39ce70",
      media_type: "text/csv",
      declared_type: null,
      produced_by_step: null,
      source: "workspace" as const,
    },
  ];
  writeStoredManifest(services.storageRoot, {
    manifest: {
      schema: "penumbra.artifact-manifest/v1",
      handoff_id: handoffId,
      attribution,
      workspace_ref: { kind: "git", id: `agent/${handoffId}`, head_rev: "0".repeat(40) },
      attempt_outcome: "completed",
      emitted_at: "2026-12-01T12:00:00.000Z",
      manifest_digest: manifestDigest(entries),
      entries,
      truncated: false,
      excluded: [{ path: "outputs/latest.csv", reason: "symlink" }],
    },
    workspace_root: join(services.storageRoot, "workspace"),
  });
}

/** Writes one file under `<dir>/workspace` and stores a manifest that lists it; returns its sha256. */
export function storeListedFile(
  services: Pick<Services, "storageRoot" | "clock">,
  dir: string,
  handoffId: string,
  body: string,
): string {
  const workspace = join(dir, "workspace");
  mkdirSync(join(workspace, "outputs"), { recursive: true });
  writeFileSync(join(workspace, "outputs/table.csv"), body);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const entries = [
    {
      path: "outputs/table.csv",
      kind: "file" as const,
      bytes: Buffer.byteLength(body),
      sha256,
      media_type: "text/csv",
      declared_type: null,
      produced_by_step: null,
      source: "workspace" as const,
    },
  ];
  writeStoredManifest(services.storageRoot, {
    manifest: {
      schema: "penumbra.artifact-manifest/v1",
      handoff_id: handoffId,
      attribution: null,
      workspace_ref: { kind: "git", id: `agent/${handoffId}`, head_rev: "0".repeat(40) },
      attempt_outcome: "completed",
      emitted_at: services.clock().toISOString(),
      manifest_digest: manifestDigest(entries),
      entries,
      truncated: false,
      excluded: [],
    },
    workspace_root: realpathSync(workspace),
  });
  return sha256;
}
