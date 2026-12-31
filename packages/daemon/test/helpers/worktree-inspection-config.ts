import { hooklessGitEnv } from "@penumbra/core/worktree/git-hooks";
import { execFile as execFileCb, execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import type {
  WorktreeInspection,
  WorktreeInspectionCommandRunner,
} from "@src/routes/worktree-inspection.js";
import { inspectWorktreeForHandoff } from "@src/routes/worktree-inspection.js";
import { worktreesInspectRoute } from "@src/routes/worktrees.js";

import type { WorktreeInspectionHarness } from "./worktree-inspection.js";

const execFile = promisify(execFileCb);

export type InspectionBody = Omit<WorktreeInspection, "worktree">;

export type GitSettings = Readonly<Record<string, string>>;

// Settings that changed the diff, the branch log or dirty of a clean worktree
// before the output format was pinned (diff.mnemonicPrefix never did, and stays
// listed so that it keeps not doing so). diff.orderFile needs a file and has
// its own test.
export const DIFF_AND_LOG_SETTINGS: readonly (readonly [string, GitSettings])[] = [
  ["diff.noprefix=true", { "diff.noprefix": "true" }],
  ["diff.mnemonicPrefix=true", { "diff.mnemonicPrefix": "true" }],
  ["empty diff.srcPrefix and diff.dstPrefix", { "diff.srcPrefix": "", "diff.dstPrefix": "" }],
  [
    "diff.srcPrefix and diff.dstPrefix without a slash",
    { "diff.srcPrefix": "x", "diff.dstPrefix": "y" },
  ],
  [
    "diff.srcPrefix and diff.dstPrefix with two path components",
    { "diff.srcPrefix": "x/y/", "diff.dstPrefix": "p/q/" },
  ],
  [
    "single-directory diff.srcPrefix and diff.dstPrefix",
    { "diff.srcPrefix": "old/", "diff.dstPrefix": "new/" },
  ],
  ["color.ui=always", { "color.ui": "always" }],
  ["color.diff=always", { "color.diff": "always" }],
  ["color.ui=always with diff.colorMoved", { "color.ui": "always", "diff.colorMoved": "zebra" }],
  ["diff.context=0", { "diff.context": "0" }],
  ["diff.context=1", { "diff.context": "1" }],
  ["diff.context=10", { "diff.context": "10" }],
  ["diff.interHunkContext=5", { "diff.interHunkContext": "5" }],
  ["diff.renames=false", { "diff.renames": "false" }],
  ["diff.renames=copies", { "diff.renames": "copies" }],
  ["diff.algorithm=patience", { "diff.algorithm": "patience" }],
  ["diff.algorithm=histogram", { "diff.algorithm": "histogram" }],
  // The built-in default driver, which every path without a diff attribute uses.
  ["diff.default.binary=true", { "diff.default.binary": "true" }],
  ["diff.default.binary=false", { "diff.default.binary": "false" }],
  ["diff.indentHeuristic=false", { "diff.indentHeuristic": "false" }],
  ["diff.suppressBlankEmpty=true", { "diff.suppressBlankEmpty": "true" }],
  ["diff.submodule=log", { "diff.submodule": "log" }],
  ["diff.submodule=diff", { "diff.submodule": "diff" }],
  ["diff.ignoreSubmodules=all", { "diff.ignoreSubmodules": "all" }],
  ["core.quotePath=false", { "core.quotePath": "false" }],
  ["core.abbrev=12", { "core.abbrev": "12" }],
  ["core.abbrev=40", { "core.abbrev": "40" }],
  ["core.bigFileThreshold=1", { "core.bigFileThreshold": "1" }],
  ["log.decorate=short", { "log.decorate": "short" }],
  ["log.decorate=full", { "log.decorate": "full" }],
  ["log.showSignature=true on a signed head", { "log.showSignature": "true" }],
  ["i18n.logOutputEncoding=ISO-8859-1", { "i18n.logOutputEncoding": "ISO-8859-1" }],
  ["i18n.commitEncoding=ISO-8859-1", { "i18n.commitEncoding": "ISO-8859-1" }],
  ["status.branch=true", { "status.branch": "true" }],
];

// Settings that changed the status block of a dirty worktree, or dirty itself.
// status.showUntrackedFiles was already overridden by --untracked-files=all.
export const STATUS_SETTINGS: readonly (readonly [string, GitSettings])[] = [
  ["color.ui=always", { "color.ui": "always" }],
  ["color.status=always", { "color.status": "always" }],
  ["status.branch=true", { "status.branch": "true" }],
  ["status.renames=false", { "status.renames": "false" }],
  ["status.renames=copies", { "status.renames": "copies" }],
  ["diff.renames=false", { "diff.renames": "false" }],
  ["diff.renames=copies", { "diff.renames": "copies" }],
  ["core.quotePath=false", { "core.quotePath": "false" }],
  ["diff.ignoreSubmodules=all", { "diff.ignoreSubmodules": "all" }],
  ["status.showUntrackedFiles=no", { "status.showUntrackedFiles": "no" }],
];

/** The fields a Git setting could change: everything taken from Git's output. */
export type InspectionOutput = Pick<
  InspectionBody,
  "diff_against_main" | "branch_log" | "dirty" | "truncation"
>;

export function inspectionOutput(body: InspectionBody): InspectionOutput {
  return {
    diff_against_main: body.diff_against_main,
    branch_log: body.branch_log,
    dirty: body.dirty,
    truncation: body.truncation,
  };
}

// Fixture Git for these tests: no system or user configuration, so the only
// settings in play are the ones a test writes to the repository, and the hook
// fence on every spawn.
function fixtureEnv(harness: WorktreeInspectionHarness): NodeJS.ProcessEnv {
  return hooklessGitEnv(harness.gitEnv);
}

export function fencedGit(
  harness: WorktreeInspectionHarness,
  cwd: string,
  args: readonly string[],
  input?: string,
): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: fixtureEnv(harness),
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
  });
}

export function tryFencedGit(
  harness: WorktreeInspectionHarness,
  cwd: string,
  args: readonly string[],
): { status: number | null; stderr: string } {
  const result = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: fixtureEnv(harness),
  });
  return { status: result.status, stderr: result.stderr };
}

export function writeFiles(cwd: string, files: Readonly<Record<string, string>>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  }
}

/** Writes the files and commits exactly those paths, plus anything already staged. */
export function commitFiles(
  harness: WorktreeInspectionHarness,
  cwd: string,
  files: Readonly<Record<string, string>>,
  subject: string,
): void {
  writeFiles(cwd, files);
  fencedGit(harness, cwd, ["add", "--", ...Object.keys(files)]);
  fencedGit(harness, cwd, ["commit", "-m", subject]);
}

/** Runs `run` with the settings in the repository's own configuration. */
export async function withRepoConfig<T>(
  harness: WorktreeInspectionHarness,
  settings: GitSettings,
  run: () => Promise<T>,
): Promise<T> {
  for (const [key, value] of Object.entries(settings)) {
    fencedGit(harness, harness.repoRoot, ["config", key, value]);
  }
  try {
    return await run();
  } finally {
    for (const key of Object.keys(settings)) {
      fencedGit(harness, harness.repoRoot, ["config", "--unset-all", key]);
    }
  }
}

/** The route as the daemon serves it, with its own runner. */
export async function inspectViaRoute(
  harness: WorktreeInspectionHarness,
  handoffId: string,
): Promise<InspectionBody> {
  const res = await worktreesInspectRoute(
    new Request(`http://h/worktrees/${handoffId}`),
    handoffId,
    harness.services,
  );
  const text = await res.text();
  if (res.status !== 200) throw new Error(`inspection failed (${String(res.status)}): ${text}`);
  return JSON.parse(text) as InspectionBody;
}

export type RecordedGitCall = readonly string[];

/**
 * The route's own runner, but without the system and user configuration of the
 * machine the test runs on. `calls` receives each argument list; `rejectOption`
 * makes Git refuse that option the way a version without it does.
 */
export function hermeticRunner(
  harness: WorktreeInspectionHarness,
  options: { calls?: RecordedGitCall[]; rejectOption?: string } = {},
): WorktreeInspectionCommandRunner {
  return async (args, opts) => {
    options.calls?.push([...args]);
    if (options.rejectOption !== undefined && args.includes(options.rejectOption)) {
      throw Object.assign(new Error(`error: invalid option: ${options.rejectOption}`), {
        code: 129,
        stdout: "",
        stderr: `error: invalid option: ${options.rejectOption}\n`,
      });
    }
    return await execFile("git", [...args], {
      ...opts,
      encoding: "utf8",
      env: { ...fixtureEnv(harness), GIT_OPTIONAL_LOCKS: "0" },
    });
  };
}

export async function inspectHermetic(
  harness: WorktreeInspectionHarness,
  handoffId: string,
  options: { calls?: RecordedGitCall[]; rejectOption?: string } = {},
): Promise<InspectionBody> {
  const result = await inspectWorktreeForHandoff(harness.services, handoffId, {
    expectedProjectId: "project-a",
    inspectionTimeoutMs: 30_000,
    runGit: hermeticRunner(harness, options),
  });
  if (!result.ok) throw new Error(`inspection failed: ${result.message}`);
  return result.inspection;
}

let applyCounter = 0;

/**
 * Saves the inspection diff, checks merge_base_sha out into a new worktree and
 * runs plain `git apply` there. `tree` is the tree id of the result, to compare
 * with the head tree; a rejected patch reports Git's first error line instead.
 */
export function applyAtMergeBase(
  harness: WorktreeInspectionHarness,
  body: InspectionBody,
): { applied: boolean; tree: string } {
  applyCounter += 1;
  const patchPath = join(harness.root, `inspection-${String(applyCounter)}.patch`);
  const checkout = join(harness.root, `apply-${String(applyCounter)}`);
  writeFileSync(patchPath, body.diff_against_main);
  fencedGit(harness, harness.repoRoot, [
    "worktree",
    "add",
    "--detach",
    checkout,
    body.merge_base_sha ?? "missing-merge-base-sha",
  ]);
  const applied = tryFencedGit(harness, checkout, ["apply", patchPath]);
  if (applied.status !== 0) {
    return { applied: false, tree: applied.stderr.split("\n")[0] ?? "" };
  }
  fencedGit(harness, checkout, ["add", "--all"]);
  return { applied: true, tree: fencedGit(harness, checkout, ["write-tree"]).trim() };
}

export function headTree(harness: WorktreeInspectionHarness, headSha: string): string {
  return fencedGit(harness, harness.repoRoot, ["rev-parse", `${headSha}^{tree}`]).trim();
}
