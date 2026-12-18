import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";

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
  SYS_DYLD_SYSTEM: "/System/Library/dyld",
  SYS_DYLD_CRYPTEX: "/System/Cryptexes/OS/System/Library/dyld",
  SYS_DYLD_VAR: "/var/db/dyld",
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
};

const READ_DEVICES = {
  DEV_STDIN: "/dev/stdin",
  DEV_URANDOM: "/dev/urandom",
  DEV_RANDOM: "/dev/random",
};

async function optionalRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

function covers(root: string, path: string): boolean {
  // Also guard against case aliases of HOME on case-insensitive volumes.
  const rel = relative(root.toLowerCase(), path.toLowerCase());
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function toolchainRoots(
  terminalPath: string,
  homeDir: string,
  runtimeRoots: readonly string[],
): Promise<Set<string>> {
  const home = (await optionalRealpath(homeDir)) ?? homeDir;
  const roots = new Set<string>();
  for (const entry of terminalPath.split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const dir = await optionalRealpath(entry);
    if (dir === undefined || !(await stat(dir)).isDirectory()) continue;
    if (dir === "/usr/sbin" || runtimeRoots.some((root) => covers(root, dir))) continue;
    if (covers(dir, home)) continue;
    const prefix = ["bin", "sbin"].includes(basename(dir)) ? dirname(dir) : dir;
    roots.add(covers(prefix, home) ? dir : prefix);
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
      const canonical = await optionalRealpath(path);
      if (canonical === undefined) continue;
      params[key] = canonical;
      filters.push(`(${filter} (param "${key}"))`);
    }
    return filters;
  };

  const worktree = subpath("WORKTREE", await realpath(opts.worktreeRoot));
  const write = [worktree, ...(await filtersFor("literal", WRITE_DEVICES))];
  const deny = (opts.permissionDenyRoots ?? []).map(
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
    ...(await filtersFor("literal", { ...LITERAL_DIRS, ...READ_DEVICES })),
    ...[...roots].map((root, index) => subpath(`TOOLCHAIN_ROOT_${String(index)}`, root)),
  ];
  // Canonicalize the parent first so the parameter and cleanup both use the exact
  // path returned by mkdtemp, even when the worker's TMPDIR has symlinked parents.
  const seatTmp = await mkdtemp(join(await realpath(opts.tmpDir ?? tmpdir()), "penumbra-seat-"));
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
