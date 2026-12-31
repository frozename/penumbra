import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import type { TerminalSandboxMode } from "./sandbox-config.js";

import { mirroredDependencyRoots } from "./terminal-sandbox-dependencies.js";
import {
  canonicalizePath,
  resolveWorktreeGitDirs,
  toolchainRoots,
  type WorktreeGitDirs,
} from "./terminal-sandbox-paths.js";

/** The sandbox of one terminal command. */
export interface TerminalSandboxProfileSpec {
  profile: string;
  params: Record<string, string>;
  /** The command's own TMPDIR, removed by cleanup. */
  seatTmp?: string;
  /** Executor fallback reason that keeps the command off remote heavy execution. */
  forceLocalReason?: string;
  cleanup: () => Promise<void>;
}

/** Per-dispatch part of a terminal_sandbox profile: every grant but the per-command TMPDIR. */
export interface TerminalSandboxTemplate {
  mode: TerminalSandboxMode;
  profile: string;
  params: Readonly<Record<string, string>>;
  tmpBase: string;
}

export interface TerminalSandboxTemplateOpts {
  mode: TerminalSandboxMode;
  worktreeRoot: string;
  terminalPath: string;
  /** Already canonicalized by resolveSandboxDenyRoots (including missing protected roots). */
  permissionDenyRoots?: readonly string[];
  homeDir?: string;
  tmpDir?: string;
}

const RUNTIME_PATHS = {
  SYS_USR_BIN: "/usr/bin",
  SYS_USR_LIB: "/usr/lib",
  SYS_USR_LIBEXEC: "/usr/libexec",
  SYS_USR_SHARE: "/usr/share",
  SYS_BIN: "/bin",
  SYS_SBIN: "/sbin",
  SYS_SYSTEM: "/System",
  SYS_LIBRARY_FRAMEWORKS: "/Library/Frameworks",
  SYS_LIBRARY_DEVELOPER: "/Library/Developer",
  SYS_APPLE_ROSETTA_LIB: "/Library/Apple/usr/lib",
  SYS_APPLE_ROSETTA_LIBEXEC: "/Library/Apple/usr/libexec/oah",
  SYS_DYLD_SYSTEM: "/System/Library/dyld",
  SYS_DYLD_CRYPTEX: "/System/Cryptexes/OS/System/Library/dyld",
  SYS_DYLD_VAR: "/var/db/dyld",
  SYS_OAH_VAR: "/var/db/oah",
};

const LITERAL_DIRS = {
  ROOT_DIR: "/",
  ETC_DIR: "/etc",
  TMP_DIR: "/tmp",
  VAR_DIR: "/var",
  PRIVATE_DIR: "/private",
};

// /dev/std* resolves through the builder's own fds, so device paths stay verbatim;
// the fd aliases are what Seatbelt matches after symlink resolution.
const WRITE_DEVICES = {
  DEV_NULL: "/dev/null",
  DEV_STDOUT: "/dev/stdout",
  DEV_STDERR: "/dev/stderr",
  DEV_TTY: "/dev/tty",
  DEV_FD_1: "/dev/fd/1",
  DEV_FD_2: "/dev/fd/2",
};

const READ_DEVICES = {
  DEV_STDIN: "/dev/stdin",
  DEV_URANDOM: "/dev/urandom",
  DEV_RANDOM: "/dev/random",
  DEV_FD_0: "/dev/fd/0",
};

const SEAT_TMP_FILTER = '(subpath (param "SEAT_TMP"))';

/** Collects sandbox-exec -D values so no path is ever interpolated into the SBPL text. */
class ProfileParams {
  readonly values: Record<string, string> = {};

  filter(kind: "literal" | "subpath", key: string, path: string): string {
    this.values[key] = path;
    return `(${kind} (param "${key}"))`;
  }

  filters(kind: "literal" | "subpath", paths: Record<string, string>): string[] {
    return Object.entries(paths).map(([key, path]) => this.filter(kind, key, path));
  }

  async canonicalFilters(
    kind: "literal" | "subpath",
    paths: Record<string, string>,
  ): Promise<string[]> {
    const canonical: Record<string, string> = {};
    for (const [key, path] of Object.entries(paths)) canonical[key] = await canonicalizePath(path);
    return this.filters(kind, canonical);
  }
}

/** Hooks and config run as code in every later git command, including the main checkout's. */
function gitExecutableStateDeny(params: ProfileParams, git: WorktreeGitDirs | undefined): string[] {
  if (git === undefined) return [];
  const filters = [
    params.filter("subpath", "GIT_HOOKS", join(git.commonDir, "hooks")),
    params.filter("literal", "GIT_CONFIG", join(git.commonDir, "config")),
    params.filter("literal", "GIT_COMMON_WORKTREE_CONFIG", join(git.commonDir, "config.worktree")),
    params.filter("literal", "GIT_WORKTREE_CONFIG", join(git.gitDir, "config.worktree")),
  ];
  return [`(deny file-write* ${filters.join(" ")})`];
}

interface ProfileParts {
  params: ProfileParams;
  worktreeRoot: string;
  writable: string[];
  git: WorktreeGitDirs | undefined;
  tail: string[];
}

function writeConfinedProfile({ params, writable, git, tail }: ProfileParts): string[] {
  const gitWritable =
    git === undefined ? [] : [params.filter("subpath", "GIT_COMMON_DIR", git.commonDir)];
  return [
    "(version 1)",
    "(allow default)",
    `(deny file-write* (require-not (require-any ${[...writable, ...gitWritable].join(" ")})))`,
    ...tail,
  ];
}

function indexedSubpaths(params: ProfileParams, prefix: string, roots: Iterable<string>): string[] {
  return [...roots].map((root, index) =>
    params.filter("subpath", `${prefix}_${String(index)}`, root),
  );
}

async function readConfinedProfile(
  { params, worktreeRoot, writable, git, tail }: ProfileParts,
  opts: TerminalSandboxTemplateOpts,
): Promise<string[]> {
  const runtime = await params.canonicalFilters("subpath", RUNTIME_PATHS);
  const runtimeRoots = Object.keys(RUNTIME_PATHS).flatMap((key) => params.values[key] ?? []);
  const roots = await toolchainRoots(opts.terminalPath, opts.homeDir ?? homedir(), runtimeRoots);
  const readable = [
    ...writable,
    ...runtime,
    ...(await params.canonicalFilters("literal", LITERAL_DIRS)),
    ...params.filters("literal", READ_DEVICES),
    ...indexedSubpaths(params, "TOOLCHAIN_ROOT", roots),
    ...(git === undefined ? [] : [params.filter("subpath", "GIT_COMMON_DIR", git.commonDir)]),
    ...indexedSubpaths(params, "DEPENDENCY_ROOT", await mirroredDependencyRoots(worktreeRoot, git)),
  ];
  return [
    "(version 1)",
    "(deny default)",
    "(deny network*)",
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow file-map-executable)",
    "(allow file-read-metadata)",
    `(allow file-read-data ${readable.join(" ")})`,
    `(allow file-write* ${writable.join(" ")})`,
    ...tail,
  ];
}

/**
 * Build the per-dispatch Seatbelt rules for an explicit terminal_sandbox mode.
 * Paths only ever reach sandbox-exec as -D parameters. Grants are derived from
 * the worktree as it is when the template is built, so callers build it once
 * per dispatch and never from a state a terminal command could have changed.
 */
export async function createTerminalSandboxTemplate(
  opts: TerminalSandboxTemplateOpts,
): Promise<TerminalSandboxTemplate> {
  const params = new ProfileParams();
  const worktreeRoot = await canonicalizePath(opts.worktreeRoot);
  const git = await resolveWorktreeGitDirs(worktreeRoot);
  const writable = [
    params.filter("subpath", "WORKTREE", worktreeRoot),
    SEAT_TMP_FILTER,
    ...params.filters("literal", WRITE_DEVICES),
  ];
  const denyRoots = await Promise.all((opts.permissionDenyRoots ?? []).map(canonicalizePath));
  const tail = [
    ...gitExecutableStateDeny(params, git),
    ...indexedSubpaths(params, "DENY_ROOT", denyRoots).map(
      (filter) => `(deny file-write* ${filter})`,
    ),
  ];
  const parts = { params, worktreeRoot, writable, git, tail };
  const lines =
    opts.mode === "write_confined"
      ? writeConfinedProfile(parts)
      : await readConfinedProfile(parts, opts);
  return {
    mode: opts.mode,
    profile: lines.join("\n"),
    params: params.values,
    tmpBase: await canonicalizePath(opts.tmpDir ?? tmpdir()),
  };
}

/** Give one terminal command its own TMPDIR inside the template's grants. */
export async function allocateTerminalSandbox(
  template: TerminalSandboxTemplate,
): Promise<TerminalSandboxProfileSpec> {
  // tmpBase is canonical, so the parameter and cleanup both use the exact path
  // mkdtemp returns, even when the worker's TMPDIR has symlinked parents.
  await mkdir(template.tmpBase, { recursive: true });
  const seatTmp = await mkdtemp(join(template.tmpBase, "penumbra-seat-"));
  return {
    profile: template.profile,
    params: { ...template.params, SEAT_TMP: seatTmp },
    seatTmp,
    forceLocalReason: `terminal_sandbox_${template.mode}`,
    cleanup: () => rm(seatTmp, { recursive: true, force: true }),
  };
}
