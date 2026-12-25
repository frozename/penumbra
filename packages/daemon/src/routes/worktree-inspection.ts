import type { Services, WorktreeHandle } from "@penumbra/core";

import { hooklessGitEnv } from "@penumbra/core/worktree/git-hooks";
import { execFile as execFileCb } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);
const INSPECTION_TIMEOUT_MS = 5_000;
const MIN_INSPECTION_TIMEOUT_MS = 1_000;
const MAX_INSPECTION_TIMEOUT_MS = 120_000;
const COMMAND_MAX_BUFFER_BYTES = 64 * 1024;
const DIFF_MAX_BYTES = 10 * 1024;
const LOG_MAX_BYTES = 8 * 1024;
const TRUNCATION_MARKER = "\n... [truncated]";

const WORKTREE_STATUS_PATHS = [
  ".",
  ":(exclude)node_modules",
  ":(exclude)packages/*/node_modules",
  ":(exclude).test-storage",
] as const;

// The inspection commands run under the Git configuration the daemon runs with
// (system, user and the repository's own), and their output is parsed or
// returned. Each command is therefore pinned to Git's default output format, so
// that the settings listed below change neither the response nor what a saved
// diff applies to. Every value is Git's default, which keeps the output under
// default configuration byte for byte what it was, and every option exists in
// Git 2.31, the oldest version the hook fence works on.
//
// Settings covered, by command, with the pin where it is not the obvious one:
//   diff:   diff.noprefix, diff.mnemonicPrefix, diff.srcPrefix, diff.dstPrefix;
//           color.ui, color.diff; diff.context; diff.interHunkContext;
//           diff.renames (--find-renames: renames, not copies); diff.algorithm;
//           diff.indentHeuristic; diff.submodule; diff.orderFile (-O/dev/null);
//           diff.external; textconv filters; diff.suppressBlankEmpty,
//           diff.ignoreSubmodules, diff.default.binary, core.quotePath,
//           core.abbrev and core.bigFileThreshold (-c); the GIT_DIFF_OPTS
//           environment variable (emptied by the default runner).
//   status: color.ui, color.status (-c color.status); status.branch;
//           status.renames, diff.renames (-c status.renames: renames, not
//           copies); status.showUntrackedFiles; core.quotePath,
//           diff.ignoreSubmodules (-c).
//   log:    color.ui; log.decorate; log.showSignature; i18n.logOutputEncoding,
//           i18n.commitEncoding (--encoding); core.abbrev (-c).
//   reflog: log.showSignature.
// rev-parse, symbolic-ref and merge-base print object ids, a ref name and a
// path, which none of the settings above changes; they carry no pin.
//
// Not pinned: diff.renameLimit and status.renameLimit; diff.default.xfuncname
// and diff.default.funcname, the hunk header pattern of the built-in default
// diff driver, which no value sets back to Git's own rule; Git attributes and
// the diff drivers they select; a submodule's own ignore setting, from
// .gitmodules or submodule.<name>.ignore: "all" leaves the submodule out of
// the diff, and "all", "dirty" and "untracked" hide changes from git status
// and so from dirty. Not examined: settings that decide which files git status
// reports as changed or untracked, and any setting not named here.
//
// Settings with no command-line switch are pinned with -c, which outranks the
// configuration files and the GIT_CONFIG_* environment entries. core.fsmonitor
// is the one entry that is not a format pin: it keeps Git from running a
// configured fsmonitor command. status.renames is pinned here and not with
// --find-renames, which only raises rename detection to renames and leaves a
// configured copy detection on; it outranks diff.renames in git status.
// diff.default.binary configures the built-in default diff driver, which
// every path without a diff attribute uses. diff.ignoreSubmodules is pinned
// here and not with --ignore-submodules, which would also override a
// submodule's own ignore setting and so change the diff under default
// configuration.
const PINNED_GIT_CONFIG = [
  "core.fsmonitor=false",
  "core.quotePath=true",
  "core.abbrev=auto",
  "core.bigFileThreshold=512m",
  "color.status=false",
  "status.renames=true",
  "diff.suppressBlankEmpty=false",
  "diff.ignoreSubmodules=none",
  "diff.default.binary=auto",
].flatMap((setting) => ["-c", setting]);

// Explicit prefixes rather than --default-prefix, which needs Git 2.41; they
// override the prefix settings on older versions too.
const DIFF_FORMAT_ARGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--unified=3",
  "--inter-hunk-context=0",
  "--find-renames",
  "--diff-algorithm=myers",
  "--indent-heuristic",
  "--submodule=short",
  "-O/dev/null",
] as const;

const LOG_FORMAT_ARGS = [
  "--oneline",
  "--no-color",
  "--no-decorate",
  "--no-show-signature",
  "--encoding=UTF-8",
] as const;

// status.branch would add a "## <branch>" line, which reads as a dirty worktree.
const STATUS_FORMAT_ARGS = ["--short", "--no-branch", "--untracked-files=all"] as const;

export type WorktreeInspection = {
  worktree: WorktreeHandle;
  diff_against_main: string;
  branch_log: string;
  head_sha: string;
  branch_name: string;
  base_ref: string;
  /**
   * Full object id base_ref resolved to at inspection time. The log is
   * base_sha..head_sha; the diff starts at merge_base_sha, not here.
   */
  base_sha: string;
  /**
   * Merge base of base_sha and head_sha: the revision diff_against_main is
   * taken from, so the one a saved diff applies to. It differs from base_sha
   * once base_ref has advanced past the fork point. Omitted when the
   * merge-base lookup failed.
   *
   * diff_against_main is a usable patch on top of it only when all four hold:
   * - dirty is false. The diff holds committed changes only; a dirty
   *   worktree's uncommitted changes are listed after it in an appended
   *   "# git status --short" block, as paths without content, so the diff then
   *   reproduces head_sha and not the files in the worktree.
   * - truncation.diff_against_main is false. A diff over the size limit is
   *   cut, and git apply does not always reject a cut diff: it can apply and
   *   leave out everything after the cut, and a cut inside an added line that
   *   ends a hunk also writes that line short.
   * - The diff has no "Binary files ... differ" line. It is taken without
   *   --binary, so a binary change is that one line with no content and no
   *   field reports it. git apply rejects such a diff, because its index
   *   lines hold abbreviated object ids.
   * - The text the diff covers is valid UTF-8. Git's output is decoded as
   *   UTF-8, so any other byte sequence becomes U+FFFD and no field reports
   *   it. git apply rejects the diff only when a context or removed line held
   *   such bytes; in an added line the diff applies and writes U+FFFD where
   *   head_sha has the original bytes.
   *
   * For the settings the comment on PINNED_GIT_CONFIG lists as covered, the
   * four conditions are enough whatever the Git configuration the daemon runs
   * with (system, user and the repository's own) says: the diff format is
   * pinned to Git's defaults. The paths carry the a/ and b/ prefixes, there
   * are no colour escape sequences and each hunk has three lines of context,
   * so diff.noprefix, diff.srcPrefix, diff.dstPrefix, color.ui, color.diff
   * and diff.context no longer change what git apply does with the diff.
   * That comment also lists the settings not pinned and what was not
   * examined. One of those not pinned makes the four conditions not enough,
   * without an error: a submodule whose own ignore setting is "all"
   * (.gitmodules or submodule.<name>.ignore) is left out of the diff, and
   * out of git status, so its uncommitted changes do not set dirty.
   */
  merge_base_sha?: string;
  base_scope: "task" | "stack" | "fallback";
  base_fallback: boolean;
  base_attempted_ref: string;
  base_fallback_reason: "unresolvable" | "rejected_ref" | "chain_limit" | null;
  dirty: boolean;
  truncation: {
    diff_against_main: boolean;
    branch_log: boolean;
    total: boolean;
  };
};

/**
 * Cheap fields from the first snapshot, returned with an `inspection_failed`
 * deadline error that hit after that snapshot passed its identity checks.
 * `verified` is always false: the post-diff recheck did not complete, so the
 * worktree may have moved since these values were read.
 * The base fields are present together and only once the base resolved;
 * a deadline during base resolution returns none of them. merge_base_sha
 * comes only with them, and is absent when the deadline hit during the
 * merge-base lookup or that lookup failed.
 */
export type WorktreeInspectionPartial = {
  head_sha: string;
  branch_name: string;
  dirty: boolean;
  base_ref?: string;
  base_sha?: string;
  merge_base_sha?: string;
  base_scope?: WorktreeInspection["base_scope"];
  base_fallback?: boolean;
  base_attempted_ref?: string;
  base_fallback_reason?: "unresolvable" | "rejected_ref" | "chain_limit" | null;
  verified: false;
};

export type WorktreeInspectionResult =
  | { ok: true; inspection: WorktreeInspection }
  | {
      ok: false;
      code: "not_found" | "inspection_failed";
      message: string;
      partial?: WorktreeInspectionPartial;
    };

export type WorktreeInspectionCommandRunner = (
  args: readonly string[],
  opts: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export type WorktreeInspectionOptions = {
  expectedProjectId?: string;
  deadline?: () => { remaining_ms: number | null; expired: boolean };
  runGit?: WorktreeInspectionCommandRunner;
  /** Inspection budget in ms; defaults to resolveInspectionTimeoutMs(). */
  inspectionTimeoutMs?: number;
};

/**
 * #263: the default inspection budget. PENUMBRA_WORKTREE_INSPECTION_TIMEOUT_MS is
 * used when it is a whole number of milliseconds from 1000 to 120000; unset,
 * blank or any other value falls back to 5000.
 */
export function resolveInspectionTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PENUMBRA_WORKTREE_INSPECTION_TIMEOUT_MS?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) return INSPECTION_TIMEOUT_MS;
  const value = Number(raw);
  return value >= MIN_INSPECTION_TIMEOUT_MS && value <= MAX_INSPECTION_TIMEOUT_MS
    ? value
    : INSPECTION_TIMEOUT_MS;
}

// A caller deadline (options.deadline) still caps the budget, so a larger
// configured value has no effect where the caller's own deadline is shorter,
// such as a workflow run close to its end.
function boundInspectionBudget(
  configuredMs: number,
  callerRemainingMs: number | null | undefined,
): number {
  return callerRemainingMs === null || callerRemainingMs === undefined
    ? configuredMs
    : Math.min(configuredMs, callerRemainingMs);
}

const defaultRunGit: WorktreeInspectionCommandRunner = async (args, opts) => {
  // Inspection runs `git status` inside the agent worktree, which refreshes a
  // stale index and can fire post-index-change, so the default env carries
  // the hook fence; optional locks are skipped to not block on a concurrent
  // agent write. GIT_DIFF_OPTS outranks even an explicit --unified, so it is
  // emptied, which Git reads as unset.
  return await execFile("git", [...args], {
    ...opts,
    encoding: "utf8",
    env: { ...hooklessGitEnv(), GIT_OPTIONAL_LOCKS: "0", GIT_DIFF_OPTS: "" },
  });
};

class InspectionDeadlineError extends Error {
  readonly step: string | undefined;

  constructor(step?: string) {
    super("worktree inspection deadline expired");
    this.step = step;
  }
}

type InspectionPhase = "snapshot" | "base" | "merge-base" | "diff" | "log" | "recheck";

function deadlineMessage(step: string, elapsedMs: number, budgetMs: number): string {
  return `worktree inspection deadline expired during ${step} after ${String(elapsedMs)} ms (budget ${String(budgetMs)} ms)`;
}

function inspectionErrorMessage(
  err: unknown,
  lastStep: string | undefined,
  phase: InspectionPhase,
  elapsedMs: number,
  budgetMs: number,
): string {
  if (err instanceof InspectionDeadlineError) {
    return deadlineMessage(err.step ?? lastStep ?? phase, elapsedMs, budgetMs);
  }
  return errorMessage(err);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function inspectionFailure(message: string): WorktreeInspectionResult {
  return { ok: false, code: "inspection_failed", message };
}

function projectMatchesExpected(actual: string | null, expected: string | undefined): boolean {
  return expected === undefined || actual === expected;
}

const INSPECTION_BASE_REF_RE = /^[\w.][\w./+@-]{0,199}$/;
const FULL_OBJECT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_BASE_CHAIN = 16;

type InspectionBaseFields = Pick<
  WorktreeInspection,
  | "base_ref"
  | "base_sha"
  | "merge_base_sha"
  | "base_scope"
  | "base_fallback"
  | "base_attempted_ref"
  | "base_fallback_reason"
>;

type InspectionGit = {
  run: (args: readonly string[]) => Promise<string>;
  budgetSpent: () => boolean;
};

type InspectionFallbackReason = "unresolvable" | "rejected_ref" | "chain_limit";

type ResolvedInspectionBase = {
  baseRef: string;
  baseSha: string;
  attemptedRef: string;
  fallbackReason: InspectionFallbackReason | null;
};

// fix-until-green rounds and stacked plan tasks set branch_base to the previous
// handoff's branch, which dispatch_land may later delete. Follow the chain to the
// root dispatch base so inspection always sees the full task delta. Only follow an
// owner in the same project (findByBranchName is unscoped, so a stray row from
// another project must not redirect the diff); a cycle or chain-limit exhaustion is
// reported as exhausted so the caller falls back to main rather than a still-owned ref.
// MAX_BASE_CHAIN bounds owned links, so the unowned root a full-length chain points at
// still resolves.
function rootInspectionBase(
  services: Services,
  branchBase: string | null | undefined,
  projectId: string | null,
): { ref: string; exhausted: boolean } {
  let ref = branchBase ?? "main";
  const seen = new Set<string>();
  while (!seen.has(ref)) {
    seen.add(ref);
    const owner = services.handoffReader.findByBranchName(ref);
    if (owner?.project_id !== projectId) return { ref, exhausted: false };
    if (seen.size > MAX_BASE_CHAIN) return { ref, exhausted: true };
    ref = owner.branch_base ?? "main";
  }
  return { ref, exhausted: true };
}

function inspectionScope(
  baseRef: string,
  taskBase: string,
  fallback: InspectionFallbackReason | null,
): WorktreeInspection["base_scope"] {
  if (fallback !== null) return "fallback";
  return baseRef === taskBase ? "task" : "stack";
}

function isInspectableRef(ref: string): boolean {
  return INSPECTION_BASE_REF_RE.test(ref) && !ref.includes("..") && ref !== "HEAD" && ref !== "@";
}

// execFile marks a child it killed itself with killed: true; that is the command
// timeout here, except for the maxBuffer overflow kill, which carries its own code.
function killedByTimeout(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "killed" in err &&
    err.killed === true &&
    !("code" in err && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
  );
}

async function runInspectionGit(
  runGit: WorktreeInspectionCommandRunner,
  canonicalPath: string,
  args: readonly string[],
  step: string,
  remainingMs: () => number,
): Promise<string> {
  const timeout = remainingMs();
  if (timeout <= 0) throw new InspectionDeadlineError(step);
  try {
    const result = await runGit([...PINNED_GIT_CONFIG, "-C", canonicalPath, ...args], {
      timeout,
      maxBuffer: COMMAND_MAX_BUFFER_BYTES,
    });
    return result.stdout;
  } catch (err) {
    if (killedByTimeout(err)) throw new InspectionDeadlineError(step);
    throw err;
  }
}

async function tryRevParse(git: InspectionGit, ref: string): Promise<string | undefined> {
  try {
    return (await git.run(["rev-parse", "--verify", `${ref}^{commit}`])).trim();
  } catch (err) {
    // A spent budget is not a missing ref; swallowing it would report the deadline
    // as "no inspection base resolves". The budget can also run out while rev-parse
    // is running, in which case the timeout kills the child and execFile rejects
    // with a plain error rather than InspectionDeadlineError.
    if (err instanceof InspectionDeadlineError) throw err;
    if (git.budgetSpent() || killedByTimeout(err)) throw new InspectionDeadlineError();
    return undefined;
  }
}

async function resolveMainSha(git: InspectionGit, triedRefs: readonly string[]): Promise<string> {
  const mainSha = await tryRevParse(git, "main");
  if (mainSha === undefined) {
    throw new Error(`no inspection base resolves (tried ${[...triedRefs, "main"].join(", ")})`);
  }
  return mainSha;
}

async function fallbackToMain(
  git: InspectionGit,
  attemptedRef: string,
  reason: InspectionFallbackReason,
  triedRefs: readonly string[],
): Promise<ResolvedInspectionBase> {
  const baseSha = await resolveMainSha(git, triedRefs);
  return { baseRef: "main", baseSha, attemptedRef, fallbackReason: reason };
}

async function resolveInspectionBase(
  git: InspectionGit,
  root: { ref: string; exhausted: boolean },
): Promise<ResolvedInspectionBase> {
  const attemptedRef = root.ref;
  if (root.exhausted) {
    return await fallbackToMain(git, attemptedRef, "chain_limit", []);
  }
  if (root.ref === "main") {
    const baseSha = await resolveMainSha(git, []);
    return { baseRef: "main", baseSha, attemptedRef, fallbackReason: null };
  }
  if (!isInspectableRef(root.ref)) {
    return await fallbackToMain(git, attemptedRef, "rejected_ref", []);
  }
  const sha = await tryRevParse(git, root.ref);
  if (sha !== undefined) {
    return { baseRef: root.ref, baseSha: sha, attemptedRef, fallbackReason: null };
  }
  return await fallbackToMain(git, attemptedRef, "unresolvable", [root.ref]);
}

// `git diff A...B` is `git diff $(git merge-base A B) B`, so this is the revision
// the returned diff starts from. Git computes it inside the diff without printing
// it, so reporting it takes one more spawn; both arguments are full object ids.
// The lookup never fails the inspection: no merge base (exit 1), any other Git
// error or an output that is not a full object id leaves the field out, and the
// diff that follows reports a real problem as before. Only a command killed by
// the timeout is a deadline. A budget already spent does not start the lookup,
// so the diff step still reports that deadline.
async function tryMergeBase(
  git: InspectionGit,
  baseSha: string,
  headSha: string,
): Promise<string | undefined> {
  if (git.budgetSpent()) return undefined;
  try {
    const mergeBase = (await git.run(["merge-base", baseSha, headSha])).trim();
    return FULL_OBJECT_ID_RE.test(mergeBase) ? mergeBase : undefined;
  } catch (err) {
    if (err instanceof InspectionDeadlineError) throw err;
    if (git.budgetSpent() || killedByTimeout(err)) throw new InspectionDeadlineError();
    return undefined;
  }
}

function withMergeBase(
  base: InspectionBaseFields,
  mergeBaseSha: string | undefined,
): InspectionBaseFields {
  return mergeBaseSha === undefined ? base : { ...base, merge_base_sha: mergeBaseSha };
}

function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  const input = Buffer.from(value);
  if (input.byteLength <= maxBytes) return { value, truncated: false };
  const marker = Buffer.from(TRUNCATION_MARKER);
  let end = maxBytes - marker.byteLength;
  while (end > 0 && (input[end] ?? 0) >> 6 === 0b10) end -= 1;
  return {
    value: `${input.subarray(0, end).toString("utf8")}${TRUNCATION_MARKER}`,
    truncated: true,
  };
}

type GitSnapshot = {
  canonicalTopLevel: string;
  headSha: string;
  branchName: string;
  branchReflog: string;
  status: string;
};

function sameHandle(left: WorktreeHandle, right: WorktreeHandle): boolean {
  return (
    left.handoffId === right.handoffId &&
    left.path === right.path &&
    left.branchName === right.branchName &&
    left.projectId === right.projectId
  );
}

function hasUsableBranchReflogIdentity(
  branchReflog: string,
  headSha: string,
  branchName: string,
): boolean {
  const headSeparator = branchReflog.indexOf(":");
  const selectorSeparator = branchReflog.indexOf(":", headSeparator + 1);
  if (headSeparator <= 0 || selectorSeparator <= headSeparator + 1) return false;
  const reflogHead = branchReflog.slice(0, headSeparator);
  const reflogSelector = branchReflog.slice(headSeparator + 1, selectorSeparator);
  const reflogEntry = branchReflog.slice(selectorSeparator + 1);
  return (
    reflogHead === headSha &&
    reflogEntry.length > 0 &&
    (reflogSelector === `${branchName}@{0}` || reflogSelector === `refs/heads/${branchName}@{0}`)
  );
}

function initialSnapshotFailure(
  snapshot: GitSnapshot,
  canonicalPath: string,
  worktree: WorktreeHandle,
): string | null {
  if (snapshot.canonicalTopLevel !== canonicalPath) {
    return "worktree path is not the canonical Git top-level";
  }
  if (!FULL_OBJECT_ID_RE.test(snapshot.headSha)) {
    return "worktree HEAD is not a full Git object id";
  }
  if (snapshot.branchName !== worktree.branchName) {
    return "worktree symbolic branch does not match the handoff branch";
  }
  if (
    !hasUsableBranchReflogIdentity(snapshot.branchReflog, snapshot.headSha, snapshot.branchName)
  ) {
    return "worktree branch reflog identity is unavailable";
  }
  return null;
}

function snapshotChanged(
  before: GitSnapshot,
  after: GitSnapshot,
  canonicalPath: string,
  finalCanonicalPath: string,
): boolean {
  return (
    finalCanonicalPath !== canonicalPath ||
    after.canonicalTopLevel !== canonicalPath ||
    after.headSha !== before.headSha ||
    after.branchName !== before.branchName ||
    after.branchReflog !== before.branchReflog ||
    after.status !== before.status
  );
}

// #263: a deadline after the first snapshot passed its checks still returns the
// cheap fields from that snapshot, plus the base fields once the base resolved;
// any other error stays message-only.
function caughtInspectionFailure(
  err: unknown,
  message: string,
  before: GitSnapshot | undefined,
  base: InspectionBaseFields | undefined,
): WorktreeInspectionResult {
  if (!(err instanceof InspectionDeadlineError) || before === undefined) {
    return inspectionFailure(message);
  }
  const partial: WorktreeInspectionPartial = {
    head_sha: before.headSha,
    branch_name: before.branchName,
    dirty: before.status.trim().length > 0,
    ...base,
    verified: false,
  };
  return { ok: false, code: "inspection_failed", message, partial };
}

export async function inspectWorktreeForHandoff(
  services: Services,
  handoffId: string,
  options: WorktreeInspectionOptions = {},
): Promise<WorktreeInspectionResult> {
  const handoff = services.handoffReader.get(handoffId);
  if (!handoff || !projectMatchesExpected(handoff.project_id, options.expectedProjectId)) {
    return { ok: false, code: "not_found", message: `worktree for handoff ${handoffId} not found` };
  }
  const initialDeadline = options.deadline?.();
  if (initialDeadline?.expired) {
    return inspectionFailure("worktree inspection deadline expired before inspection started");
  }
  const worktree = services.worktreeManager.getWorktree(handoffId, handoff.project_id ?? undefined);
  if (!worktree) {
    return { ok: false, code: "not_found", message: `worktree for handoff ${handoffId} not found` };
  }

  const refreshedHandoff = services.handoffReader.get(handoffId);
  const handoffProjectId = refreshedHandoff?.project_id ?? undefined;
  if (
    refreshedHandoff?.project_id !== handoff.project_id ||
    worktree.handoffId !== handoffId ||
    worktree.projectId !== handoffProjectId ||
    refreshedHandoff.branch_name === null ||
    refreshedHandoff.branch_name === undefined ||
    worktree.branchName !== refreshedHandoff.branch_name
  ) {
    return inspectionFailure("worktree handle does not match the persisted handoff");
  }

  const runGit = options.runGit ?? defaultRunGit;
  const startedAt = Date.now();
  const initialRemaining = initialDeadline?.remaining_ms;
  const inspectionBudgetMs = boundInspectionBudget(
    options.inspectionTimeoutMs ?? resolveInspectionTimeoutMs(),
    initialRemaining,
  );
  let canonicalPath: string;
  let phase: InspectionPhase = "snapshot";
  let lastStep: string | undefined;
  let verifiedBefore: GitSnapshot | undefined;
  let resolvedBase: InspectionBaseFields | undefined;

  const remainingMs = (): number => {
    const localRemaining = inspectionBudgetMs - (Date.now() - startedAt);
    const externalDeadline = options.deadline?.();
    if (externalDeadline?.expired) return 0;
    const externalRemaining = externalDeadline?.remaining_ms;
    return Math.floor(
      externalRemaining === null || externalRemaining === undefined
        ? localRemaining
        : Math.min(localRemaining, externalRemaining),
    );
  };

  const git = async (args: readonly string[]): Promise<string> => {
    const step = `${phase} (git ${args[0] ?? "?"})`;
    lastStep = step;
    return await runInspectionGit(runGit, canonicalPath, args, step, remainingMs);
  };

  const captureGitOutput = async (
    args: readonly string[],
  ): Promise<{ value: string; truncated: boolean }> => {
    try {
      return { value: await git(args), truncated: false };
    } catch (err) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
        "stdout" in err &&
        typeof err.stdout === "string"
      ) {
        return { value: err.stdout, truncated: true };
      }
      throw err;
    }
  };

  const readSnapshot = async (): Promise<GitSnapshot> => {
    const topLevel = (await git(["rev-parse", "--show-toplevel"])).trim();
    const canonicalTopLevel = await realpath(topLevel);
    const headSha = (await git(["rev-parse", "HEAD"])).trim();
    const branchName = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
    // log.showSignature would put the verdict on a signed head commit ahead of
    // the line the identity check reads.
    const branchReflog = (
      await git(["reflog", "show", "-1", "--no-show-signature", "--format=%H:%gD:%gs", branchName])
    ).trim();
    const status = await git(["status", ...STATUS_FORMAT_ARGS, "--", ...WORKTREE_STATUS_PATHS]);
    return { canonicalTopLevel, headSha, branchName, branchReflog, status };
  };

  try {
    canonicalPath = await realpath(worktree.path);
    const before = await readSnapshot();
    const initialFailure = initialSnapshotFailure(before, canonicalPath, worktree);
    if (initialFailure) return inspectionFailure(initialFailure);
    verifiedBefore = before;

    phase = "base";
    const inspectionGit: InspectionGit = { run: git, budgetSpent: () => remainingMs() <= 0 };
    const { baseRef, baseSha, attemptedRef, fallbackReason } = await resolveInspectionBase(
      inspectionGit,
      rootInspectionBase(
        services,
        refreshedHandoff.branch_base,
        refreshedHandoff.project_id ?? null,
      ),
    );
    if (!FULL_OBJECT_ID_RE.test(baseSha)) {
      return inspectionFailure(`${baseRef} is not a full Git object id`);
    }
    resolvedBase = {
      base_ref: baseRef,
      base_sha: baseSha,
      base_scope: inspectionScope(baseRef, refreshedHandoff.branch_base ?? "main", fallbackReason),
      base_fallback: fallbackReason !== null,
      base_attempted_ref: attemptedRef,
      base_fallback_reason: fallbackReason,
    };
    phase = "merge-base";
    resolvedBase = withMergeBase(
      resolvedBase,
      await tryMergeBase(inspectionGit, baseSha, before.headSha),
    );
    const comparisonRange = `${baseSha}..${before.headSha}`;
    phase = "diff";
    const diff = await captureGitOutput([
      "diff",
      ...DIFF_FORMAT_ARGS,
      `${baseSha}...${before.headSha}`,
    ]);
    phase = "log";
    const log = await captureGitOutput(["log", ...LOG_FORMAT_ARGS, comparisonRange]);
    phase = "recheck";
    const after = await readSnapshot();
    const finalCanonicalPath = await realpath(worktree.path);
    if (snapshotChanged(before, after, canonicalPath, finalCanonicalPath)) {
      return inspectionFailure("worktree changed during inspection");
    }

    const finalHandoff = services.handoffReader.get(handoffId);
    const finalHandle = services.worktreeManager.getWorktree(handoffId, handoffProjectId);
    if (
      finalHandoff?.project_id !== refreshedHandoff.project_id ||
      finalHandoff.branch_name !== refreshedHandoff.branch_name ||
      !finalHandle ||
      !sameHandle(worktree, finalHandle)
    ) {
      return inspectionFailure("worktree binding changed during inspection");
    }

    const parts = [diff.value];
    if (before.status.trim()) parts.push(`\n# git status --short\n${before.status}`);
    const boundedDiff = truncateUtf8(parts.join(""), DIFF_MAX_BYTES);
    const boundedLog = truncateUtf8(log.value, LOG_MAX_BYTES);
    const diffTruncated = diff.truncated || boundedDiff.truncated;
    const logTruncated = log.truncated || boundedLog.truncated;
    return {
      ok: true,
      inspection: {
        worktree,
        diff_against_main: boundedDiff.value,
        branch_log: boundedLog.value,
        head_sha: before.headSha,
        branch_name: before.branchName,
        ...resolvedBase,
        dirty: before.status.trim().length > 0,
        truncation: {
          diff_against_main: diffTruncated,
          branch_log: logTruncated,
          total: diffTruncated || logTruncated,
        },
      },
    };
  } catch (err) {
    return caughtInspectionFailure(
      err,
      inspectionErrorMessage(err, lastStep, phase, Date.now() - startedAt, inspectionBudgetMs),
      verifiedBefore,
      resolvedBase,
    );
  }
}
