import type { HandoffRow, HandoffTransitionEvent, Services } from "@penumbra/core";

import {
  ARTIFACT_MANIFEST_EVENT_KIND,
  ARTIFACT_MANIFEST_SCHEMA,
  type ArtifactAttemptOutcome,
  type ArtifactManifestEventMeta,
  type ArtifactManifestV1,
  ArtifactManifestV1Schema,
} from "@penumbra/api-contract";
import { readHandoffAttribution } from "@penumbra/core/attribution";
import { realpath } from "node:fs/promises";

import { EMPTY_EXPORT_SET, manifestDigest } from "./rules.js";
import { collectManifestFiles, type ManifestFiles } from "./scan.js";
import { writeStoredManifest } from "./store.js";
import { attemptPaths, headRevision } from "./workspace.js";

interface Candidate extends ManifestFiles {
  workspaceRoot: string;
  workspaceRef: ArtifactManifestV1["workspace_ref"];
}

export type EmitterServices = Pick<
  Services,
  | "clock"
  | "db"
  | "dispatchEventLog"
  | "handoffReader"
  | "handoffTransitions"
  | "log"
  | "settings"
  | "storageRoot"
  | "worktreeManager"
>;

async function buildCandidate(
  services: EmitterServices,
  row: HandoffRow,
): Promise<Candidate | null> {
  if (row.use_worktree === false) return null;
  // The project id lets the daemon find a worktree a fleet worker created under
  // the project base.
  const handle = services.worktreeManager.getWorktree(row.handoff_id, row.project_id ?? undefined);
  if (handle === null) return null;
  let root: string;
  try {
    root = await realpath(handle.path);
  } catch {
    return null;
  }
  const paths = await attemptPaths(root, row.branch_base);
  if (paths === null) return null;
  const files = await collectManifestFiles(root, paths, EMPTY_EXPORT_SET);
  return {
    ...files,
    workspaceRoot: root,
    workspaceRef: { kind: "git", id: handle.branchName, head_rev: await headRevision(root) },
  };
}

function outcomeOf(row: HandoffRow): ArtifactAttemptOutcome {
  if (row.status === "completed") return "completed";
  return row.cancel_requested_at === null ? "failed" : "cancelled";
}

/**
 * Emits an attempt's manifest when the worker reports the attempt's end. The
 * workspace is read before the report is applied, and the manifest is stored
 * in the same turn as the terminal transition, so a reader that sees the
 * handoff completed, failed or cancelled also finds its manifest. An end the
 * worker did not report (a sweeper, an expiry, a requeue) emits nothing.
 */
export class ArtifactManifestEmitter {
  private readonly pending = new Map<string, Candidate>();

  constructor(private readonly services: EmitterServices) {
    services.handoffTransitions.subscribe((evt) => {
      this.onTransition(evt);
    });
  }

  /** Reads the attempt workspace ahead of a worker's complete or fail report. */
  async prepare(handoffId: string): Promise<void> {
    if (!this.services.settings.artifactManifest) return;
    const row = this.services.handoffReader.get(handoffId);
    if (row?.status !== "dispatched") return;
    try {
      const candidate = await buildCandidate(this.services, row);
      if (candidate !== null) this.pending.set(handoffId, candidate);
    } catch (err) {
      this.services.log.warn(
        { handoff_id: handoffId, err: String(err) },
        "artifact manifest: workspace read failed; no manifest",
      );
    }
  }

  discard(handoffId: string): void {
    this.pending.delete(handoffId);
  }

  private onTransition(evt: HandoffTransitionEvent): void {
    const candidate = this.pending.get(evt.handoff_id);
    if (candidate === undefined) return;
    this.pending.delete(evt.handoff_id);
    if (evt.to_status !== "completed" && evt.to_status !== "failed") return;
    try {
      this.emit(evt.handoff_id, candidate);
    } catch (err) {
      this.services.log.warn(
        { handoff_id: evt.handoff_id, err: String(err) },
        "artifact manifest: emission failed; no manifest",
      );
    }
  }

  private emit(handoffId: string, candidate: Candidate): void {
    const row = this.services.handoffReader.get(handoffId);
    if (row === null) return;
    const manifest = ArtifactManifestV1Schema.parse({
      schema: ARTIFACT_MANIFEST_SCHEMA,
      handoff_id: handoffId,
      attribution: readHandoffAttribution(this.services.db, handoffId),
      workspace_ref: candidate.workspaceRef,
      attempt_outcome: outcomeOf(row),
      emitted_at: this.services.clock().toISOString(),
      manifest_digest: manifestDigest(candidate.entries),
      entries: candidate.entries,
      truncated: candidate.truncated,
      excluded: candidate.excluded,
    } satisfies ArtifactManifestV1);
    const stored = writeStoredManifest(this.services.storageRoot, {
      manifest,
      workspace_root: candidate.workspaceRoot,
    });
    if (!stored) return;
    const meta: ArtifactManifestEventMeta = {
      handoff_id: handoffId,
      manifest_digest: manifest.manifest_digest,
      attempt_outcome: manifest.attempt_outcome,
      entries: manifest.entries.length,
      truncated: manifest.truncated,
    };
    this.services.dispatchEventLog.record({
      handoff_id: handoffId,
      source: "daemon",
      kind: ARTIFACT_MANIFEST_EVENT_KIND,
      ts: manifest.emitted_at,
      meta,
    });
  }
}

const emitters = new WeakMap<EmitterServices, ArtifactManifestEmitter>();

export function artifactManifestEmitter(services: EmitterServices): ArtifactManifestEmitter {
  let emitter = emitters.get(services);
  if (emitter === undefined) {
    emitter = new ArtifactManifestEmitter(services);
    emitters.set(services, emitter);
  }
  return emitter;
}

/** Runs a worker's complete or fail report with the attempt's manifest emitted at its end. */
export async function withArtifactManifest(
  services: EmitterServices,
  handoffId: string,
  report: () => Promise<Response>,
): Promise<Response> {
  if (!services.settings.artifactManifest) return await report();
  const emitter = artifactManifestEmitter(services);
  await emitter.prepare(handoffId);
  try {
    return await report();
  } finally {
    emitter.discard(handoffId);
  }
}
