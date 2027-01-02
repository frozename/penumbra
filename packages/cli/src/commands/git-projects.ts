import { loadProjectRegistry, type ProjectEntry } from "@penumbra/core";
import { gitRootOf } from "@penumbra/core/projects/composed-registry";

type EntryLookup = { get(project_id: string): ProjectEntry | undefined };

// A non-git entry has no checkout and no -worktrees base, so CLI git code
// must never see it: these lookups treat it like an unregistered id.
export function gitProjectEntries<T extends ProjectEntry>(
  registry: EntryLookup & { list(): T[] },
): (T & { root_path: string })[] {
  return registry
    .list()
    .filter(
      (entry): entry is T & { root_path: string } =>
        gitRootOf(registry, entry.project_id) !== undefined,
    );
}

export function gitProjectRoot(
  project_id: string,
  registry: EntryLookup = loadProjectRegistry(),
): string | undefined {
  return gitRootOf(registry, project_id);
}
