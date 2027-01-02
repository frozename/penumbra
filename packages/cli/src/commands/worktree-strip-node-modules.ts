import { parseEnv } from "@penumbra/config";
import {
  defaultProjectRegistryPath,
  HandoffReader,
  loadProjectRegistry,
  loadSqliteVec,
  resolveStorageDbPath,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { gitProjectEntries } from "./git-projects.js";
import { collectLiveProcessCwds, isLiveProcessCwd, type LiveCwdProbe } from "./worktree-gc.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // sqlite override is best-effort; ignore failures
}

const DAY_MS = 24 * 60 * 60_000;
const ACTIVE_HANDOFF_STATUSES = new Set(["dispatched", "pending", "approved"]);
const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type WorktreeStripSkipReason =
  | "active_handoff"
  | "live_process_cwd"
  | "main_repo_checkout"
  | "no_node_modules"
  | "node_modules_is_symlink"
  | "node_modules_not_a_dir"
  | "recent_activity"
  | "symlink_target_of_other_worktree"
  | "unverifiable_activity"
  // The .git gitfile does not resolve to an existing
  // <repo>/.git/worktrees/<name> gitdir: this is not a verifiable linked
  // worktree, so it is never stripped.
  | "unverifiable_worktree";

export interface WorktreeStripNodeModulesOpts {
  apply: boolean;
  idleDays: number;
  /** Storage root for the active-handoff check; omitted disables it. */
  storageRoot?: string;
  projectRegistryPath?: string;
  /** Extra `<base>` directories to scan beyond the registry and defaults. */
  extraBases?: string[];
  /** Main repo checkout that is never stripped; defaults to the cwd. */
  mainRepoDir?: string;
  nowMs?: number;
  liveCwdProbe?: LiveCwdProbe;
}

export interface WorktreeStripTarget {
  handoff_id: string;
  path: string;
  idle_days: number;
}

export interface WorktreeStripSkip {
  handoff_id: string;
  path: string;
  reason: WorktreeStripSkipReason;
}

export interface WorktreeStripNodeModulesResult {
  targets: WorktreeStripTarget[];
  skipped: WorktreeStripSkip[];
  n_stripped: number;
  dry_run: boolean;
}

function resolveStripBases(opts: WorktreeStripNodeModulesOpts): string[] {
  // Only two trust roots are scanned: the project registry and
  // PENUMBRA_WORKTREE_ROOT. Never a cwd-derived `<cwd>-worktrees` sibling:
  // strip deletes node_modules, so an arbitrary cwd must not pull an
  // arbitrary directory into the scan surface.
  const bases = new Set<string>();
  const registry = loadProjectRegistry(opts.projectRegistryPath ?? defaultProjectRegistryPath());
  for (const entry of gitProjectEntries(registry)) {
    bases.add(`${entry.root_path}-worktrees`);
    bases.add(`${entry.root_path}-controller-worktrees`);
  }
  const envRoot: unknown = parseEnv().PENUMBRA_WORKTREE_ROOT;
  if (typeof envRoot === "string" && envRoot.length > 0) bases.add(envRoot);
  for (const base of opts.extraBases ?? []) bases.add(base);
  return [...bases];
}

function resolveProtectedRoots(opts: WorktreeStripNodeModulesOpts): Set<string> {
  // A non-git root has no worktree base but stays protected all the same.
  const protectedRoots = new Set<string>();
  const registry = loadProjectRegistry(opts.projectRegistryPath ?? defaultProjectRegistryPath());
  for (const entry of registry.list()) {
    if (entry.root_path !== undefined) protectedRoots.add(entry.root_path);
    if (entry.canonical_root_path !== undefined) protectedRoots.add(entry.canonical_root_path);
  }
  const mainRepoDir = opts.mainRepoDir ?? process.cwd();
  protectedRoots.add(mainRepoDir);
  try {
    protectedRoots.add(realpathSync(mainRepoDir));
  } catch {
    // unreadable main repo dir; raw path guard still applies
  }
  return protectedRoots;
}

function listWorktreeDirs(base: string, uuidOnly: boolean): string[] {
  let baseStat;
  try {
    baseStat = statSync(base);
  } catch {
    return [];
  }
  if (!baseStat.isDirectory()) return [];
  const dirs: string[] = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    // Strippable candidates must be handoff-named; the symlink-protection
    // scan is name-agnostic because controller worktrees carry non-UUID names
    // and their symlinks still protect whatever they point at.
    if (uuidOnly && !UUID_DIR_RE.test(entry.name)) continue;
    const wtPath = join(base, entry.name);
    // .git must be a gitfile (a linked worktree); a .git directory is a full
    // clone and must never be treated as strippable.
    try {
      if (!lstatSync(join(wtPath, ".git")).isFile()) continue;
    } catch {
      continue;
    }
    dirs.push(wtPath);
  }
  return dirs;
}

// Every realpath a node_modules symlink resolves to, anywhere inside a
// worktree: top-level mirrors and nested workspace links alike. Stripping
// such a target would pull node_modules out from under the worktree that
// symlinks to it. An unreadable directory hides unknown symlinks, so the
// scan reports failure and the run fails closed.
function collectEntrySymlink(fullPath: string, targets: Set<string>): void {
  try {
    if (lstatSync(fullPath).isSymbolicLink()) {
      targets.add(realpathSync(fullPath));
    }
  } catch {
    // dangling symlink: nothing real to protect
  }
}

function collectSymlinksInDir(
  dir: string,
  targets: Set<string>,
): { subdirs: string[]; unreadable: boolean } {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { subdirs: [], unreadable: true };
  }
  const subdirs: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Never descend into a real dependency tree; workspace symlinks live
      // beside node_modules, not inside it.
      if (entry.name !== "node_modules") subdirs.push(fullPath);
      continue;
    }
    if (entry.name === "node_modules") collectEntrySymlink(fullPath, targets);
  }
  return { subdirs, unreadable: false };
}

function collectNodeModulesSymlinkTargets(worktreeDirs: string[]): {
  targets: Set<string>;
  scanFailed: boolean;
} {
  const targets = new Set<string>();
  let scanFailed = false;
  for (const wtPath of worktreeDirs) {
    const stack: string[] = [wtPath];
    while (stack.length > 0) {
      const dir = stack.pop() ?? "";
      const scanned = collectSymlinksInDir(dir, targets);
      if (scanned.unreadable) scanFailed = true;
      stack.push(...scanned.subdirs);
    }
  }
  return { targets, scanFailed };
}

// Newest mtime among files outside any node_modules directory. Directory
// mtimes are excluded on purpose: provisioning node_modules bumps the parent
// dir mtime without touching a single source file. An unreadable directory
// hides unknown activity, so the scan reports it and the candidate fails
// closed.
function scanDirForNewestMtime(dir: string): {
  newestMs: number;
  subdirs: string[];
  unreadable: boolean;
} {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { newestMs: 0, subdirs: [], unreadable: true };
  }
  let newestMs = 0;
  const subdirs: string[] = [];
  for (const entry of entries) {
    // node_modules churn and git internals are not user activity evidence.
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      subdirs.push(fullPath);
      continue;
    }
    try {
      newestMs = Math.max(newestMs, lstatSync(fullPath).mtimeMs);
    } catch {
      // broken symlink or vanished file: contributes nothing
    }
  }
  return { newestMs, subdirs, unreadable: false };
}

// A strippable candidate must be a genuine linked worktree: its `.git`
// gitfile has to resolve to an existing `<repo>/.git/worktrees/<name>`
// gitdir whose name matches the worktree directory. A missing gitdir, a
// foreign gitdir, or a renamed checkout is unverifiable and never stripped.
function gitfileResolvesToWorktreeGitDir(wtPath: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(join(wtPath, ".git"), "utf8");
  } catch {
    return false;
  }
  const parsed = /^gitdir:\s*(\S.*)$/i.exec(raw.trim());
  if (parsed?.[1] === undefined) return false;
  const gitDir = resolve(wtPath, parsed[1]);
  if (!existsSync(gitDir)) return false;
  // Keep the leading empty segment of absolute paths: join() below must
  // reproduce the leading "/".
  const segments = gitDir.split("/");
  // <repo>/.git/worktrees/<name> — the name must match the worktree dir.
  if (segments.length < 4) return false;
  if (segments[segments.length - 3] !== ".git") return false;
  if (segments[segments.length - 2] !== "worktrees") return false;
  if (segments[segments.length - 1] !== wtPath.slice(wtPath.lastIndexOf("/") + 1)) return false;
  const repoRoot = segments.slice(0, segments.length - 3).join("/");
  return existsSync(repoRoot);
}

function maxMtimeOutsideNodeModules(root: string): { newestMs: number; unreadable: boolean } {
  let newestMs = 0;
  let unreadable = false;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop() ?? "";
    const scanned = scanDirForNewestMtime(dir);
    newestMs = Math.max(newestMs, scanned.newestMs);
    if (scanned.unreadable) unreadable = true;
    stack.push(...scanned.subdirs);
  }
  return { newestMs, unreadable };
}

interface StripCandidateContext {
  protectedRoots: Set<string>;
  symlinkTargets: Set<string>;
  symlinkScanFailed: boolean;
  handoffReader: HandoffReader | null;
  liveCwds: Iterable<string>;
  liveProbeFailed: boolean;
  idleCutoffMs: number;
  nowMs: number;
  idleDays: number;
}

type StripCandidateOutcome =
  | { kind: "skip"; reason: WorktreeStripSkipReason }
  | { kind: "target"; idle_days: number };

function stripNodeModulesGuardReason(
  wtPath: string,
  ctx: StripCandidateContext,
): WorktreeStripSkipReason | null {
  let resolvedPath = wtPath;
  try {
    resolvedPath = realpathSync(wtPath);
  } catch {
    // keep the raw path for the guard checks below
  }
  if (ctx.protectedRoots.has(wtPath) || ctx.protectedRoots.has(resolvedPath)) {
    return "main_repo_checkout";
  }

  const nodeModules = join(wtPath, "node_modules");
  let nmStats;
  try {
    nmStats = lstatSync(nodeModules);
  } catch {
    return "no_node_modules";
  }
  if (nmStats.isSymbolicLink()) {
    return "node_modules_is_symlink";
  }
  if (!nmStats.isDirectory()) {
    return "node_modules_not_a_dir";
  }
  let nmRealpath: string;
  try {
    nmRealpath = realpathSync(nodeModules);
  } catch {
    return "node_modules_not_a_dir";
  }
  if (ctx.symlinkTargets.has(nmRealpath)) {
    return "symlink_target_of_other_worktree";
  }
  return null;
}

function classifyStripCandidate(wtPath: string, ctx: StripCandidateContext): StripCandidateOutcome {
  const handoffId = wtPath.slice(wtPath.lastIndexOf("/") + 1);

  // The protection scan could not see every symlink: fail closed for all
  // candidates rather than strip something a symlink still depends on.
  if (ctx.symlinkScanFailed) {
    return { kind: "skip", reason: "unverifiable_activity" };
  }

  const guardReason = stripNodeModulesGuardReason(wtPath, ctx);
  if (guardReason !== null) {
    return { kind: "skip", reason: guardReason };
  }

  if (ctx.handoffReader !== null) {
    const handoff = ctx.handoffReader.get(handoffId);
    if (handoff !== null && ACTIVE_HANDOFF_STATUSES.has(handoff.status)) {
      return { kind: "skip", reason: "active_handoff" };
    }
  }

  if (ctx.liveProbeFailed || isLiveProcessCwd(ctx.liveCwds, wtPath)) {
    return { kind: "skip", reason: "live_process_cwd" };
  }

  if (!gitfileResolvesToWorktreeGitDir(wtPath)) {
    return { kind: "skip", reason: "unverifiable_worktree" };
  }

  const mtimeScan = maxMtimeOutsideNodeModules(wtPath);
  // No readable file outside node_modules, or an unreadable directory hiding
  // unknown activity: fail closed and treat it as NOT idle.
  if (mtimeScan.unreadable || mtimeScan.newestMs === 0) {
    return { kind: "skip", reason: "unverifiable_activity" };
  }
  if (mtimeScan.newestMs > ctx.idleCutoffMs) {
    return { kind: "skip", reason: "recent_activity" };
  }

  const idleDays = (ctx.nowMs - mtimeScan.newestMs) / DAY_MS;
  return { kind: "target", idle_days: Math.floor(idleDays * 10) / 10 };
}

// Fail closed: an unreadable handoff db means the active-handoff guard is
// blind, so the run must abort instead of stripping worktrees that could
// belong to live handoffs.
function openHandoffDb(storageRoot: string | undefined): Database | null {
  if (storageRoot === undefined) return null;
  const db = new Database(resolveStorageDbPath(storageRoot), { readonly: true });
  loadSqliteVec(db);
  return db;
}

async function stripNodeModulesForTargets(
  targets: WorktreeStripTarget[],
  liveCwdProbe: LiveCwdProbe,
): Promise<number> {
  let n_stripped = 0;
  for (const target of targets) {
    const nodeModules = join(target.path, "node_modules");
    try {
      // Re-check at removal time: a process may have moved its cwd in since
      // classification, and a concurrent provisioning step may have replaced
      // the real dir with a symlink. A failing probe fails closed.
      let liveCwds: Set<string>;
      try {
        liveCwds = new Set(await liveCwdProbe());
      } catch {
        process.stderr.write(
          `live-cwd re-check failed before stripping ${target.path}; skipping\n`,
        );
        continue;
      }
      if (isLiveProcessCwd(liveCwds, target.path)) {
        process.stderr.write(`skipping ${target.path}: live process cwd at re-check\n`);
        continue;
      }
      const stats = lstatSync(nodeModules);
      if (stats.isSymbolicLink() || !stats.isDirectory()) continue;
      rmSync(nodeModules, { recursive: true, force: true });
      process.stdout.write(`stripped node_modules: ${target.path}\n`);
      n_stripped++;
    } catch (err) {
      process.stderr.write(`failed to strip ${target.path}: ${String(err)}\n`);
    }
  }
  return n_stripped;
}

export async function runWorktreeStripNodeModules(
  opts: WorktreeStripNodeModulesOpts,
): Promise<WorktreeStripNodeModulesResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const idleCutoffMs = nowMs - opts.idleDays * DAY_MS;
  const targets: WorktreeStripTarget[] = [];
  const skipped: WorktreeStripSkip[] = [];

  const bases = resolveStripBases(opts);
  const protectedRoots = resolveProtectedRoots(opts);
  const worktreeDirs = [...new Set(bases.flatMap((base) => listWorktreeDirs(base, true)))].sort();
  const protectionDirs = [
    ...new Set(bases.flatMap((base) => listWorktreeDirs(base, false))),
  ].sort();
  const symlinkScan = collectNodeModulesSymlinkTargets(protectionDirs);

  const handoffDb = openHandoffDb(opts.storageRoot);
  const handoffReader = handoffDb === null ? null : new HandoffReader({ db: handoffDb });
  const liveCwdProbe = opts.liveCwdProbe ?? collectLiveProcessCwds;
  let liveCwds: Set<string>;
  let liveProbeFailed = false;
  try {
    liveCwds = new Set(await liveCwdProbe());
  } catch {
    // fail closed: unprobed worktrees are treated as in-use
    liveCwds = new Set();
    liveProbeFailed = true;
  }
  const ctx: StripCandidateContext = {
    handoffReader,
    idleCutoffMs,
    idleDays: opts.idleDays,
    liveCwds,
    liveProbeFailed,
    nowMs,
    protectedRoots,
    symlinkScanFailed: symlinkScan.scanFailed,
    symlinkTargets: symlinkScan.targets,
  };

  for (const wtPath of worktreeDirs) {
    const handoffId = wtPath.slice(wtPath.lastIndexOf("/") + 1);
    const outcome = classifyStripCandidate(wtPath, ctx);
    if (outcome.kind === "skip") {
      skipped.push({ handoff_id: handoffId, path: wtPath, reason: outcome.reason });
      continue;
    }
    targets.push({ handoff_id: handoffId, path: wtPath, idle_days: outcome.idle_days });
  }

  let n_stripped = 0;
  if (opts.apply) {
    n_stripped = await stripNodeModulesForTargets(targets, liveCwdProbe);
  }

  handoffDb?.close();
  return { targets, skipped, n_stripped, dry_run: !opts.apply };
}
