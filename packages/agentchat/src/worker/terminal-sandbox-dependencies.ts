import type { Dirent } from "node:fs";

import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { covers, type WorktreeGitDirs } from "./terminal-sandbox-paths.js";

/**
 * Read-only roots a symlink_mirror worktree resolves dependencies through
 * under read_confined. symlink_mirror links the worktree's node_modules (and
 * each workspace's) to the main checkout's, and those hold relative links to
 * the main checkout's workspace packages.
 */

async function directoryTarget(path: string): Promise<string | undefined> {
  try {
    const target = await realpath(path);
    return (await stat(target)).isDirectory() ? target : undefined;
  } catch {
    return undefined;
  }
}

async function symlinkTarget(path: string): Promise<string | undefined> {
  const entry = await lstat(path).catch(() => undefined);
  return entry?.isSymbolicLink() === true ? await directoryTarget(path) : undefined;
}

function workspacePatterns(manifest: unknown): string[] {
  if (typeof manifest !== "object" || manifest === null) return [];
  const workspaces = (manifest as { workspaces?: unknown }).workspaces;
  const list =
    typeof workspaces === "object" && workspaces !== null && !Array.isArray(workspaces)
      ? (workspaces as { packages?: unknown }).packages
      : workspaces;
  return Array.isArray(list)
    ? list.filter((pattern): pattern is string => typeof pattern === "string")
    : [];
}

async function childDirectories(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((): Dirent[] => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name));
}

/** Expands literal and single trailing `/*` workspace patterns; other globs are skipped. */
async function expandWorkspacePattern(worktreeRoot: string, pattern: string): Promise<string[]> {
  if (isAbsolute(pattern)) return [];
  const wildcard = pattern.endsWith("/*");
  const base = resolve(worktreeRoot, wildcard ? pattern.slice(0, -2) : pattern);
  if (base.includes("*") || !covers(worktreeRoot, base)) return [];
  return wildcard ? await childDirectories(base) : [base];
}

async function workspaceDirs(worktreeRoot: string): Promise<string[]> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(worktreeRoot, "package.json"), "utf8"));
  } catch {
    return [worktreeRoot];
  }
  const expanded = await Promise.all(
    workspacePatterns(manifest).map((pattern) => expandWorkspacePattern(worktreeRoot, pattern)),
  );
  return [worktreeRoot, ...expanded.flat()];
}

async function packageEntries(nodeModules: string): Promise<string[]> {
  const entries = await readdir(nodeModules, { withFileTypes: true }).catch((): Dirent[] => []);
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      const scoped = await readdir(join(nodeModules, entry.name)).catch((): string[] => []);
      names.push(...scoped.map((name) => join(entry.name, name)));
    } else if (entry.isSymbolicLink()) {
      names.push(entry.name);
    }
  }
  return names.map((name) => join(nodeModules, name));
}

class GrantSet {
  readonly roots: string[] = [];

  constructor(private readonly inBounds: (target: string) => boolean) {}

  add(target: string | undefined): boolean {
    if (target === undefined || !this.inBounds(target)) return false;
    if (this.roots.some((root) => covers(root, target))) return false;
    this.roots.splice(0, this.roots.length, ...this.roots.filter((root) => !covers(target, root)));
    this.roots.push(target);
    return true;
  }
}

/**
 * The main checkout's node_modules dirs the worktree's node_modules symlinks
 * resolve to, plus the workspace packages linked from them. A grant must lie
 * inside the main checkout (the parent of a `.git` common dir) and outside
 * both the worktree and the git dir, and a first-level target must itself be
 * a node_modules dir, so a planted link cannot name the checkout root, its
 * .env files or anything outside it. Build once per dispatch: a terminal
 * command can replace the worktree's links.
 */
export async function mirroredDependencyRoots(
  worktreeRoot: string,
  git: WorktreeGitDirs | undefined,
): Promise<string[]> {
  if (git === undefined || basename(git.commonDir) !== ".git") return [];
  const mainRoot = dirname(git.commonDir);
  const grants = new GrantSet(
    (target) =>
      target !== mainRoot &&
      covers(mainRoot, target) &&
      !covers(worktreeRoot, target) &&
      !covers(git.commonDir, target),
  );
  const nodeModules: string[] = [];
  for (const dir of await workspaceDirs(worktreeRoot)) {
    const target = await symlinkTarget(join(dir, "node_modules"));
    if (target !== undefined && basename(target) === "node_modules" && grants.add(target)) {
      nodeModules.push(target);
    }
  }
  for (const dir of nodeModules) {
    const links = await packageEntries(dir);
    for (const target of await Promise.all(links.map(symlinkTarget))) grants.add(target);
  }
  return grants.roots;
}
