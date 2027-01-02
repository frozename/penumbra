import { z } from "zod";

import { PACKAGE_MANAGERS } from "../worktree/install-command.js";
import { isNonGit, kindOf, ProjectKindSchema } from "./kind.js";

export const GithubRemoteSchema = z.object({
  kind: z.literal("github"),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
});

export const RemoteSchema = z.discriminatedUnion("kind", [GithubRemoteSchema]);

export const ReconcileModeSchema = z.enum(["off", "git-only", "full"]);
export type ReconcileMode = z.infer<typeof ReconcileModeSchema>;

export const PackageManagerSchema = z.enum(PACKAGE_MANAGERS);

// A verify command runs without a shell: it is split on single spaces into an
// argv. Quotes, pipes, redirects, `&&` and VAR=value prefixes are rejected so
// nobody writes one that only a shell would understand. `=` is allowed after
// the first word, for --flag=value arguments.
const VERIFY_FIRST_WORD = "[A-Za-z0-9_@%+:,./-]+";
const VERIFY_WORD = "[A-Za-z0-9_@%+:,./=-]+";
export const VerifyCommandSchema = z
  .string()
  .regex(
    new RegExp(`^${VERIFY_FIRST_WORD}( ${VERIFY_WORD})*$`),
    "verify command must be plain words separated by single spaces (it runs without a shell)",
  );

export const VerifyCommandsSchema = z.strictObject({
  typecheck: z.array(VerifyCommandSchema).min(1),
  tests: z.array(VerifyCommandSchema).min(1),
});
export type VerifyCommands = z.infer<typeof VerifyCommandsSchema>;

const ProjectEntryObjectSchema = z.object({
  project_id: z
    .string()
    .min(1)
    .regex(/^[a-z][a-z0-9_-]*$/, "invalid project_id"),
  // Unset means git.
  kind: ProjectKindSchema.optional(),
  // Required for git and directory, absent for scratch (checkKindRules).
  root_path: z.string().min(1).optional(),
  gh_repo: z
    .string()
    .min(1)
    .regex(/^[^/\s]+\/[^/\s]+$/, "gh_repo must be owner/name")
    .optional(),
  remote: RemoteSchema.optional(),
  dreaming: z
    .object({
      allowed_domains: z.array(z.string()).optional(),
      research_provider: z.enum(["firecrawl", "webfetch", "off"]).optional(),
    })
    .optional(),
  reconcile: ReconcileModeSchema.optional(),
  post_implementation_reviewer: z.string().trim().min(1).max(200).optional(),
  // #233: per-project override of the worker's reconcilerAutoRebase; unset uses the global flag.
  auto_rebase: z.boolean().optional(),
  // Isolated-install worktrees install with this instead of detecting the lockfile.
  package_manager: PackageManagerSchema.optional(),
  // The project's own gate: the reconciler runs these in the worktree in place
  // of its bun typecheck and bun test stages.
  verify: VerifyCommandsSchema.optional(),
});

type ParsedProjectEntry = z.infer<typeof ProjectEntryObjectSchema>;

const GIT_ONLY_KEYS = ["gh_repo", "remote", "auto_rebase", "package_manager"] as const;

type Fail = (path: string, message: string) => void;

function checkRootPath(entry: ParsedProjectEntry, fail: Fail): void {
  const kind = kindOf(entry);
  if (kind === "scratch") {
    if (entry.root_path !== undefined)
      fail("root_path", `root_path is not allowed for kind ${kind}`);
  } else if (entry.root_path === undefined) {
    fail("root_path", `root_path is required for kind ${kind}`);
  }
}

function checkNonGitKeys(entry: ParsedProjectEntry, fail: Fail): void {
  const kind = kindOf(entry);
  if (entry.reconcile === "git-only") {
    fail("reconcile", `reconcile git-only is not allowed for kind ${kind} (use off or full)`);
  }
  if (entry.reconcile === "full" && !entry.verify) {
    fail("verify", `reconcile full for kind ${kind} requires verify`);
  }
  if (entry.verify && entry.reconcile === undefined) {
    fail("reconcile", `verify for kind ${kind} requires an explicit reconcile`);
  }
  for (const key of GIT_ONLY_KEYS) {
    if (entry[key] !== undefined) fail(key, `${key} is not allowed for kind ${kind}`);
  }
}

// Rules per kind. A git entry (kind unset or `git`) only needs its root_path,
// so every kind-less entry validates exactly as before. A non-git entry takes
// reconcile off or full, must pair full with verify and verify with an explicit
// reconcile, and may not declare the git-only keys.
function checkKindRules(entry: ParsedProjectEntry, ctx: z.RefinementCtx): void {
  const fail: Fail = (path, message) => {
    ctx.addIssue({ code: "custom", path: [path], message });
  };
  checkRootPath(entry, fail);
  if (isNonGit(entry)) checkNonGitKeys(entry, fail);
}

export const ProjectEntrySchema = ProjectEntryObjectSchema.superRefine(checkKindRules);

type EntryFields = Omit<ParsedProjectEntry, "kind" | "root_path">;
export type GitProjectEntry = EntryFields & { kind?: "git"; root_path: string };
export type DirectoryProjectEntry = EntryFields & { kind: "directory"; root_path: string };
export type ScratchProjectEntry = EntryFields & { kind: "scratch"; root_path?: undefined };

// The registry's view of an entry: only a scratch entry lacks a root_path, so
// narrowing on kind (or isNonGit) yields a root_path string for the rest.
export type ProjectEntry = GitProjectEntry | DirectoryProjectEntry | ScratchProjectEntry;

// checkKindRules already enforces the pairing; this narrows the parsed type.
function isProjectEntry(entry: ParsedProjectEntry): entry is ProjectEntry {
  return (kindOf(entry) === "scratch") === (entry.root_path === undefined);
}

export const ProjectRegistryFileSchema = z.object({
  projects: z.array(
    ProjectEntrySchema.refine(isProjectEntry, {
      path: ["root_path"],
      message: "root_path does not match the entry's kind",
      // checkKindRules has already reported the mismatch; do not repeat it.
      when: (payload) => payload.issues.length === 0,
    }),
  ),
});

export type ResolvedProjectEntry = ProjectEntry & { canonical_root_path?: string };

export function getGithubRepo(entry: ProjectEntry | undefined): string | undefined {
  if (!entry) return undefined;
  if (entry.remote?.kind === "github") return entry.remote.repo;
  return entry.gh_repo;
}

export function reconcileModeOf(
  entry: Pick<ProjectEntry, "reconcile" | "verify"> | undefined,
): ReconcileMode {
  return entry?.reconcile ?? (entry?.verify ? "full" : "git-only");
}

export interface VerifyArgv {
  typecheck: [string, ...string[]][];
  tests: [string, ...string[]][];
}

// Unset means the reconciler's built-in bun typecheck and bun test stages.
export function verifyArgvOf(
  entry: Pick<ProjectEntry, "verify"> | undefined,
): VerifyArgv | undefined {
  const verify = entry?.verify;
  if (!verify) return undefined;
  const toArgv = (command: string): [string, ...string[]] =>
    command.split(" ") as [string, ...string[]];
  return { typecheck: verify.typecheck.map(toArgv), tests: verify.tests.map(toArgv) };
}
