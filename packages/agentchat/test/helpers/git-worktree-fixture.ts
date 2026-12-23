import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface LinkedGitWorktree {
  /** The main checkout that owns the git common dir. */
  mainRoot: string;
  /** A `git worktree add --detach` worktree of mainRoot, as dispatch worktrees are. */
  worktreeRoot: string;
  commonDir: string;
}

export const FIXTURE_GIT_IDENTITY = [
  "-c",
  "user.name=fixture",
  "-c",
  "user.email=test@example.invalid",
] as const;

export function runFixtureGit(cwd: string, home: string, ...args: string[]): string {
  const result = Bun.spawnSync(["/usr/bin/git", "-C", cwd, ...FIXTURE_GIT_IDENTITY, ...args], {
    env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

/** Real linked worktree under a fresh temp root; the root is removed afterwards. */
export async function withLinkedGitWorktree<T>(
  fn: (
    fixture: LinkedGitWorktree & { git: (cwd: string, ...args: string[]) => string },
  ) => Promise<T>,
): Promise<T> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "terminal-sb-git-")));
  const mainRoot = join(root, "main");
  const worktreeRoot = join(root, "worktree");
  const git = (cwd: string, ...args: string[]): string => runFixtureGit(cwd, root, ...args);
  try {
    await mkdir(mainRoot);
    git(mainRoot, "init", "--quiet");
    await writeFile(join(mainRoot, "tracked.txt"), "tracked\n", "utf8");
    git(mainRoot, "add", "tracked.txt");
    git(mainRoot, "commit", "--quiet", "-m", "fixture");
    git(mainRoot, "worktree", "add", "--quiet", "--detach", worktreeRoot);
    return await fn({ mainRoot, worktreeRoot, commonDir: join(mainRoot, ".git"), git });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
