import {
  type ProjectErrorCode,
  RegistryProjectIdSchema,
  type WorkspaceContext,
  WorkspaceContextSchema,
} from "@penumbra/api-contract";
import { constants as fsConstants } from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

// Validation, layout and volume checks for a non-git dispatch
// (docs/non-git-project-contexts.md section 6.1, steps 1 and 2).

export type WorkspaceFailureCode = Extract<
  ProjectErrorCode,
  | "workspace_context_missing"
  | "workspace_root_mismatch"
  | "workspace_source_changed"
  | "workspace_root_unavailable"
  | "workspace_disk_full"
>;

// No contract code fits a context that parsed but whose layout was refused, so it shares
// workspace_context_missing with a context that failed the schema, and `reason` tells the two apart.
export type WorkspaceFailureReason = "invalid_context" | "layout_refused";

export type WorkspaceCheckFailure = {
  ok: false;
  code: WorkspaceFailureCode;
  message: string;
  reason?: WorkspaceFailureReason;
};

export interface WorkspaceLayout {
  root: string;
  attempt: number;
  handoffDir: string;
  attemptDir: string;
  stateDir: string;
}

export type WorkspaceValidation =
  | { ok: true; context: WorkspaceContext; layout: WorkspaceLayout }
  | WorkspaceCheckFailure;

export const WORKSPACE_DISK_MARGIN_BYTES = 1024 ** 3;

// Handoff ids are daemon-minted; this only guards the path segment.
const HANDOFF_ID_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function fail(
  code: WorkspaceFailureCode,
  message: string,
  reason?: WorkspaceFailureReason,
): WorkspaceCheckFailure {
  return { ok: false, code, message, ...(reason === undefined ? {} : { reason }) };
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** The fixed layout under the workspaces root. Throws on a segment that could leave it. */
export function workspaceLayout(
  root: string,
  projectId: string,
  handoffId: string,
  attempt: number,
): WorkspaceLayout {
  if (!RegistryProjectIdSchema.safeParse(projectId).success) {
    throw new RangeError("workspace layout: unsafe project id");
  }
  if (!HANDOFF_ID_SEGMENT.test(handoffId)) {
    throw new RangeError("workspace layout: unsafe handoff id");
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new RangeError("workspace layout: attempt must be a positive integer");
  }
  const handoffDir = path.join(root, projectId, handoffId);
  const layout = {
    root,
    attempt,
    handoffDir,
    attemptDir: path.join(handoffDir, `attempt-${String(attempt)}`),
    stateDir: path.join(handoffDir, `state-${String(attempt)}`),
  };
  if (![layout.handoffDir, layout.attemptDir, layout.stateDir].every((p) => isInside(root, p))) {
    throw new RangeError("workspace layout: path leaves the workspaces root");
  }
  return layout;
}

async function resolveWorkerRoot(
  workerRoot: string | undefined,
): Promise<{ ok: true; root: string } | WorkspaceCheckFailure> {
  if (workerRoot === undefined || workerRoot === "") {
    return fail("workspace_root_unavailable", "PENUMBRA_WORKSPACES_ROOT is not set");
  }
  try {
    const root = await fsp.realpath(workerRoot);
    if (!(await fsp.stat(root)).isDirectory()) {
      return fail("workspace_root_unavailable", "the workspaces root is not a directory");
    }
    await fsp.access(root, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
    return { ok: true, root };
  } catch {
    return fail("workspace_root_unavailable", "the workspaces root is missing or unreadable");
  }
}

async function checkSource(sourceRoot: string): Promise<WorkspaceCheckFailure | null> {
  try {
    if ((await fsp.realpath(sourceRoot)) !== sourceRoot) {
      return fail("workspace_source_changed", "the source no longer resolves to its stored path");
    }
    if (!(await fsp.stat(sourceRoot)).isDirectory()) {
      return fail("workspace_source_changed", "the source is no longer a directory");
    }
    return null;
  } catch {
    return fail("workspace_source_changed", "the source is missing or unreadable");
  }
}

export interface ValidateWorkspaceContextInput {
  /** The stored context from the claimed handoff row. */
  context: unknown;
  /** The worker's own PENUMBRA_WORKSPACES_ROOT. */
  workerRoot: string | undefined;
  handoffId: string;
  /**
   * The attempt being run, at least 1: the row's pre-claim `dispatch_attempts` plus one, since
   * the claim increments it. Never a number or path from the payload.
   */
  dispatchAttempts: number;
}

export async function validateWorkspaceContext(
  input: ValidateWorkspaceContextInput,
): Promise<WorkspaceValidation> {
  const parsed = WorkspaceContextSchema.safeParse(input.context);
  if (!parsed.success) {
    return fail(
      "workspace_context_missing",
      "the handoff carries no valid workspace context",
      "invalid_context",
    );
  }
  const context = parsed.data;
  const resolved = await resolveWorkerRoot(input.workerRoot);
  if (!resolved.ok) return resolved;
  if (context.workspaces_root !== resolved.root) {
    return fail("workspace_root_mismatch", "the context names a different workspaces root");
  }
  if (context.kind === "directory" && context.source_root !== null) {
    const changed = await checkSource(context.source_root);
    if (changed) return changed;
  }
  let layout: WorkspaceLayout;
  try {
    layout = workspaceLayout(
      resolved.root,
      context.project_id,
      input.handoffId,
      input.dispatchAttempts,
    );
  } catch (err) {
    return fail(
      "workspace_context_missing",
      `the workspace layout was refused (${(err as Error).message})`,
      "layout_refused",
    );
  }
  return { ok: true, context, layout };
}

export interface VolumeDeps {
  statfs: (p: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
}

const defaultVolumeDeps: VolumeDeps = { statfs: (p) => fsp.statfs(p) };

/** Free space on the root's volume must cover the seed plus a 1 GiB margin. */
export async function checkWorkspaceVolume(
  root: string,
  seedBytes: number,
  deps: VolumeDeps = defaultVolumeDeps,
): Promise<{ ok: true } | WorkspaceCheckFailure> {
  let free: number;
  try {
    const stats = await deps.statfs(root);
    free = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return fail("workspace_root_unavailable", "the workspaces root volume cannot be read");
  }
  if (free < seedBytes + WORKSPACE_DISK_MARGIN_BYTES) {
    return fail("workspace_disk_full", "not enough free space for the seed and its margin");
  }
  return { ok: true };
}
