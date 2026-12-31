import type { HandoffRow, Services } from "@penumbra/core";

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
 * Emits an attempt's manifest after the worker's report of the attempt's end
 * has been applied. The report is answered exactly as without the manifest;
 * the workspace is scanned afterwards, off the report's path, and the manifest
 * is stored when the scan ends. Until then the routes answer no_manifest. An
 * end the worker did not report (a sweeper, an expiry, a requeue) emits nothing.
 */
export class ArtifactManifestEmitter {
  /** Reports in progress: handoff id → whether this report ended the attempt. */
  private readonly watched = new Map<string, boolean>();
  private readonly inflight = new Set<Promise<void>>();

  constructor(private readonly services: EmitterServices) {
    services.handoffTransitions.subscribe((evt) => {
      if (!this.watched.has(evt.handoff_id)) return;
      if (evt.to_status === "completed" || evt.to_status === "failed") {
        this.watched.set(evt.handoff_id, true);
      }
    });
  }

  /** Watches a complete or fail report for the terminal transition it applies. */
  watch(handoffId: string): boolean {
    if (!this.services.settings.artifactManifest) return false;
    if (this.services.handoffReader.get(handoffId)?.status !== "dispatched") return false;
    this.watched.set(handoffId, false);
    return true;
  }

  /** Ends the watch; starts the emission when the report ended the attempt. */
  release(handoffId: string): void {
    const ended = this.watched.get(handoffId) === true;
    this.watched.delete(handoffId);
    if (!ended) return;
    const row = this.services.handoffReader.get(handoffId);
    if (row === null) return;
    const outcome = outcomeOf(row);
    const run = this.emit(row, outcome).catch((err: unknown) => {
      this.services.log.warn(
        { handoff_id: handoffId, err: String(err) },
        "artifact manifest: emission failed; no manifest",
      );
    });
    this.inflight.add(run);
    void run.finally(() => this.inflight.delete(run));
  }

  /** Resolves once every emission started so far has been stored or dropped. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all(this.inflight);
  }

  private async emit(row: HandoffRow, outcome: ArtifactAttemptOutcome): Promise<void> {
    const handoffId = row.handoff_id;
    const candidate = await buildCandidate(this.services, row);
    if (candidate === null) return;
    const manifest = ArtifactManifestV1Schema.parse({
      schema: ARTIFACT_MANIFEST_SCHEMA,
      handoff_id: handoffId,
      attribution: readHandoffAttribution(this.services.db, handoffId),
      workspace_ref: candidate.workspaceRef,
      attempt_outcome: outcome,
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

/**
 * Runs a worker's complete or fail report, then starts the attempt's manifest
 * emission when the report ended the attempt. The response is not held for it.
 */
export async function withArtifactManifest(
  services: EmitterServices,
  handoffId: string,
  report: () => Promise<Response>,
): Promise<Response> {
  if (!services.settings.artifactManifest) return await report();
  const emitter = artifactManifestEmitter(services);
  if (!emitter.watch(handoffId)) return await report();
  try {
    return await report();
  } finally {
    emitter.release(handoffId);
  }
}
