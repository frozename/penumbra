import { type WorkspaceContext, WorkspaceContextSchema } from "@penumbra/api-contract";

// The non-git workspace context (schema 51, docs/non-git-project-contexts.md 3.2).
// workspace_context_json holds the validated WorkspaceContext the daemon built at
// handoff creation. It stays NULL on every git handoff and on every row written
// before the column existed; nothing is backfilled.
export const WORKSPACE_CONTEXT_ADDITIVE_COLUMNS: [string, string][] = [
  ["workspace_context_json", "TEXT"],
];

/**
 * NULL reads as "no context" (a git handoff). A stored value that does not parse
 * throws: reading it as NULL would send a non-git handoff down the git path.
 */
export function parseStoredWorkspaceContext(
  handoffId: string,
  json: string | null | undefined,
): WorkspaceContext | null {
  if (json === null || json === undefined) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    throw new Error(`handoff ${handoffId}: workspace_context_json is not valid JSON`);
  }
  const parsed = WorkspaceContextSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error(`handoff ${handoffId}: workspace_context_json fails the schema`);
  }
  return parsed.data;
}
