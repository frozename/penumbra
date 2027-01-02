import type { ProjectNotDispatchableReason } from "@penumbra/api-contract";

import type { ProjectRegistry } from "./registry.js";
import type { ResolvedProjectEntry } from "./schema.js";

import { isNonGit } from "./kind.js";
import {
  checkRegistrationPath,
  type RegistrationPathContext,
  type RegistrationPathRefusalCode,
} from "./registration-checks.js";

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
  /** YAML directory entries whose root failed the path checks, in file order. */
  pathRefusals(): readonly ProjectPathRefusal[];
  readonly size: number;
}

export interface ProjectPathRefusal {
  project_id: string;
  code: RegistrationPathRefusalCode;
  message: string;
}

export interface ComposeOptions {
  /** The daemon's own paths. When set, YAML directory entries are checked. */
  pathChecks?: Omit<RegistrationPathContext, "projects">;
}

type EntryLookup = Pick<ProjectRegistry, "get">;

const DISPATCHABLE: ProjectDispatchability = Object.freeze({ dispatchable: true });
const FLAG_OFF: ProjectDispatchability = Object.freeze({
  dispatchable: false,
  reason: "flag_off",
});
const ROOT_UNAVAILABLE: ProjectDispatchability = Object.freeze({
  dispatchable: false,
  reason: "root_unavailable",
});

// An operator-written entry is checked against every rule except the
// registration roots, which only bound what the API may point at (D5). A
// failing entry stays loaded and known, so it is never dropped to a checkout.
function yamlPathRefusals(
  entries: readonly ResolvedProjectEntry[],
  pathChecks: ComposeOptions["pathChecks"],
): ProjectPathRefusal[] {
  if (pathChecks === undefined) return [];
  const ctx: RegistrationPathContext = {
    ...pathChecks,
    // A scratch entry has no root, so it has nothing to overlap.
    projects: entries.flatMap((e) =>
      e.root_path === undefined ? [] : [{ project_id: e.project_id, root_path: e.root_path }],
    ),
  };
  return entries.flatMap((e) => {
    if (e.kind !== "directory") return [];
    const result = checkRegistrationPath(e.root_path, ctx, {
      self_project_id: e.project_id,
      requireRegistrationRoot: false,
    });
    return result.ok
      ? []
      : [{ project_id: e.project_id, code: result.code, message: result.message }];
  });
}

// YAML only for now. The non-git setting is fixed at off, so every non-git
// entry reads flag_off and nothing new becomes dispatchable. A root refusal
// outlasts the flag, so it is reported ahead of flag_off.
export function composeProjectRegistry(
  yaml: ProjectRegistry | undefined,
  options: ComposeOptions = {},
): ComposedProjectRegistry {
  const get = (id: string): ResolvedProjectEntry | undefined => yaml?.get(id);
  // Computed on first use, and never without pathChecks: guards compose a
  // registry per lookup and must not list (or stat) every entry to do so.
  let checked: { refusals: ProjectPathRefusal[]; refused: Set<string> } | undefined;
  const pathState = (): { refusals: ProjectPathRefusal[]; refused: Set<string> } => {
    if (checked !== undefined) return checked;
    const refusals =
      options.pathChecks === undefined
        ? []
        : yamlPathRefusals(yaml?.list() ?? [], options.pathChecks);
    checked = { refusals, refused: new Set(refusals.map((r) => r.project_id)) };
    return checked;
  };
  return Object.freeze({
    get,
    has: (id: string): boolean => yaml?.has(id) ?? false,
    list: (): ResolvedProjectEntry[] => yaml?.list() ?? [],
    source: (id: string): ProjectSource | undefined =>
      get(id) === undefined ? undefined : "projects_yaml",
    dispatchable: (id: string): ProjectDispatchability | undefined => {
      const entry = get(id);
      if (entry === undefined) return undefined;
      if (pathState().refused.has(id)) return ROOT_UNAVAILABLE;
      return isNonGit(entry) ? FLAG_OFF : DISPATCHABLE;
    },
    pathRefusals: (): readonly ProjectPathRefusal[] => pathState().refusals,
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
