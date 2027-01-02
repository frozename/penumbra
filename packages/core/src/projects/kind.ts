import { z } from "zod";

// A project's context kind. `git` is the default: an entry without `kind` is
// a git checkout and behaves exactly as before. `directory` is a host
// directory treated as read-only input; `scratch` has no source at all.
export const ProjectKindSchema = z.enum(["git", "directory", "scratch"]);
export type ProjectKind = z.infer<typeof ProjectKindSchema>;

export function kindOf(entry: { kind?: ProjectKind } | undefined): ProjectKind {
  return entry?.kind ?? "git";
}

type NonGitKind = Exclude<ProjectKind, "git">;

// A type guard: on a kind-discriminated union (ProjectEntry) the false branch
// is the git member, whose root_path is a string.
export function isNonGit<T extends { kind?: ProjectKind }>(
  entry: T | undefined,
): entry is T & { kind: NonGitKind } {
  return kindOf(entry) !== "git";
}
