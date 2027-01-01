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

export type DispatchRoute = "git" | "workspace";

/** The handoff's workspace context, read non-strictly: null and undefined both mean none. */
export function workspaceContextOf(handoff: NonGitGuardHandoff): unknown {
  const context = handoff.workspace_context;
  return context === null ? undefined : context;
}

// Runs before any cwd, worktree or reconcile step, so a non-git entry is never
// treated as a git root or a shared cwd. A handoff that carries a context takes
// the workspace branch before the registry is read, so it never reaches the
// reload-on-miss path; the context itself is validated on that branch. The
// reload-on-miss happens here, not in the cwd resolver, so a registry loaded
// before the entry appeared cannot resolve a non-git id to its root. An id
// still unknown after the reload fails as the cwd resolver would, without
// reloading a second time.
export async function guardNonGitDispatch(
  handoff: NonGitGuardHandoff,
  registry: NonGitGuardRegistry,
): Promise<DispatchRoute> {
  if (workspaceContextOf(handoff) !== undefined) return "workspace";
  const projectId = handoff.project_id;
  if (!projectId) return "git";
  let entry = registry.get(projectId);
  if (entry === undefined) {
    await registry.reload();
    entry = registry.get(projectId);
  }
  if (entry === undefined) throw new UnknownProjectError(projectId);
  const kind = kindOf(entry);
  if (kind === "git") return "git";
  throw new WorkspaceContextMissingError(projectId, kind);
}
