import { hooklessGitArgv } from "@penumbra/core/worktree/git-hooks";
import { gcWorktreeRemovalBlocker } from "@penumbra/core/worktree/teardown-safety";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

import type { WorktreeGcSkipReason } from "./worktree-gc.js";

const execFileAsync = promisify(execFile);

// Every git probe on the GC path is bounded: a wedged git process must
// surface as a probe_error skip instead of hanging the pass forever.
export const GIT_PROBE_TIMEOUT_MS = 60_000;

// Fail-closed probe failure: every GC safety probe MUST throw this instead
// of returning a verdict when git state cannot be read, so a transient git
// failure can never collapse into "clean" / "no unique commits".
export class GcProbeError extends Error {
  readonly unverifiable: boolean;

  constructor(message: string, opts: { unverifiable?: boolean } = {}) {
    super(message);
    this.name = "GcProbeError";
    this.unverifiable = opts.unverifiable ?? false;
  }
}

export type WorktreeRemovabilityProbe = (
  worktreePath: string,
) => Promise<WorktreeGcSkipReason | null>;

// A gitfile whose gitdir is missing or unparseable is "could not determine",
// never a verdict: every caller treats it as an unverifiable probe failure.
export function assertGitfileGitdirResolves(worktreePath: string): void {
  let raw: string;
  try {
    raw = readFileSync(join(worktreePath, ".git"), "utf8");
  } catch (err) {
    throw new GcProbeError(`cannot read gitfile at ${worktreePath}: ${String(err)}`, {
      unverifiable: true,
    });
  }
  const parsed = /^gitdir:\s*(\S.*)$/i.exec(raw.trim());
  if (parsed?.[1] === undefined) {
    throw new GcProbeError(`unparseable gitfile at ${worktreePath}`, { unverifiable: true });
  }
  const gitDir = resolve(worktreePath, parsed[1]);
  if (!existsSync(gitDir)) {
    throw new GcProbeError(`gitdir ${parsed[1]} is missing for ${worktreePath}`, {
      unverifiable: true,
    });
  }
}

// Runs the same removability classification teardown enforces (registered,
// unlocked, submodule-free) so a dry run never lists a worktree that --apply
// would refuse at teardown time. Any git probe failure throws GcProbeError:
// an unreadable worktree registry is "could not determine", never "removable".
// A path with no `.git` entry is not a checkout — there is nothing git-side
// to verify and the removal failure surfaces in teardown itself.
export async function defaultWorktreeRemovabilityProbe(
  worktreePath: string,
  opts: { timeoutMs?: number } = {},
): Promise<WorktreeGcSkipReason | null> {
  if (!existsSync(worktreePath)) return null;
  let dotGit: ReturnType<typeof lstatSync>;
  try {
    dotGit = lstatSync(join(worktreePath, ".git"));
  } catch {
    return null;
  }
  if (dotGit.isFile()) {
    assertGitfileGitdirResolves(worktreePath);
  }
  const timeoutMs = opts.timeoutMs ?? GIT_PROBE_TIMEOUT_MS;
  let commonDirRaw: string;
  try {
    ({ stdout: commonDirRaw } = await execFileAsync(
      "git",
      hooklessGitArgv(["-C", worktreePath, "rev-parse", "--git-common-dir"]),
      { maxBuffer: 1024 * 1024, timeout: timeoutMs },
    ));
  } catch (err) {
    if (typeof (err as { code?: unknown }).code === "number") {
      // Git ran and rejected the path (pruned admin dir, foreign gitfile):
      // it is not a registered worktree of any repository.
      return "not_registered";
    }
    throw new GcProbeError(
      `git rev-parse --git-common-dir failed for ${worktreePath}: ${String(err)}`,
    );
  }
  const commonDir = commonDirRaw.trim();
  if (commonDir === "") {
    throw new GcProbeError(`git rev-parse --git-common-dir returned no output for ${worktreePath}`);
  }
  const repoRoot = dirname(isAbsolute(commonDir) ? commonDir : resolve(worktreePath, commonDir));
  let porcelain: string;
  try {
    ({ stdout: porcelain } = await execFileAsync(
      "git",
      hooklessGitArgv(["--no-optional-locks", "-C", repoRoot, "worktree", "list", "--porcelain"]),
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
    ));
  } catch (err) {
    throw new GcProbeError(`git worktree list failed for ${worktreePath}: ${String(err)}`);
  }
  return gcWorktreeRemovalBlocker({ repoRoot, wtPath: worktreePath, porcelain });
}
