import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { TerminalSandboxMode } from "./sandbox-config.js";

export interface TerminalSandboxProfileSpec {
  profile: string;
  params: Record<string, string>;
  seatTmp?: string;
  cleanup: () => Promise<void>;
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

async function canonicalizePath(input: string): Promise<string> {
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

function covers(root: string, path: string): boolean {
  // Also guard against case aliases of HOME on case-insensitive volumes.
  const rel = relative(root.toLowerCase(), path.toLowerCase());
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toolchainRootFor(
  dir: string,
  home: string,
  runtimeRoots: readonly string[],
): string | undefined {
  if (dir === "/usr/sbin" || runtimeRoots.some((root) => covers(root, dir))) return undefined;
  if (covers(dir, home)) return undefined;
  const prefix = ["bin", "sbin"].includes(basename(dir)) ? dirname(dir) : dir;
  return covers(prefix, home) ? dir : prefix;
}

async function toolchainRoots(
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

/** Build Seatbelt rules with paths only in sandbox-exec -D parameters. */
export async function createTerminalSandboxProfile(opts: {
  mode: TerminalSandboxMode;
  worktreeRoot: string;
  terminalPath: string;
  /** Already canonicalized by resolveSandboxDenyRoots (including missing protected roots). */
  permissionDenyRoots?: readonly string[];
  homeDir?: string;
  tmpDir?: string;
}): Promise<TerminalSandboxProfileSpec> {
  const params: Record<string, string> = {};
  const subpath = (key: string, path: string): string => {
    params[key] = path;
    return `(subpath (param "${key}"))`;
  };
  const filtersFor = async (
    filter: "subpath" | "literal",
    paths: Record<string, string>,
  ): Promise<string[]> => {
    const filters: string[] = [];
    for (const [key, path] of Object.entries(paths)) {
      params[key] = await canonicalizePath(path);
      filters.push(`(${filter} (param "${key}"))`);
    }
    return filters;
  };
  const deviceFilters = (paths: Record<string, string>): string[] => {
    const filters: string[] = [];
    for (const [key, path] of Object.entries(paths)) {
      params[key] = path;
      filters.push(`(literal (param "${key}"))`);
    }
    return filters;
  };

  const worktree = subpath("WORKTREE", await canonicalizePath(opts.worktreeRoot));
  // /dev/std* resolves through the builder's own fds, so device paths stay verbatim;
  // the fd aliases are what Seatbelt matches after symlink resolution.
  const write = [worktree, ...deviceFilters(WRITE_DEVICES)];
  const denyRoots = await Promise.all((opts.permissionDenyRoots ?? []).map(canonicalizePath));
  const deny = denyRoots.map(
    (root, index) => `(deny file-write* ${subpath(`DENY_ROOT_${String(index)}`, root)})`,
  );
  if (opts.mode === "write_confined") {
    return {
      params,
      profile: [
        "(version 1)",
        "(allow default)",
        `(deny file-write* (require-not (require-any ${write.join(" ")})))`,
        ...deny,
      ].join("\n"),
      cleanup: (): Promise<void> => Promise.resolve(),
    };
  }

  const runtime = await filtersFor("subpath", RUNTIME_PATHS);
  const roots = await toolchainRoots(
    opts.terminalPath,
    opts.homeDir ?? homedir(),
    Object.keys(RUNTIME_PATHS).flatMap((key) => (params[key] ? [params[key]] : [])),
  );
  const read = [
    ...write,
    ...runtime,
    ...(await filtersFor("literal", LITERAL_DIRS)),
    ...deviceFilters(READ_DEVICES),
    ...[...roots].map((root, index) => subpath(`TOOLCHAIN_ROOT_${String(index)}`, root)),
  ];
  // Canonicalize the parent first so the parameter and cleanup both use the exact
  // path returned by mkdtemp, even when the worker's TMPDIR has symlinked parents.
  const tmpBase = opts.tmpDir ?? tmpdir();
  await mkdir(tmpBase, { recursive: true });
  const seatTmp = await mkdtemp(join(await canonicalizePath(tmpBase), "penumbra-seat-"));
  const seatTmpFilter = subpath("SEAT_TMP", seatTmp);
  return {
    params,
    seatTmp,
    profile: [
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
      `(allow file-read-data ${[...read, seatTmpFilter].join(" ")})`,
      `(allow file-write* ${[...write, seatTmpFilter].join(" ")})`,
      ...deny,
    ].join("\n"),
    cleanup: (): Promise<void> => rm(seatTmp, { recursive: true, force: true }),
  };
}
