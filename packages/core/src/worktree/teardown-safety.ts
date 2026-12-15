import * as fs from "node:fs";
import * as path from "node:path";

// Discovery gate for fleet worktrees: `.git` must be a gitfile — a `.git`
// directory means a full clone, which is never a fleet worktree even when
// named like one. When the gitdir target exists on disk it must live in the
// owning repo's `.git/worktrees/<name>` layout: a gitfile pointing at any
// other real gitdir is a foreign or standalone checkout. A gitdir that does
// not exist at all cannot be verified here; teardown's own removability
// checks fail closed on those instead.
export function isLinkedFleetWorktreeGitDir(wtPath: string): boolean {
  let dotGit: fs.Stats;
  try {
    dotGit = fs.lstatSync(path.join(wtPath, ".git"));
  } catch {
    return false;
  }
  if (!dotGit.isFile()) return false;
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(wtPath, ".git"), "utf8").trim();
  } catch {
    return false;
  }
  const parsed = /^gitdir:\s*(\S.*)$/i.exec(raw)?.[1];
  if (parsed === undefined) return false;
  const gitDir = path.isAbsolute(parsed) ? parsed : path.resolve(wtPath, parsed);
  if (!fs.existsSync(gitDir)) return true;
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
  return gitDir.includes(marker) || gitDir.endsWith(`${path.sep}.git${path.sep}worktrees`);
}

// Only branches carrying the handoff naming scheme for this handoff id are
// ever deleted: `agent/<handoffId>` (legacy), `<type>/<slug>_<shortid>`, or
// the daemon's collision-suffixed `<type>/<slug>_<shortid>-N`, where shortid
// is the first 8 hex chars of the id. Human-created branches never match and
// survive teardown.
export function branchMatchesHandoffNaming(branchName: string, handoffId: string): boolean {
  if (branchName === `agent/${handoffId}`) return true;
  const shortId = handoffId
    .replaceAll(/[^0-9a-f]/gi, "")
    .toLowerCase()
    .slice(0, 8);
  if (shortId.length < 8) return false;
  const suffix = `_${shortId}`;
  // Daemon branch creation appends `-N` when the base name collides; strip
  // at most one trailing numeric suffix before the naming check.
  const base = branchName.replace(/-\d+$/, "");
  if (!base.endsWith(suffix)) return false;
  const slash = base.indexOf("/");
  if (slash <= 0) return false;
  return /^[a-z][a-z0-9-]*$/.test(base.slice(0, slash));
}

export function sameExistingPath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

// The reason a non-force GC removal would be refused: git does not register
// the path as a worktree, the worktree is locked, or the repo/worktree
// declares submodules.
export type GcWorktreeRemovalBlocker = "locked" | "not_registered" | "submodules";

// Pure classification behind assertGcWorktreeRemovable: returns the blocker
// or null when the worktree is safely removable. Shared so GC can run the
// same check during classification instead of discovering the refusal only
// at teardown time.
export function gcWorktreeRemovalBlocker(opts: {
  repoRoot: string;
  wtPath: string;
  porcelain: string;
}): GcWorktreeRemovalBlocker | null {
  const { repoRoot, wtPath, porcelain } = opts;
  let block: string | undefined;
  for (const candidate of porcelain.split("\n\n")) {
    const parsed = /^worktree (.+)$/m.exec(candidate)?.[1];
    if (parsed !== undefined && sameExistingPath(parsed, wtPath)) {
      block = candidate;
      break;
    }
  }
  if (block === undefined) return "not_registered";
  if (/^locked\b/m.test(block)) return "locked";
  if (
    fs.existsSync(path.join(repoRoot, ".gitmodules")) ||
    fs.existsSync(path.join(wtPath, ".gitmodules"))
  ) {
    return "submodules";
  }
  return null;
}

// Fail-closed preflight for a non-force GC removal: the worktree must be a
// registered, unlocked worktree of the owning repo and the repo must declare
// no submodules. Every rejection happens before any file is touched, so a
// refusal leaves the worktree byte-for-byte intact.
export function assertGcWorktreeRemovable(opts: {
  repoRoot: string;
  wtPath: string;
  porcelain: string;
}): void {
  const blocker = gcWorktreeRemovalBlocker(opts);
  if (blocker === "not_registered") {
    throw new Error(`worktree ${opts.wtPath} is not a registered worktree of ${opts.repoRoot}`);
  }
  if (blocker === "locked") {
    throw new Error(`worktree ${opts.wtPath} is locked`);
  }
  if (blocker === "submodules") {
    throw new Error(`worktree ${opts.wtPath} declares submodules`);
  }
}
