import type { ArtifactManifestEntry } from "@penumbra/api-contract";

import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { manifestDigest } from "@src/services/artifact-manifest/rules.js";
import { writeStoredManifest } from "@src/services/artifact-manifest/store.js";

import {
  type ReviewFixture,
  type ReviewServicesOptions,
  seedImplementer,
  type SeedImplementer,
  setupReviewServices,
} from "./review-request-fixture.js";

export const CONTENT_IMPLEMENTER = "content-implementation";
export const CONTENT_LANE = "lane-content";

export function sha256(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface ContentFixture extends ReviewFixture {
  /** The real path of the attempt workspace the stored manifest describes. */
  workspace: string;
}

export interface ContentFlags {
  onDemandReview?: boolean;
  artifactManifest?: boolean;
  contentReview?: boolean;
}

/** Turns the three flags on (or as given) on the fixture's settings. */
export function setFlags(fixture: ReviewFixture, flags: ContentFlags = {}): void {
  Object.assign(fixture.services.settings, {
    onDemandReview: flags.onDemandReview ?? true,
    artifactManifest: flags.artifactManifest ?? true,
    contentReview: flags.contentReview ?? true,
  });
}

/**
 * The review fixture with every content review flag on and a completed
 * implementer handoff (not an implement_small one) with an open lane.
 */
export function setupContentReview(
  cleanup: (() => void)[],
  opts: ReviewServicesOptions & { flags?: ContentFlags; implementer?: SeedImplementer } = {},
): ContentFixture {
  const fixture = setupReviewServices(cleanup, opts);
  setFlags(fixture, opts.flags);
  seedImplementer(fixture.services, {
    handoffId: CONTENT_IMPLEMENTER,
    laneId: CONTENT_LANE,
    taskType: "plan_refine",
    ...opts.implementer,
  });
  const workspace = join(fixture.repo, "attempt-workspace");
  mkdirSync(workspace);
  return { ...fixture, workspace: realpathSync(workspace) };
}

/** Writes the files into the workspace and stores a manifest listing each of them. */
export function storeContent(
  fixture: ContentFixture,
  files: Record<string, string | Buffer>,
  handoffId = CONTENT_IMPLEMENTER,
): void {
  const entries: ArtifactManifestEntry[] = Object.entries(files).map(([path, body]) => {
    const full = join(fixture.workspace, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
    return {
      path,
      kind: "file",
      bytes: Buffer.byteLength(body),
      sha256: sha256(body),
      media_type: "text/plain",
      declared_type: null,
      produced_by_step: null,
      source: "workspace",
    };
  });
  writeStoredManifest(fixture.services.storageRoot, {
    manifest: {
      schema: "penumbra.artifact-manifest/v1",
      handoff_id: handoffId,
      attribution: null,
      workspace_ref: { kind: "git", id: `agent/${handoffId}`, head_rev: "0".repeat(40) },
      attempt_outcome: "completed",
      emitted_at: fixture.services.clock().toISOString(),
      manifest_digest: manifestDigest(entries),
      entries,
      truncated: false,
      excluded: [],
    },
    workspace_root: fixture.workspace,
  });
}

export function contentBody(
  digest: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    implementer_handoff: CONTENT_IMPLEMENTER,
    target: { kind: "content", sha256: digest },
    ...extra,
  };
}
