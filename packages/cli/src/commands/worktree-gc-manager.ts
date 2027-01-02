import { parseEnv } from "@penumbra/config";
import { defaultProjectRegistryPath, loadProjectRegistry, WorktreeManager } from "@penumbra/core";
import { isKnownNonGitProject } from "@penumbra/core/projects/composed-registry";
import { realpathSync } from "node:fs";

import { gitProjectEntries, gitProjectRoot } from "./git-projects.js";

// Builds the GC worktree manager with the same project-root resolution the
// daemon uses (services.ts): a projects.yaml registry maps project ids to
// roots, and discovery scans every `<root>-worktrees` and
// `<root>-controller-worktrees` base, not just the daemon's default one.
// Construction is discovery-only: GC must never mirror or rewrite node_modules
// of discovered (possibly foreign) worktrees, even on a dry run.
export function createGcWorktreeManager(
  opts: {
    mainRepoDir?: string;
    projectRegistryPath?: string;
    rootDir?: string;
  } = {},
): WorktreeManager {
  const registry = loadProjectRegistry(opts.projectRegistryPath ?? defaultProjectRegistryPath());
  const { discoveryBases, protectedRoots } = resolveGcDiscoveryAndProtection(opts, registry);
  const projectIdByBase = new Map<string, string>();
  for (const entry of gitProjectEntries(registry)) {
    for (const suffix of ["-worktrees", "-controller-worktrees"]) {
      projectIdByBase.set(`${entry.root_path}${suffix}`, entry.project_id);
    }
  }
  return new WorktreeManager({
    ...(opts.mainRepoDir !== undefined ? { mainRepoDir: opts.mainRepoDir } : {}),
    ...(opts.rootDir !== undefined ? { rootDir: opts.rootDir } : {}),
    resolveProjectRoot: (project_id: string): string | undefined =>
      gitProjectRoot(project_id, registry),
    isNonGitProject: (project_id: string): boolean => isKnownNonGitProject(registry, project_id),
    discoveryBases,
    protectedRoots,
    discoveryOnly: true,
    resolveProjectIdForBase: (base: string): string | undefined => projectIdByBase.get(base),
  });
}

// A non-git root has no worktree base but stays protected against adoption.
function protectRegistryRoots(
  registry: ReturnType<typeof loadProjectRegistry>,
  protectedRoots: Set<string>,
): void {
  for (const entry of registry.list()) {
    if (entry.root_path !== undefined) protectedRoots.add(entry.root_path);
    if (entry.canonical_root_path !== undefined) protectedRoots.add(entry.canonical_root_path);
  }
}

// GC discovery is registry-derived: only the registry's own worktree bases
// (plus an explicitly configured PENUMBRA_WORKTREE_ROOT / rootDir) are
// scanned — never a cwd-relative `<cwd>-worktrees` guess. Registry roots
// and the main checkout are protected against adoption.
function resolveGcDiscoveryAndProtection(
  opts: { mainRepoDir?: string; rootDir?: string },
  registry: ReturnType<typeof loadProjectRegistry>,
): { discoveryBases: string[]; protectedRoots: Set<string> } {
  const discoveryBases: string[] = [];
  const protectedRoots = new Set<string>();
  for (const entry of gitProjectEntries(registry)) {
    for (const suffix of ["-worktrees", "-controller-worktrees"]) {
      discoveryBases.push(`${entry.root_path}${suffix}`);
    }
  }
  protectRegistryRoots(registry, protectedRoots);
  if (opts.mainRepoDir !== undefined) {
    protectedRoots.add(opts.mainRepoDir);
    try {
      protectedRoots.add(realpathSync(opts.mainRepoDir));
    } catch {
      // unreadable main repo dir; raw path guard still applies
    }
  }
  const envRoot = parseEnv().PENUMBRA_WORKTREE_ROOT;
  const explicitRoot = opts.rootDir ?? (typeof envRoot === "string" ? envRoot : undefined);
  if (typeof explicitRoot === "string" && explicitRoot.length > 0) {
    discoveryBases.push(explicitRoot);
  }
  return { discoveryBases: [...new Set(discoveryBases)], protectedRoots };
}
