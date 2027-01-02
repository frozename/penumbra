import * as fs from "node:fs";
import * as path from "node:path";

// Where a non-git `directory` project may point. The daemon runs these on a
// registration's root_path and on every YAML `kind: directory` entry. Every
// input is injected; nothing here reads the environment.

export const REGISTRATION_PATH_REFUSAL_CODES = [
  "root_path_unresolvable",
  "root_path_not_a_directory",
  "root_path_protected",
  "root_path_overlaps_daemon_path",
  "root_path_overlaps_project",
  "root_path_outside_registration_roots",
  "root_path_in_git_work_tree",
] as const;
export type RegistrationPathRefusalCode = (typeof REGISTRATION_PATH_REFUSAL_CODES)[number];

export interface RegistrationPathProject {
  project_id: string;
  root_path: string;
  /**
   * An extra worktree base. `<root_path>-worktrees` and
   * `<root_path>-controller-worktrees` are always checked too.
   */
  worktree_base?: string;
}

export interface RegistrationPathContext {
  registrationRoots: readonly string[];
  homeDir: string;
  storageRoot: string;
  configDir: string;
  workspacesRoot?: string;
  projects: readonly RegistrationPathProject[];
}

export interface RegistrationPathOptions {
  /** A retry of the same project ignores its own row. */
  self_project_id?: string;
  /** False for operator-written projects.yaml entries, which D5 does not govern. */
  requireRegistrationRoot?: boolean;
}

export type RegistrationPathResult =
  | { ok: true; canonical_root_path: string }
  | { ok: false; code: RegistrationPathRefusalCode; message: string };

export interface RegistrationFs {
  realpath(p: string): string;
  isDirectory(p: string): boolean;
  exists(p: string): boolean;
}

export const nodeRegistrationFs: RegistrationFs = {
  realpath: (p) => fs.realpathSync(p),
  isDirectory: (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  exists: (p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  },
};

function isInside(child: string, parent: string): boolean {
  if (child === parent) return false;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

function overlaps(a: string, b: string): boolean {
  return a === b || isInside(a, b) || isInside(b, a);
}

// The realpath of the nearest existing ancestor plus the rest, so a daemon
// path that does not exist yet still compares against resolved candidates.
function canonicalize(p: string, rfs: RegistrationFs): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(rfs.realpath(cur), ...tail);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function ancestorsAndSelf(p: string): string[] {
  const out = [p];
  for (let cur = p; path.dirname(cur) !== cur; ) {
    cur = path.dirname(cur);
    out.push(cur);
  }
  return out;
}

type Refusal = Extract<RegistrationPathResult, { ok: false }>;
const refuse = (code: RegistrationPathRefusalCode, message: string): Refusal => ({
  ok: false,
  code,
  message,
});

function checkProtected(
  real: string,
  ctx: RegistrationPathContext,
  rfs: RegistrationFs,
): Refusal | undefined {
  const home = canonicalize(ctx.homeDir, rfs);
  if (real === home || isInside(home, real)) {
    return refuse("root_path_protected", "root_path is /, the home directory or an ancestor of it");
  }
  return undefined;
}

function checkDaemonPaths(
  real: string,
  ctx: RegistrationPathContext,
  rfs: RegistrationFs,
): Refusal | undefined {
  const named: [string, string | undefined][] = [
    ["storage root", ctx.storageRoot],
    ["config directory", ctx.configDir],
    ["workspaces root", ctx.workspacesRoot],
  ];
  for (const [name, p] of named) {
    if (p !== undefined && overlaps(real, canonicalize(p, rfs))) {
      return refuse("root_path_overlaps_daemon_path", `root_path overlaps the ${name}`);
    }
  }
  return undefined;
}

function checkProjects(
  real: string,
  ctx: RegistrationPathContext,
  rfs: RegistrationFs,
  self: string | undefined,
): Refusal | undefined {
  for (const project of ctx.projects) {
    if (project.project_id === self) continue;
    const guarded = [
      project.root_path,
      `${project.root_path}-worktrees`,
      `${project.root_path}-controller-worktrees`,
      ...(project.worktree_base === undefined ? [] : [project.worktree_base]),
    ];
    if (guarded.some((p) => overlaps(real, canonicalize(p, rfs)))) {
      return refuse(
        "root_path_overlaps_project",
        `root_path overlaps the root or worktree base of project ${project.project_id}`,
      );
    }
  }
  return undefined;
}

function checkRegistrationRoots(
  real: string,
  ctx: RegistrationPathContext,
  rfs: RegistrationFs,
): Refusal | undefined {
  const inside = ctx.registrationRoots.some((r) => isInside(real, canonicalize(r, rfs)));
  if (inside) return undefined;
  return refuse(
    "root_path_outside_registration_roots",
    ctx.registrationRoots.length === 0
      ? "no registration roots are configured, so only scratch projects can be registered"
      : "root_path is not strictly inside a registration root",
  );
}

function checkGit(real: string, rfs: RegistrationFs): Refusal | undefined {
  const hit = ancestorsAndSelf(real).find((d) => rfs.exists(path.join(d, ".git")));
  if (hit === undefined) return undefined;
  return refuse(
    "root_path_in_git_work_tree",
    "root_path is inside a git work tree (register the git project instead)",
  );
}

/** Runs every path rule on `rootPath`; the first refusal wins. */
export function checkRegistrationPath(
  rootPath: string,
  ctx: RegistrationPathContext,
  opts: RegistrationPathOptions = {},
  rfs: RegistrationFs = nodeRegistrationFs,
): RegistrationPathResult {
  let real: string;
  try {
    real = rfs.realpath(path.resolve(rootPath));
  } catch {
    return refuse("root_path_unresolvable", "root_path does not resolve");
  }
  let isDir: boolean;
  try {
    isDir = rfs.isDirectory(real);
  } catch {
    // The path vanished between realpath and stat.
    return refuse("root_path_unresolvable", "root_path does not resolve");
  }
  if (!isDir) {
    return refuse("root_path_not_a_directory", "root_path is not a directory");
  }
  const refusal =
    checkProtected(real, ctx, rfs) ??
    checkDaemonPaths(real, ctx, rfs) ??
    checkProjects(real, ctx, rfs, opts.self_project_id) ??
    (opts.requireRegistrationRoot === false ? undefined : checkRegistrationRoots(real, ctx, rfs)) ??
    checkGit(real, rfs);
  return refusal ?? { ok: true, canonical_root_path: real };
}
