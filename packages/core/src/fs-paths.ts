import * as fs from "node:fs/promises";
import * as path from "node:path";

export class FsPathError extends Error {
  constructor(
    public readonly code: "outside_worktree" | "not_found" | "worktree_missing" | "io",
    message: string,
  ) {
    super(message);
    this.name = "FsPathError";
  }
}

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err === "object" && err && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessageOf(err: unknown): string {
  if (typeof err === "object" && err && "message" in err) {
    return String((err as { message?: unknown }).message);
  }
  return String(err);
}

const OUTSIDE_WORKTREE_MESSAGE = "path is outside the worktree";

function isInside(parent: string, candidate: string): boolean {
  const rel = path.relative(parent, candidate);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function outsideWorktreeError(): FsPathError {
  return new FsPathError("outside_worktree", OUTSIDE_WORKTREE_MESSAGE);
}

async function resolveMissingLeaf(
  candidate: string,
  worktreeAbs: string,
  worktreeReal: string,
  userPath: string,
): Promise<never> {
  let existingAncestor = candidate;
  while (existingAncestor !== path.dirname(existingAncestor)) {
    await resolveMissingLeafAtAncestor(existingAncestor, candidate, worktreeReal, userPath);
    existingAncestor = path.dirname(existingAncestor);
  }

  if (!isInside(worktreeAbs, candidate)) {
    throw outsideWorktreeError();
  }
  throw new FsPathError("not_found", `file not found: ${userPath}`);
}

async function resolveMissingLeafAtAncestor(
  existingAncestor: string,
  candidate: string,
  worktreeReal: string,
  userPath: string,
): Promise<void> {
  try {
    const ancestorReal = await fs.realpath(existingAncestor);
    const missingRel = path.relative(existingAncestor, candidate);
    const real = path.resolve(ancestorReal, missingRel);
    if (!isInside(worktreeReal, real)) {
      throw outsideWorktreeError();
    }
    throw new FsPathError("not_found", `file not found: ${userPath}`);
  } catch (err) {
    if (err instanceof FsPathError) throw err;
    const code = errorCodeOf(err);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw outsideWorktreeError();
    }
  }
}

export interface ResolvedInsideWorktree {
  /** realpath-canonical absolute path of the requested entry. */
  resolved: string;
  /** realpath-canonical worktree root, so callers never re-canonicalize it. */
  worktreeReal: string;
}

export async function resolveInsideWorktree(userPath: string, worktree: string): Promise<string> {
  const { resolved } = await resolveInsideWorktreePath(userPath, worktree);
  return resolved;
}

export async function resolveInsideWorktreePath(
  userPath: string,
  worktree: string,
): Promise<ResolvedInsideWorktree> {
  const worktreeAbs = path.resolve(worktree);
  let worktreeReal: string;
  try {
    worktreeReal = await fs.realpath(worktreeAbs);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new FsPathError(
        "worktree_missing",
        `worktree_missing: worktree does not exist: ${worktreeAbs}`,
      );
    }
    throw new FsPathError("io", `failed to resolve worktree: ${errorMessageOf(err)}`);
  }
  const candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(worktreeAbs, userPath);

  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      await resolveMissingLeaf(candidate, worktreeAbs, worktreeReal, userPath);
    }
    if (code === "ELOOP") {
      throw outsideWorktreeError();
    }
    throw new FsPathError("io", `failed to resolve ${userPath}: ${errorMessageOf(err)}`);
  }

  if (!isInside(worktreeReal, real)) {
    throw outsideWorktreeError();
  }

  return { resolved: real, worktreeReal };
}

async function resolveMissingWriteTarget(candidate: string): Promise<string> {
  let ancestor = path.dirname(candidate);
  let missing = path.basename(candidate);
  for (;;) {
    try {
      return path.resolve(await fs.realpath(ancestor), missing);
    } catch (err: unknown) {
      const code = errorCodeOf(err);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw outsideWorktreeError();
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw outsideWorktreeError();
    missing = path.join(path.basename(ancestor), missing);
    ancestor = parent;
  }
}

// Write-path resolution: like resolveInsideWorktreePath, but a missing leaf
// resolves through its deepest existing ancestor instead of failing, because
// a write CREATES the file. Symlinked directories are followed, so the
// returned real path is where the write actually lands.
export async function resolveWriteTargetPath(
  userPath: string,
  worktree: string,
): Promise<ResolvedInsideWorktree> {
  const worktreeAbs = path.resolve(worktree);
  let worktreeReal: string;
  try {
    worktreeReal = await fs.realpath(worktreeAbs);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new FsPathError(
        "worktree_missing",
        `worktree_missing: worktree does not exist: ${worktreeAbs}`,
      );
    }
    throw new FsPathError("io", `failed to resolve worktree: ${errorMessageOf(err)}`);
  }
  const candidate = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(worktreeAbs, userPath);

  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch (err: unknown) {
    const code = errorCodeOf(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      real = await resolveMissingWriteTarget(candidate);
    } else if (code === "ELOOP") {
      throw outsideWorktreeError();
    } else {
      throw new FsPathError("io", `failed to resolve ${userPath}: ${errorMessageOf(err)}`);
    }
  }

  if (!isInside(worktreeReal, real)) {
    throw outsideWorktreeError();
  }

  return { resolved: real, worktreeReal };
}

const GIT_AUTOMATION_SEGMENT = new Set([
  ".git",
  ".gitmodules",
  ".githooks",
  ".gitattributes",
  ".pre-commit-config.yaml",
  ".husky",
  ".lefthook",
  ".lefthook.yml",
  "lefthook.yml",
  "lefthook-local.yml",
]);

// Prefix/extension families the exact-name set cannot enumerate: every
// .lintstagedrc* variant, lint-staged.config.<ext>, and .simple-git-hooks*.
const GIT_AUTOMATION_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^\.lintstagedrc.*$/,
  /^lint-staged\.config\..+$/,
  /^\.simple-git-hooks.*$/,
];

function isFencedSegment(segment: string): boolean {
  return (
    GIT_AUTOMATION_SEGMENT.has(segment) ||
    GIT_AUTOMATION_SEGMENT_PATTERNS.some((pattern) => pattern.test(segment))
  );
}

/**
 * True when a worktree-relative path is git metadata or hook/attribute
 * automation the agent must not rewrite: edits there change what git and the
 * repo's own tooling do with the agent's other edits, laundering unreviewed
 * changes through trusted automation. Segments are matched case-insensitively
 * because macOS and Windows filesystems treat case variants of a fenced name
 * as the same file.
 */
export function isGitAutomationPath(relPath: string): boolean {
  return relPath.split(/[\\/]/).some((segment) => isFencedSegment(segment.toLowerCase()));
}
