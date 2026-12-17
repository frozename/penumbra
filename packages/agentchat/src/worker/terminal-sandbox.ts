import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path, { basename, delimiter, dirname, isAbsolute, relative, resolve } from "node:path";

import type { TerminalSandboxMode } from "./sandbox-config.js";

export interface TerminalSandboxProfileSpec {
  profile: string;
  params: Record<string, string>;
  envOverride: Record<string, string>;
  /** A read-confined command must not bypass the local sandbox through remote heavy execution. */
  localOnly: boolean;
  cleanup: () => Promise<void>;
}

export interface CreateTerminalSandboxProfileOpts {
  mode: TerminalSandboxMode;
  worktreeRoot: string;
  terminalPath: string;
  permissionDenyRoots?: readonly string[];
  homeDir?: string;
  tmpDir?: string;
}

const SYSTEM_PATH_ENTRIES = new Set(["/bin", "/sbin", "/usr/bin", "/usr/sbin"]);

const READ_SYSTEM_SUBPATHS = [
  ["SYS_USR_BIN", "/usr/bin"],
  ["SYS_USR_LIB", "/usr/lib"],
  ["SYS_USR_LIBEXEC", "/usr/libexec"],
  ["SYS_USR_SHARE", "/usr/share"],
  ["SYS_BIN", "/bin"],
  ["SYS_SBIN", "/sbin"],
  ["SYS_SYSTEM", "/System"],
  ["SYS_LIBRARY_FRAMEWORKS", "/Library/Frameworks"],
  ["SYS_LIBRARY_DEVELOPER", "/Library/Developer"],
  ["SYS_DYLD_SYSTEM", "/System/Library/dyld"],
  ["SYS_DYLD_CRYPTEX", "/System/Cryptexes/OS/System/Library/dyld"],
  ["SYS_DYLD_VAR", "/var/db/dyld"],
  ["SYS_OAH_VAR", "/var/db/oah"],
] as const;

const READ_LITERAL_DIRS = [
  ["ROOT_DIR", "/"],
  ["ETC_DIR", "/etc"],
  ["TMP_DIR", "/tmp"],
  ["VAR_DIR", "/var"],
  ["PRIVATE_DIR", "/private"],
] as const;

const READ_DEVICE_PATHS = [
  ["DEV_NULL", "/dev/null"],
  ["DEV_URANDOM", "/dev/urandom"],
  ["DEV_RANDOM", "/dev/random"],
  ["DEV_STDIN", "/dev/stdin"],
  ["DEV_STDOUT", "/dev/stdout"],
  ["DEV_STDERR", "/dev/stderr"],
  ["DEV_TTY", "/dev/tty"],
  ["DEV_FD_0", "/dev/fd/0"],
  ["DEV_FD_1", "/dev/fd/1"],
  ["DEV_FD_2", "/dev/fd/2"],
] as const;

const WRITE_DEVICE_KEYS = [
  "DEV_NULL",
  "DEV_STDOUT",
  "DEV_STDERR",
  "DEV_TTY",
  "DEV_FD_1",
  "DEV_FD_2",
] as const;

async function resolveThroughExistingAncestor(
  missingPath: string,
  missingTail: readonly string[],
): Promise<string> {
  const parent = dirname(missingPath);
  if (parent === missingPath) return resolve(missingPath, ...missingTail);
  const nextTail = [basename(missingPath), ...missingTail];
  try {
    const realParent = await realpath(parent);
    return resolve(realParent, ...nextTail);
  } catch {
    return await resolveThroughExistingAncestor(parent, nextTail);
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

function pathCoversHome(root: string, home: string): boolean {
  const rel = relative(root, home);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function toolchainRootForEntry(realEntry: string, home: string): string | null {
  if (SYSTEM_PATH_ENTRIES.has(realEntry)) return null;
  const basenameIsBin = basename(realEntry) === "bin" || basename(realEntry) === "sbin";
  const derived = basenameIsBin ? dirname(realEntry) : realEntry;
  if (!pathCoversHome(derived, home)) return derived;
  if (pathCoversHome(realEntry, home)) return null;
  return realEntry;
}

async function resolveToolchainRoots(
  terminalPath: string,
  homeDir: string | undefined,
): Promise<string[]> {
  const home = await canonicalizePath(homeDir ?? homedir());
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const entry of terminalPath.split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const root = toolchainRootForEntry(await canonicalizePath(entry), home);
    if (root === null || seen.has(root)) continue;
    seen.add(root);
    roots.push(root);
  }
  return roots;
}

function deviceParams(): Record<string, string> {
  return Object.fromEntries(READ_DEVICE_PATHS);
}

function writeDeviceLines(indent: string): string[] {
  return WRITE_DEVICE_KEYS.map((key) => `${indent}(literal (param "${key}"))`);
}

function renderWriteConfinedProfile(permissionDenyRootCount: number): string {
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*",
    "  (require-not",
    "    (require-any",
    '      (subpath (param "WORKTREE"))',
    ...writeDeviceLines("      "),
    "    )",
    "  )",
    ")",
  ];
  for (let index = 0; index < permissionDenyRootCount; index++) {
    lines.push(`(deny file-write* (subpath (param "DENY_ROOT_${String(index)}")))`);
  }
  return `${lines.join("\n")}\n`;
}

function renderReadConfinedProfile(
  toolchainRootCount: number,
  permissionDenyRootCount: number,
): string {
  const lines = [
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
    "(allow file-read-data",
    ...READ_SYSTEM_SUBPATHS.map(([key]) => `  (subpath (param "${key}"))`),
    ...READ_DEVICE_PATHS.map(([key]) => `  (literal (param "${key}"))`),
    ...READ_LITERAL_DIRS.map(([key]) => `  (literal (param "${key}"))`),
    '  (subpath (param "WORKTREE"))',
    '  (subpath (param "SEAT_TMP"))',
  ];
  for (let index = 0; index < toolchainRootCount; index++) {
    lines.push(`  (subpath (param "TOOLCHAIN_ROOT_${String(index)}"))`);
  }
  lines.push(
    ")",
    "(allow file-write*",
    '  (subpath (param "WORKTREE"))',
    '  (subpath (param "SEAT_TMP"))',
    ...writeDeviceLines("  "),
    ")",
  );
  for (let index = 0; index < permissionDenyRootCount; index++) {
    lines.push(`(deny file-write* (subpath (param "DENY_ROOT_${String(index)}")))`);
  }
  return `${lines.join("\n")}\n`;
}

async function fixedReadParams(): Promise<Record<string, string>> {
  const entries: [string, string][] = [];
  for (const [key, value] of READ_SYSTEM_SUBPATHS)
    entries.push([key, await canonicalizePath(value)]);
  const params = Object.fromEntries(entries);
  for (const [key, value] of READ_DEVICE_PATHS) params[key] = value;
  for (const [key, value] of READ_LITERAL_DIRS) params[key] = await canonicalizePath(value);
  return params;
}

async function removeSeatTmp(pathToRemove: string): Promise<void> {
  await rm(pathToRemove, { recursive: true, force: true });
}

interface SeatTmpDir {
  createdPath: string;
  realPath: string;
}

async function createSeatTmp(tmpDir?: string): Promise<SeatTmpDir> {
  const base = tmpDir ?? tmpdir();
  await mkdir(base, { recursive: true });
  const createdPath = await mkdtemp(path.join(base, "penumbra-seat-"));
  return { createdPath, realPath: await realpath(createdPath) };
}

async function buildSandboxParams(
  mode: TerminalSandboxMode,
  worktreeRoot: string,
  seatTmp: SeatTmpDir | undefined,
  toolchainRoots: readonly string[],
  permissionDenyRoots: readonly string[],
): Promise<Record<string, string>> {
  const params: Record<string, string> =
    mode === "read_confined" ? await fixedReadParams() : deviceParams();
  params.WORKTREE = worktreeRoot;
  if (seatTmp !== undefined) params.SEAT_TMP = seatTmp.realPath;
  for (const [index, root] of toolchainRoots.entries()) {
    params[`TOOLCHAIN_ROOT_${String(index)}`] = root;
  }
  for (const [index, root] of permissionDenyRoots.entries()) {
    params[`DENY_ROOT_${String(index)}`] = root;
  }
  return params;
}

function renderTerminalProfile(
  mode: TerminalSandboxMode,
  toolchainRootCount: number,
  permissionDenyRootCount: number,
): string {
  return mode === "read_confined"
    ? renderReadConfinedProfile(toolchainRootCount, permissionDenyRootCount)
    : renderWriteConfinedProfile(permissionDenyRootCount);
}

function createCleanup(createdSeatTmp: string | undefined): () => Promise<void> {
  if (createdSeatTmp === undefined) return (): Promise<void> => Promise.resolve();
  let exactCreatedPath: string | undefined = createdSeatTmp;
  return async (): Promise<void> => {
    if (exactCreatedPath === undefined) return;
    const pathToRemove = exactCreatedPath;
    exactCreatedPath = undefined;
    await removeSeatTmp(pathToRemove);
  };
}

/**
 * Builds one terminal sandbox profile invocation. Every variable filesystem
 * path is carried in params for sandbox-exec -D; the SBPL text itself contains
 * only parameter references, so a path can never become profile syntax.
 */
export async function createTerminalSandboxProfile(
  opts: CreateTerminalSandboxProfileOpts,
): Promise<TerminalSandboxProfileSpec> {
  const worktreeRoot = await canonicalizePath(opts.worktreeRoot);
  const toolchainRoots =
    opts.mode === "read_confined"
      ? await resolveToolchainRoots(opts.terminalPath, opts.homeDir)
      : [];
  const permissionDenyRoots = [
    ...new Set(await Promise.all((opts.permissionDenyRoots ?? []).map(canonicalizePath))),
  ].sort();

  const seatTmp = opts.mode === "read_confined" ? await createSeatTmp(opts.tmpDir) : undefined;

  try {
    return {
      profile: renderTerminalProfile(opts.mode, toolchainRoots.length, permissionDenyRoots.length),
      params: await buildSandboxParams(
        opts.mode,
        worktreeRoot,
        seatTmp,
        toolchainRoots,
        permissionDenyRoots,
      ),
      envOverride: seatTmp === undefined ? {} : { TMPDIR: seatTmp.realPath },
      localOnly: opts.mode === "read_confined",
      cleanup: createCleanup(seatTmp?.createdPath),
    };
  } catch (err) {
    if (seatTmp !== undefined) await removeSeatTmp(seatTmp.createdPath);
    throw err;
  }
}
