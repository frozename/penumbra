import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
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

/**
 * The symlink_mirror layout: the worktree's node_modules links to the main
 * checkout's, where a third-party package is a real directory and a workspace
 * package is a relative link back into the main checkout's packages/.
 */
export async function seedMirroredDependencies(
  mainRoot: string,
  worktreeRoot: string,
): Promise<void> {
  const dep = join(mainRoot, "node_modules", "fixture-dep");
  const lib = join(mainRoot, "packages", "fixture-lib");
  await mkdir(dep, { recursive: true });
  await mkdir(lib, { recursive: true });
  await mkdir(join(mainRoot, "node_modules", "@fixture"), { recursive: true });
  const manifest = (name: string): string =>
    JSON.stringify({ name, version: "1.0.0", main: "index.js" });
  await writeFile(join(dep, "package.json"), manifest("fixture-dep"), "utf8");
  await writeFile(join(dep, "index.js"), "module.exports = { dep: 40 };\n", "utf8");
  await writeFile(join(lib, "package.json"), manifest("@fixture/lib"), "utf8");
  await writeFile(join(lib, "index.js"), "module.exports = { lib: 2 };\n", "utf8");
  await symlink("../../packages/fixture-lib", join(mainRoot, "node_modules", "@fixture", "lib"));
  await symlink(join(mainRoot, "node_modules"), join(worktreeRoot, "node_modules"), "dir");
}
