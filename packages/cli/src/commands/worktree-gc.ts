import { parseEnv } from "@penumbra/config";
import {
  createWorktreeGcDispatchLivenessProbe,
  defaultProjectRegistryPath,
  HandoffReader,
  type HandoffStatus,
  loadProjectRegistry,
  loadSqliteVec,
  resolveStorageDbPath,
  selectWorktreeGcCandidates,
  type WorktreeGcCandidate,
  type WorktreeHandle,
  WorktreeManager,
} from "@penumbra/core";
import { hooklessGitArgv } from "@penumbra/core/worktree/git-hooks";
import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  assertGitfileGitdirResolves,
  defaultWorktreeRemovabilityProbe,
  GcProbeError,
  GIT_PROBE_TIMEOUT_MS,
  type WorktreeRemovabilityProbe,
} from "./worktree-gc-probes.js";

export { GcProbeError } from "./worktree-gc-probes.js";

const execFileAsync = promisify(execFile);

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // sqlite override is best-effort; ignore failures
}

const DEFAULT_GRACE_MS = 2 * 60 * 60_000;
// Fleet worktrees carry ~35k-file dependency trees; 16 MB was little headroom
// for a worst-case porcelain listing, so the status passes get 64 MB.
const STATUS_PROBE_MAX_BUFFER = 64 * 1024 * 1024;
const ACTIVE_HANDOFF_STATUSES: HandoffStatus[] = ["dispatched", "pending", "approved"];
// node_modules is a build cache at ANY depth (nested workspace mirrors are
// still dependency trees), so it is allowlisted wherever it appears in an
// ignored path.
const ANY_DEPTH_CACHE_SEGMENTS = new Set(["node_modules"]);
// Every other build-cache name only counts at the worktree TOP level: git
// status --ignored collapses ignored directories, so a top-level entry is
// exactly the cache directory itself. A nested `build/`, `dist/`, ...
// directory is not a cache by position and may hold hand-written content.
const TOP_LEVEL_CACHE_SEGMENTS = new Set([
  "dist",
  "build",
  ".turbo",
  "coverage",
  ".cache",
  ".next",
  "target",
  // Fleet worktree build/run caches: per-worktree scratch sqlite stores, the
  // npm and bun caches, and the workspace-local package cache. None of these
  // can hold unlanded human work.
  ".test-storage",
  ".npm",
  ".bun",
  "local_cache",
]);
// Ignored entries matching any of these are also build caches, not work.
// The husky bootstrap dir is reported collapsed to `.husky/` when only `_/`
// inside it is ignored, so the whole dir prefix is allowlisted.
const IGNORED_SUFFIX_ALLOWLIST = [".tsbuildinfo"];
const IGNORED_PREFIX_ALLOWLIST = [".husky/"];

type MaybePromise<T> = T | Promise<T>;
type WorktreeGcManager = {
  listWorktrees(): WorktreeHandle[];
  discoverOrphanWorktrees?(): MaybePromise<{ path: string; handoffId: string }[]>;
  teardownWorktree(
    handoffId: string,
    force?: boolean,
    project_id?: string,
    deleteBranch?: boolean,
    knownPath?: string,
    allowForceRetry?: boolean,
  ): Promise<unknown>;
};

export type LiveCwdProbe = () => MaybePromise<Iterable<string>>;
export type DirtyWorktreeProbe = (worktreePath: string) => MaybePromise<boolean>;

export type WorktreeGcSkipReason =
  | "active_handoff"
  | "dirty_worktree"
  | "live_process_cwd"
  | "unlanded_work"
  // Teardown would refuse the removal (locked worktree, path git does not
  // register, or declared submodules), so classification keeps it too.
  | "locked"
  | "not_registered"
  | "submodules"
  // A safety probe errored (spawn failure, non-zero exit, timeout, buffer
  // overflow): the worktree's state could not be determined, so it is kept.
  | "probe_error"
  // Git state is missing or unreadable entirely (e.g. a gitfile whose
  // gitdir is gone): there is nothing to verify against, so the worktree
  // is kept and reported as unverifiable.
  | "unverifiable";

function probeFailureReason(err: unknown): WorktreeGcSkipReason {
  return err instanceof GcProbeError && err.unverifiable ? "unverifiable" : "probe_error";
}

export interface WorktreeGcSkip {
  handoff_id: string | null;
  path: string;
  reason: WorktreeGcSkipReason;
}

export interface WorktreeGcOpts {
  storageRoot: string;
  apply: boolean;
  gracePeriodMs?: number;
  /** Injectable for testing; defaults to a registry-aware WorktreeManager. */
  worktreeManager?: WorktreeGcManager;
  /** Injectable for testing; defaults to an lsof-based live-cwd scan. */
  liveCwdProbe?: LiveCwdProbe;
  /** Injectable for testing; defaults to `git status --porcelain --ignored`. */
  dirtyWorktreeProbe?: DirtyWorktreeProbe;
  /**
   * Injectable for testing; defaults to a HEAD-reachability probe. Returning
   * true skips the candidate as `unlanded_work`: its HEAD carries commits not
   * reachable from any surviving ref.
   */
  unlandedWorkProbe?: UnlandedWorkProbe;
  /**
   * Injectable for testing; defaults to the teardown removability check run
   * at classification time (locked / not_registered / submodules skips).
   */
  removabilityProbe?: WorktreeRemovabilityProbe;
  projectRegistryPath?: string;
  mainRepoDir?: string;
  rootDir?: string;
}

export type UnlandedWorkProbe = (worktreePath: string) => Promise<boolean>;

// True when the worktree's HEAD carries commits that no surviving ref
// (local branch, tag, or remote-tracking branch — excluding the worktree's
// own checked-out branch) can reach. One `for-each-ref --contains` answers
// that in a single git process no matter how many refs the repo carries.
// Any probe error throws a GcProbeError: an unreadable HEAD is NOT "no
// unique commits", it is "could not determine" and the caller must skip.
export async function defaultUnlandedWorkProbe(
  worktreePath: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!existsSync(worktreePath)) return false;
  let dotGit: ReturnType<typeof lstatSync>;
  try {
    dotGit = lstatSync(join(worktreePath, ".git"));
  } catch {
    // Not a checkout: there is no git state that could carry unlanded work.
    return false;
  }
  if (dotGit.isFile()) assertGitfileGitdirResolves(worktreePath);
  const timeoutMs = opts.timeoutMs ?? GIT_PROBE_TIMEOUT_MS;
  let head: string;
  try {
    head = (
      await execFileAsync("git", hooklessGitArgv(["-C", worktreePath, "rev-parse", "HEAD"]), {
        maxBuffer: 1024 * 1024,
        timeout: timeoutMs,
      })
    ).stdout.trim();
  } catch (err) {
    throw new GcProbeError(`git rev-parse HEAD failed for ${worktreePath}: ${String(err)}`);
  }
  // An empty resolution is "could not determine", never "no unique commits".
  if (head === "") {
    throw new GcProbeError(`git rev-parse HEAD returned no output for ${worktreePath}`);
  }
  let currentBranch: string;
  try {
    currentBranch = (
      await execFileAsync(
        "git",
        hooklessGitArgv(["-C", worktreePath, "branch", "--show-current"]),
        {
          maxBuffer: 1024 * 1024,
          timeout: timeoutMs,
        },
      )
    ).stdout.trim();
  } catch (err) {
    throw new GcProbeError(`git branch --show-current failed for ${worktreePath}: ${String(err)}`);
  }
  const ownBranchRef = currentBranch === "" ? "" : `refs/heads/${currentBranch}`;
  let containing: string;
  try {
    containing = (
      await execFileAsync(
        "git",
        hooklessGitArgv([
          "-C",
          worktreePath,
          "for-each-ref",
          "--contains",
          head,
          "--format=%(refname)",
          "refs/heads",
          "refs/tags",
          "refs/remotes",
        ]),
        { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
      )
    ).stdout;
  } catch (err) {
    throw new GcProbeError(
      `git for-each-ref --contains failed for ${worktreePath}: ${String(err)}`,
    );
  }
  for (const line of containing.split("\n")) {
    const ref = line.trim();
    if (ref === "" || ref === ownBranchRef) continue;
    // A surviving ref reaches this HEAD; the work is not unique to here.
    return false;
  }
  return true;
}

export interface WorktreeGcResult {
  candidates: WorktreeGcCandidate[];
  n_removed: number;
  n_failed: number;
  dry_run: boolean;
  skipped: WorktreeGcSkip[];
}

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
  for (const entry of registry.list()) {
    for (const suffix of ["-worktrees", "-controller-worktrees"]) {
      projectIdByBase.set(`${entry.root_path}${suffix}`, entry.project_id);
    }
  }
  return new WorktreeManager({
    ...(opts.mainRepoDir !== undefined ? { mainRepoDir: opts.mainRepoDir } : {}),
    ...(opts.rootDir !== undefined ? { rootDir: opts.rootDir } : {}),
    resolveProjectRoot: (project_id: string): string | undefined =>
      registry.get(project_id)?.root_path,
    discoveryBases,
    protectedRoots,
    discoveryOnly: true,
    resolveProjectIdForBase: (base: string): string | undefined => projectIdByBase.get(base),
  });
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
  for (const entry of registry.list()) {
    for (const suffix of ["-worktrees", "-controller-worktrees"]) {
      discoveryBases.push(`${entry.root_path}${suffix}`);
    }
    protectedRoots.add(entry.root_path);
    if (entry.canonical_root_path !== undefined) protectedRoots.add(entry.canonical_root_path);
  }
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

function resolveGcWorktreeManager(opts: WorktreeGcOpts): WorktreeGcManager {
  if (opts.worktreeManager !== undefined) return opts.worktreeManager;
  return createGcWorktreeManager({
    ...(opts.mainRepoDir !== undefined ? { mainRepoDir: opts.mainRepoDir } : {}),
    ...(opts.projectRegistryPath !== undefined
      ? { projectRegistryPath: opts.projectRegistryPath }
      : {}),
    ...(opts.rootDir !== undefined ? { rootDir: opts.rootDir } : {}),
  });
}

// `lsof -F pcn` emits one `n<cwd>` line per process holding the descriptor;
// the path lives on the `n` lines, never on `p`/`c` lines.
export function parseLsofCwdOutput(stdout: string): Set<string> {
  const cwds = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("n") || line.length <= 1) continue;
    const value = line.slice(1);
    if (value.startsWith("/")) cwds.add(value);
  }
  return cwds;
}

// Fail closed: a missing, erroring, or hung lsof must never collapse into an
// empty set that would mark every worktree as unused. Callers catch the
// rejection (the 60s bound turns a hang into one) and treat every candidate
// as in-use.
export async function collectLiveProcessCwds(
  timeoutMs: number = GIT_PROBE_TIMEOUT_MS,
): Promise<Set<string>> {
  const { stdout } = await execFileAsync("lsof", ["-a", "-d", "cwd", "-F", "pcn"], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
  return parseLsofCwdOutput(stdout);
}

export function isLiveProcessCwd(cwds: Iterable<string>, worktreePath: string): boolean {
  let resolved = worktreePath;
  try {
    resolved = realpathSync(worktreePath);
  } catch {
    // path may not exist yet; compare the raw path only
  }
  const prefix = resolved.endsWith("/") ? resolved : `${resolved}/`;
  for (const cwd of cwds) {
    if (cwd === resolved || cwd === worktreePath || cwd.startsWith(prefix)) return true;
  }
  return false;
}

type LiveCwdCheck = "live" | "clear" | "failed";

async function checkLiveCwd(probe: LiveCwdProbe, worktreePath: string): Promise<LiveCwdCheck> {
  let cwds: Iterable<string>;
  try {
    cwds = await probe();
  } catch {
    // fail closed: an unprobed worktree is treated as in-use
    return "failed";
  }
  return isLiveProcessCwd(cwds, worktreePath) ? "live" : "clear";
}

function ignoredEntryIsKnownCache(entry: string): boolean {
  const normalized = entry.trim().replace(/\/+$/, "");
  if (normalized.length === 0) return false;
  const segments = normalized.split("/");
  if (segments.some((segment) => ANY_DEPTH_CACHE_SEGMENTS.has(segment))) return true;
  const top = segments[0];
  if (top !== undefined && TOP_LEVEL_CACHE_SEGMENTS.has(top)) return true;
  if (IGNORED_SUFFIX_ALLOWLIST.some((suffix) => normalized.endsWith(suffix))) return true;
  return IGNORED_PREFIX_ALLOWLIST.some((prefix) => `${normalized}/`.startsWith(prefix));
}

// A `.git` gitfile only carries queryable git state when its gitdir exists;
// a missing gitdir, an unparseable gitfile, or an unreadable one is
// unverifiable — never "clean". Throws GcProbeError(unverifiable).
// Fail closed on probe errors (spawn failure, non-zero exit, maxBuffer
// overflow, index locks, permission glitches): an unverifiable worktree is
// skipped with probe_error/unverifiable, never treated as clean. The one
// exception is a path with no `.git` entry at all — there is no git state
// there that could be dirty, and teardown will report the removal failure
// itself.
export async function gitStatusIsDirty(
  worktreePath: string,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!existsSync(worktreePath)) return false;
  let dotGit: ReturnType<typeof lstatSync>;
  try {
    dotGit = lstatSync(join(worktreePath, ".git"));
  } catch {
    // No .git entry: not a checkout, nothing here could be dirty.
    return false;
  }
  if (dotGit.isFile()) {
    assertGitfileGitdirResolves(worktreePath);
  } else if (!dotGit.isDirectory()) {
    throw new GcProbeError(`cannot read .git at ${worktreePath}`, { unverifiable: true });
  }
  const timeoutMs = opts.timeoutMs ?? GIT_PROBE_TIMEOUT_MS;
  // status.showUntrackedFiles=no and --ignore-submodules defaults can hide
  // real work from a plain porcelain status, so both are forced open here.
  // Two separate status calls keep the output bounded: a fleet worktree's
  // ignored node_modules tree is ~3.1 MB when listed file-by-file, so
  // tracked+untracked (`--untracked-files=all`) and ignored entries are
  // never enumerated in one pass. The ignored pass uses traditional mode,
  // which collapses ignored directories to directory-level entries.
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      hooklessGitArgv([
        "--no-optional-locks",
        "-c",
        "status.showUntrackedFiles=all",
        "-C",
        worktreePath,
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ]),
      { maxBuffer: STATUS_PROBE_MAX_BUFFER, timeout: timeoutMs },
    ));
  } catch (err) {
    throw new GcProbeError(`git status failed for ${worktreePath}: ${String(err)}`);
  }
  if (statusOutputContainsWork(stdout)) return true;
  let ignoredStdout: string;
  try {
    ({ stdout: ignoredStdout } = await execFileAsync(
      "git",
      hooklessGitArgv([
        "--no-optional-locks",
        "-C",
        worktreePath,
        "status",
        "--porcelain",
        "--ignored=traditional",
        "--untracked-files=normal",
      ]),
      { maxBuffer: STATUS_PROBE_MAX_BUFFER, timeout: timeoutMs },
    ));
  } catch (err) {
    throw new GcProbeError(`git status --ignored failed for ${worktreePath}: ${String(err)}`);
  }
  if (ignoredStatusOutputContainsWork(ignoredStdout)) return true;
  // assume-unchanged / skip-worktree index bits hide local edits from status
  // entirely; `git ls-files -v` is the only way to see they are set.
  let lsFiles: string;
  try {
    ({ stdout: lsFiles } = await execFileAsync(
      "git",
      hooklessGitArgv(["--no-optional-locks", "-C", worktreePath, "ls-files", "-v", "-z"]),
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
    ));
  } catch (err) {
    throw new GcProbeError(`git ls-files -v failed for ${worktreePath}: ${String(err)}`);
  }
  return lsFilesHasHiddenBit(lsFiles);
}

// A lowercase tag letter marks assume-unchanged and `S` marks skip-worktree;
// either bit means git status may be hiding local edits to that path.
function lsFilesHasHiddenBit(stdout: string): boolean {
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    const tag = record.charAt(0);
    if (tag === "S" || /[a-z]/.test(tag)) return true;
  }
  return false;
}

// Output of the tracked+untracked status pass: this call never lists
// ignored files, so every reported entry is work.
function statusOutputContainsWork(stdout: string): boolean {
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    if (!line.startsWith("!! ")) return true;
    if (!ignoredEntryIsKnownCache(line.slice(3))) return true;
  }
  return false;
}

// Output of the ignored-only pass: directory-level `!!` entries, each judged
// against the known build-cache allowlist.
function ignoredStatusOutputContainsWork(stdout: string): boolean {
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    if (!line.startsWith("!! ")) continue;
    if (!ignoredEntryIsKnownCache(line.slice(3))) return true;
  }
  return false;
}

async function enumerateGcCandidates(args: {
  storageRoot: string;
  gracePeriodMs: number;
  nowMs: number;
  worktreeManager: WorktreeGcManager;
}): Promise<WorktreeGcCandidate[]> {
  const db = new Database(resolveStorageDbPath(args.storageRoot), { readonly: true });
  try {
    loadSqliteVec(db);
    const handoffReader = new HandoffReader({ db });
    const handles = args.worktreeManager.listWorktrees();
    const orphanHandles = (await args.worktreeManager.discoverOrphanWorktrees?.()) ?? [];
    return selectWorktreeGcCandidates({
      trackedHandles: handles,
      orphanHandles,
      handoffReader,
      gracePeriodMs: args.gracePeriodMs,
      nowMs: args.nowMs,
      dispatchLiveness: createWorktreeGcDispatchLivenessProbe(db),
    });
  } finally {
    db.close();
  }
}

function recordGcEvent(db: Database, candidate: WorktreeGcCandidate): void {
  db.query<unknown, [string, string, string]>(
    `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts, meta_json)
     VALUES (?, NULL, 'cli-gc', 'worktree.gc', ?, ?)`,
  ).run(
    candidate.handoff_id,
    new Date().toISOString(),
    JSON.stringify({
      handoff_id: candidate.handoff_id,
      branch_name: candidate.branch,
      status: candidate.status,
      age_ms: candidate.age_ms,
      reason: candidate.reason,
    }),
  );
}

async function gcSkipReasonFor(
  candidate: WorktreeGcCandidate,
  liveCwdProbe: LiveCwdProbe,
  dirtyWorktreeProbe: DirtyWorktreeProbe,
  unlandedWorkProbe: UnlandedWorkProbe | undefined,
  removabilityProbe: WorktreeRemovabilityProbe,
): Promise<WorktreeGcSkipReason | null> {
  const live = await checkLiveCwd(liveCwdProbe, candidate.path);
  if (live !== "clear") return "live_process_cwd";
  try {
    // Removability first: a path git cannot resolve at all would otherwise
    // fail the content probes and mask the accurate not_registered reason.
    const blocker = await removabilityProbe(candidate.path);
    if (blocker !== null) return blocker;
    if (await dirtyWorktreeProbe(candidate.path)) return "dirty_worktree";
    if (unlandedWorkProbe !== undefined && (await unlandedWorkProbe(candidate.path))) {
      return "unlanded_work";
    }
  } catch (err) {
    return probeFailureReason(err);
  }
  return null;
}

// Classification variant: the live-cwd scan runs once for the whole pass,
// so `null` means the probe failed and every candidate is treated as in use.
async function gcSkipReasonWithLiveCwds(
  candidate: WorktreeGcCandidate,
  liveCwds: Iterable<string> | null,
  dirtyWorktreeProbe: DirtyWorktreeProbe,
  unlandedWorkProbe: UnlandedWorkProbe | undefined,
  removabilityProbe: WorktreeRemovabilityProbe,
): Promise<WorktreeGcSkipReason | null> {
  if (liveCwds === null || isLiveProcessCwd(liveCwds, candidate.path)) {
    return "live_process_cwd";
  }
  try {
    // Removability first: a path git cannot resolve at all would otherwise
    // fail the content probes and mask the accurate not_registered reason.
    const blocker = await removabilityProbe(candidate.path);
    if (blocker !== null) return blocker;
    if (await dirtyWorktreeProbe(candidate.path)) return "dirty_worktree";
    if (unlandedWorkProbe !== undefined && (await unlandedWorkProbe(candidate.path))) {
      return "unlanded_work";
    }
  } catch (err) {
    return probeFailureReason(err);
  }
  return null;
}

function isNoopTeardown(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  return "worktreeRemoved" in result && result.worktreeRemoved === false;
}

async function applyGcCandidates(args: {
  opts: WorktreeGcOpts;
  storageRoot: string;
  candidates: WorktreeGcCandidate[];
  skipped: WorktreeGcSkip[];
}): Promise<{ n_removed: number; n_failed: number }> {
  const dirtyWorktreeProbe = args.opts.dirtyWorktreeProbe ?? gitStatusIsDirty;
  const liveCwdProbe = args.opts.liveCwdProbe ?? collectLiveProcessCwds;
  const writableDb = new Database(resolveStorageDbPath(args.storageRoot));
  let n_removed = 0;
  let n_failed = 0;
  try {
    loadSqliteVec(writableDb);
    const gcManager = resolveGcWorktreeManager(args.opts);
    const handoffReader = new HandoffReader({ db: writableDb });

    for (const candidate of args.candidates) {
      try {
        const activeHandoff = handoffReader
          .listByStatus({ statuses: ACTIVE_HANDOFF_STATUSES })
          .find((handoff) => handoff.handoff_id === candidate.handoff_id);
        if (activeHandoff !== undefined) {
          args.skipped.push({
            handoff_id: candidate.handoff_id,
            path: candidate.path,
            reason: "active_handoff",
          });
          process.stdout.write(
            `skipped worktree ${candidate.handoff_id}: handoff active again (${candidate.path})\n`,
          );
          continue;
        }
        // Re-check dirtiness, live cwds and unlanded HEAD immediately before
        // removal: state can change between enumeration and teardown.
        const recheckReason = await gcSkipReasonFor(
          candidate,
          liveCwdProbe,
          dirtyWorktreeProbe,
          args.opts.unlandedWorkProbe ?? defaultUnlandedWorkProbe,
          args.opts.removabilityProbe ?? defaultWorktreeRemovabilityProbe,
        );
        if (recheckReason !== null) {
          args.skipped.push({
            handoff_id: candidate.handoff_id,
            path: candidate.path,
            reason: recheckReason,
          });
          process.stdout.write(
            `skipped worktree ${candidate.handoff_id}: ${recheckReason} at re-check (${candidate.path})\n`,
          );
          continue;
        }

        // Non-force, no --force retry: a dirty or busy worktree must fail
        // loudly instead of being bulldozed.
        const result = await gcManager.teardownWorktree(
          candidate.handoff_id,
          /*force=*/ false,
          undefined,
          /*deleteBranch=*/ true,
          candidate.path,
          /*allowForceRetry=*/ false,
        );
        if (isNoopTeardown(result)) {
          process.stdout.write(
            `teardown reported no-op for worktree ${candidate.handoff_id}; not counted (${candidate.path})\n`,
          );
          continue;
        }
        recordGcEvent(writableDb, candidate);
        process.stdout.write(
          `reaped worktree ${candidate.handoff_id}: ${candidate.reason} (${candidate.path})\n`,
        );
        n_removed++;
      } catch (err) {
        process.stderr.write(
          `failed to reap worktree ${candidate.handoff_id} (${candidate.path}): ${String(err)}\n`,
        );
        n_failed++;
      }
    }
  } finally {
    writableDb.close();
  }
  return { n_removed, n_failed };
}

export async function runWorktreeGc(opts: WorktreeGcOpts): Promise<WorktreeGcResult> {
  const { storageRoot, apply } = opts;
  const gracePeriodMs = opts.gracePeriodMs ?? DEFAULT_GRACE_MS;
  const nowMs = Date.now();
  const skipped: WorktreeGcSkip[] = [];
  const worktreeManager = resolveGcWorktreeManager(opts);

  const candidates = await enumerateGcCandidates({
    storageRoot,
    gracePeriodMs,
    nowMs,
    worktreeManager,
  });

  const liveCwdProbe = opts.liveCwdProbe ?? collectLiveProcessCwds;
  const dirtyWorktreeProbe = opts.dirtyWorktreeProbe ?? gitStatusIsDirty;
  const unlandedWorkProbe = opts.unlandedWorkProbe ?? defaultUnlandedWorkProbe;
  const removabilityProbe = opts.removabilityProbe ?? defaultWorktreeRemovabilityProbe;

  // lsof is scanned once for the whole classification pass; the apply path
  // re-probes each candidate immediately before deleting it.
  let liveCwds: Iterable<string> | null;
  try {
    liveCwds = await liveCwdProbe();
  } catch {
    liveCwds = null;
  }

  // Dirty, live-cwd and unlanded-HEAD guards run in dry run too, so what the
  // dry run prints is exactly what --apply would act on; skipped paths stay
  // out of the candidate list and are reported separately with their reasons.
  const eligible: WorktreeGcCandidate[] = [];
  for (const candidate of candidates) {
    const reason = await gcSkipReasonWithLiveCwds(
      candidate,
      liveCwds,
      dirtyWorktreeProbe,
      unlandedWorkProbe,
      removabilityProbe,
    );
    if (reason !== null) {
      skipped.push({ handoff_id: candidate.handoff_id, path: candidate.path, reason });
      continue;
    }
    eligible.push(candidate);
  }

  let n_removed = 0;
  let n_failed = 0;
  if (apply) {
    ({ n_removed, n_failed } = await applyGcCandidates({
      opts,
      storageRoot,
      candidates: eligible,
      skipped,
    }));
  }

  return { candidates: eligible, n_removed, n_failed, dry_run: !apply, skipped };
}
