import { hooklessGitEnv } from "@penumbra/core/worktree/git-hooks";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);
const BRANCH_PROBE_TIMEOUT_MS = 5_000;

export type BranchProbeRunner = (
  args: readonly string[],
  opts: { timeout: number },
) => Promise<unknown>;

const defaultRunGit: BranchProbeRunner = async (args, opts) =>
  await execFile("git", [...args], { ...opts, env: hooklessGitEnv() });

async function gitBranchExists(
  runGit: BranchProbeRunner,
  repoRoot: string,
  branchName: string,
): Promise<boolean> {
  try {
    await runGit(["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
      timeout: BRANCH_PROBE_TIMEOUT_MS,
    });
    return true;
  } catch {
    // Failed, timed out or not a repo all count as free: WorktreeManager
    // re-checks and suffixes at creation, so this precheck is best-effort.
    return false;
  }
}

export async function availableBranchNameBestEffort(
  repoRoot: string | undefined,
  requestedName: string,
  runGit: BranchProbeRunner = defaultRunGit,
): Promise<string> {
  if (repoRoot === undefined) return requestedName;
  if (!(await gitBranchExists(runGit, repoRoot, requestedName))) return requestedName;
  for (let suffix = 2; suffix <= 99; suffix += 1) {
    const candidate = `${requestedName}-${String(suffix)}`;
    if (!(await gitBranchExists(runGit, repoRoot, candidate))) return candidate;
  }
  throw new Error(`branch_name_collision_exhausted: ${requestedName}`);
}

export type BranchPresence = "present" | "absent" | "unknown";

/**
 * WP-016: whether a branch exists in the daemon's checkout. Only git's own
 * "no such ref" exit (1) counts as absent; any other failure is unknown,
 * because the worker that builds the worktree may see a different checkout.
 */
export async function probeBranch(
  repoRoot: string | undefined,
  branchName: string,
  runGit: BranchProbeRunner = defaultRunGit,
): Promise<BranchPresence> {
  if (repoRoot === undefined) return "unknown";
  try {
    await runGit(["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
      timeout: BRANCH_PROBE_TIMEOUT_MS,
    });
    return "present";
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === 1 ? "absent" : "unknown";
  }
}
