import { z } from "zod";

// A project's context kind. `git` is the default: an entry without `kind` is
// a git checkout and behaves exactly as before. `directory` is a host
// directory treated as read-only input; `scratch` has no source at all.
export const ProjectKindSchema = z.enum(["git", "directory", "scratch"]);
export type ProjectKind = z.infer<typeof ProjectKindSchema>;

export function kindOf(entry: { kind?: ProjectKind } | undefined): ProjectKind {
  return entry?.kind ?? "git";
}

export function isNonGit(entry: { kind?: ProjectKind } | undefined): boolean {
  return kindOf(entry) !== "git";
}
