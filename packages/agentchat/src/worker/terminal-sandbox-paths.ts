import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Path discovery for the terminal Seatbelt profiles. Seatbelt matches resolved
 * paths, so every path handed to a profile is canonicalized here first.
 */

async function resolveThroughExistingAncestor(
  missingPath: string,
  missingTail: readonly string[],
): Promise<string> {
  const parent = dirname(missingPath);
  if (parent === missingPath) return resolve(missingPath, ...missingTail);
  const tail = [basename(missingPath), ...missingTail];
  try {
    const realParent = await realpath(parent);
    return resolve(realParent, ...tail);
  } catch {
    return await resolveThroughExistingAncestor(parent, tail);
  }
}

export async function canonicalizePath(input: string): Promise<string> {
  const abs = resolve(input);
  try {
    return await realpath(abs);
  } catch {
    return await resolveThroughExistingAncestor(abs, []);
  }
}

async function isDirectory(path: string): Promise<boolean> {
  return await stat(path).then(
    (entry) => entry.isDirectory(),
    () => false,
  );
}

async function readTrimmed(path: string): Promise<string | undefined> {
  return await readFile(path, "utf8").then(
    (text) => text.trim(),
    () => undefined,
  );
}

/** Both paths must be canonical: realpath already folds case aliases on case-insensitive volumes. */
export function covers(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export interface WorktreeGitDirs {
  /** The worktree's own git dir (index, HEAD); equal to commonDir outside linked worktrees. */
  gitDir: string;
  /** Objects, refs, hooks and config shared by every worktree of the repository. */
  commonDir: string;
}

/**
 * The git dirs of a canonical worktree root. A linked worktree's `.git` file is
 * trusted only when git's own layout confirms it: the pointed-to dir sits at
 * `<common>/worktrees/<name>` and its `gitdir` back-link names this `.git`.
 * The worktree's files are writable by the dispatch, so a forged pointer must
 * not be able to name an arbitrary directory as the common dir.
 */
export async function resolveWorktreeGitDirs(
  worktreeRoot: string,
): Promise<WorktreeGitDirs | undefined> {
  const dotGit = join(worktreeRoot, ".git");
  const entry = await lstat(dotGit).catch(() => undefined);
  if (entry?.isDirectory() === true) return { gitDir: dotGit, commonDir: dotGit };
  if (entry?.isFile() !== true) return undefined;
  const pointer = /^gitdir: (.+)$/m.exec((await readTrimmed(dotGit)) ?? "")?.[1];
  if (pointer === undefined) return undefined;
  const gitDir = await canonicalizePath(resolve(worktreeRoot, pointer.trim()));
  const [backLink, commonPointer] = await Promise.all([
    readTrimmed(join(gitDir, "gitdir")),
    readTrimmed(join(gitDir, "commondir")),
  ]);
  if (backLink === undefined || commonPointer === undefined) return undefined;
  if ((await canonicalizePath(resolve(gitDir, backLink))) !== dotGit) return undefined;
  const commonDir = await canonicalizePath(resolve(gitDir, commonPointer));
  return dirname(gitDir) === join(commonDir, "worktrees") ? { gitDir, commonDir } : undefined;
}

function toolchainRootFor(
  dir: string,
  home: string,
  runtimeRoots: readonly string[],
): string | undefined {
  if (dir === "/usr/sbin" || runtimeRoots.some((root) => covers(root, dir))) return undefined;
  if (covers(dir, home)) return undefined;
  // A bin dir under HOME is granted alone: parents such as ~/.cargo or ~/.local hold credentials.
  if (covers(home, dir)) return dir;
  const prefix = ["bin", "sbin"].includes(basename(dir)) ? dirname(dir) : dir;
  return covers(prefix, home) ? dir : prefix;
}

export async function toolchainRoots(
  terminalPath: string,
  homeDir: string,
  runtimeRoots: readonly string[],
): Promise<Set<string>> {
  const home = await canonicalizePath(homeDir);
  const roots = new Set<string>();
  for (const entry of terminalPath.split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const dir = await canonicalizePath(entry);
    if (!(await isDirectory(dir))) continue;
    const root = toolchainRootFor(dir, home, runtimeRoots);
    if (root !== undefined) roots.add(root);
  }
  return roots;
}
