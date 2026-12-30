import { hooklessGitEnv } from "@penumbra/core/worktree/git-hooks";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const SAFE_REF = /^[\w.][\w./+@-]{0,199}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PINNED = ["-c", "core.fsmonitor=false", "-c", "core.quotePath=true"];
// Penumbra's own per-worktree scratch and the mirrored dependency trees are
// never attempt output.
const PATHSPEC = [
  "--",
  ".",
  ":(exclude).test-storage",
  ":(exclude)node_modules",
  ":(exclude)packages/*/node_modules",
];

async function git(root: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFile("git", [...PINNED, "-C", root, ...args], {
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      env: { ...hooklessGitEnv(), GIT_OPTIONAL_LOCKS: "0" },
    });
    return stdout;
  } catch {
    return null;
  }
}

async function commitOf(root: string, ref: string): Promise<string | null> {
  const out = await git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const sha = out?.trim() ?? "";
  return OBJECT_ID.test(sha) ? sha : null;
}

/** The workspace's HEAD commit, or null when it has none. */
export async function headRevision(root: string): Promise<string | null> {
  return await commitOf(root, "HEAD");
}

function isSafeRef(ref: string): boolean {
  return SAFE_REF.test(ref) && !ref.includes("..") && ref !== "HEAD" && ref !== "@";
}

/**
 * Where the attempt's own changes start: the merge base of HEAD with the
 * branch the attempt was started from (its branch_base, else main), or HEAD
 * itself when neither resolves.
 */
async function attemptBase(
  root: string,
  branchBase: string | null | undefined,
): Promise<string | null> {
  const head = await headRevision(root);
  if (head === null) return null;
  const refs = [branchBase, "main"].filter(
    (ref): ref is string => typeof ref === "string" && isSafeRef(ref),
  );
  for (const ref of refs) {
    const base = await commitOf(root, ref);
    if (base === null) continue;
    const mergeBase = (await git(root, ["merge-base", base, head]))?.trim() ?? "";
    if (OBJECT_ID.test(mergeBase)) return mergeBase;
  }
  return head;
}

function nulSeparated(out: string): string[] {
  return out.split("\0").filter((path) => path !== "");
}

/**
 * The files the attempt wrote or changed in its worktree: paths that differ
 * from the attempt's base (committed, staged or not, deletions left out) and
 * untracked files that are not ignored. Null when Git cannot list them.
 */
export async function attemptPaths(
  root: string,
  branchBase: string | null | undefined,
): Promise<string[] | null> {
  const base = await attemptBase(root, branchBase);
  const changed =
    base === null
      ? ""
      : await git(root, [
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          "--no-relative",
          "--no-ext-diff",
          "--diff-filter=d",
          base,
          ...PATHSPEC,
        ]);
  const untracked = await git(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    ...PATHSPEC,
  ]);
  if (changed === null || untracked === null) return null;
  return [...nulSeparated(changed), ...nulSeparated(untracked)];
}
