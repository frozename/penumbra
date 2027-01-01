import { kindOf, type ProjectKind } from "@penumbra/core/projects/kind";

import { UnknownProjectError } from "./project-cwd.js";

export interface NonGitGuardRegistry {
  get(project_id: string): { kind?: ProjectKind } | undefined;
  reload(): Promise<unknown>;
}

export interface NonGitGuardHandoff {
  project_id?: string | null;
  workspace_context?: unknown;
}

export class WorkspaceContextMissingError extends Error {
  readonly code = "workspace_context_missing" as const;

  constructor(
    public readonly project_id: string,
    public readonly kind: ProjectKind,
  ) {
    super(
      `workspace_context_missing: project ${project_id} is kind ${kind} and the handoff carries no workspace context`,
    );
    this.name = "WorkspaceContextMissingError";
  }
}

export class WorkspaceContextUnsupportedError extends Error {
  readonly code = "project_kind_unsupported" as const;

  constructor(
    public readonly project_id: string,
    public readonly kind: ProjectKind,
  ) {
    super(
      `project_kind_unsupported: project ${project_id} is kind ${kind} and this worker cannot run a workspace context`,
    );
    this.name = "WorkspaceContextUnsupportedError";
  }
}

// Runs before any cwd, worktree or reconcile step, so a non-git entry is never
// treated as a git root or a shared cwd. The reload-on-miss happens here, not
// in the cwd resolver, so a registry loaded before the entry appeared cannot
// resolve a non-git id to its root. An id still unknown after the reload fails
// as the cwd resolver would, without reloading a second time.
export async function guardNonGitDispatch(
  handoff: NonGitGuardHandoff,
  registry: NonGitGuardRegistry,
): Promise<void> {
  const projectId = handoff.project_id;
  if (!projectId) return;
  let entry = registry.get(projectId);
  if (entry === undefined) {
    await registry.reload();
    entry = registry.get(projectId);
  }
  if (entry === undefined) throw new UnknownProjectError(projectId);
  const kind = kindOf(entry);
  if (kind === "git") return;
  if (handoff.workspace_context === undefined || handoff.workspace_context === null) {
    throw new WorkspaceContextMissingError(projectId, kind);
  }
  throw new WorkspaceContextUnsupportedError(projectId, kind);
}
