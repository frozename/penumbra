import type { ProjectNotDispatchableReason } from "@penumbra/api-contract";

import type { ProjectRegistry } from "./registry.js";
import type { ResolvedProjectEntry } from "./schema.js";

import { isNonGit } from "./kind.js";

export type ProjectSource = "projects_yaml" | "registered";

export type ProjectDispatchability =
  | { dispatchable: true }
  | { dispatchable: false; reason: ProjectNotDispatchableReason };

// The daemon's view of every project: projects.yaml plus, later, the enabled
// registered rows. It lists every entry, dispatchable or not; a consumer that
// runs git filters on kind (gitRootOf, isKnownNonGitProject).
export interface ComposedProjectRegistry {
  get(project_id: string): ResolvedProjectEntry | undefined;
  has(project_id: string): boolean;
  list(): ResolvedProjectEntry[];
  source(project_id: string): ProjectSource | undefined;
  dispatchable(project_id: string): ProjectDispatchability | undefined;
  readonly size: number;
}

type EntryLookup = Pick<ProjectRegistry, "get">;

const DISPATCHABLE: ProjectDispatchability = Object.freeze({ dispatchable: true });
const FLAG_OFF: ProjectDispatchability = Object.freeze({
  dispatchable: false,
  reason: "flag_off",
});

// YAML only for now. The non-git setting is fixed at off, so every non-git
// entry reads flag_off and nothing new becomes dispatchable.
export function composeProjectRegistry(yaml: ProjectRegistry | undefined): ComposedProjectRegistry {
  const get = (id: string): ResolvedProjectEntry | undefined => yaml?.get(id);
  return Object.freeze({
    get,
    has: (id: string): boolean => yaml?.has(id) ?? false,
    list: (): ResolvedProjectEntry[] => yaml?.list() ?? [],
    source: (id: string): ProjectSource | undefined =>
      get(id) === undefined ? undefined : "projects_yaml",
    dispatchable: (id: string): ProjectDispatchability | undefined => {
      const entry = get(id);
      if (entry === undefined) return undefined;
      return isNonGit(entry) ? FLAG_OFF : DISPATCHABLE;
    },
    get size(): number {
      return yaml?.size ?? 0;
    },
  });
}

/** The repo root of a git entry; undefined for an unknown or non-git id. */
export function gitRootOf(
  registry: EntryLookup | undefined,
  project_id: string,
): string | undefined {
  const entry = registry?.get(project_id);
  if (entry === undefined || isNonGit(entry)) return undefined;
  return entry.root_path;
}

/** True only when the id is registered and its kind is not git. */
export function isKnownNonGitProject(
  registry: EntryLookup | undefined,
  project_id: string | null | undefined,
): boolean {
  if (!project_id) return false;
  const entry = registry?.get(project_id);
  return entry !== undefined && isNonGit(entry);
}
