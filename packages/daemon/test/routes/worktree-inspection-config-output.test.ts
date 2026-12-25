import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  commitFiles,
  DIFF_AND_LOG_SETTINGS,
  fencedGit,
  type GitSettings,
  inspectHermetic,
  type InspectionBody,
  inspectionOutput,
  inspectViaRoute,
  type RecordedGitCall,
  STATUS_SETTINGS,
  withRepoConfig,
  writeFiles,
} from "../helpers/worktree-inspection-config.js";
import {
  createInspectionWorktree,
  createWorktreeInspectionHarness,
  type WorktreeInspectionHarness,
} from "../helpers/worktree-inspection.js";

// Every Git command the inspection runs is pinned to Git's default output
// format, so what it returns (diff, status block, branch log, dirty) is the
// same whatever the system, user and repository configuration say. Each
// setting below is written to the repository's own configuration and must
// leave the response as it is without it.

const CLEAN = "c0000000-0000-4000-8000-000000000001";
const DIRTY = "c0000000-0000-4000-8000-000000000002";

function lines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, index) => `${prefix}${String(index + 1)}\n`).join("");
}

// Myers and the patience/histogram algorithms pair the lines of this change differently.
const FROB_BEFORE = `#include <stdio.h>

// Frobs foo heartily
int frobnitz(int foo)
{
    int i;
    for(i = 0; i < 10; i++)
    {
        printf("Your answer is: ");
        printf("%d\\n", foo);
    }
}

int fact(int n)
{
    if(n > 1)
    {
        return fact(n-1) * n;
    }
    return 1;
}

int main(int argc, char **argv)
{
    frobnitz(fact(10));
}
`;
const FROB_AFTER = `#include <stdio.h>

int fib(int n)
{
    if(n > 2)
    {
        return fib(n-1) + fib(n-2);
    }
    return 1;
}

// Frobs foo heartily
int frobnitz(int foo)
{
    int i;
    for(i = 0; i < 10; i++)
    {
        printf("%d\\n", foo);
    }
}

int main(int argc, char **argv)
{
    frobnitz(fib(10));
}
`;
// Without the indent heuristic the added block starts one line later, inside
// the next comment.
const DOC_BEFORE = "/**\n * A\n */\nfoo();\n\n/**\n * C\n */\nbaz();\n";
const DOC_AFTER = "/**\n * A\n */\nfoo();\n\n/**\n * B\n */\nbar();\n\n/**\n * C\n */\nbaz();\n";

const BASE_FILES: Readonly<Record<string, string>> = {
  "multi.txt": lines("l", 20),
  "torename.txt": lines("r", 12),
  "copysrc.txt": lines("c", 12),
  "blank.txt": "a\n\nb\n\nc\n\nd\n",
  "frob.c": FROB_BEFORE,
  "doc.c": DOC_BEFORE,
  "sub/keep.txt": "kept\n",
};

const CANDIDATE_FILES: Readonly<Record<string, string>> = {
  // Two changes five lines apart: separate hunks unless diff.interHunkContext joins them.
  "multi.txt": lines("l", 20).replace("l3\n", "L3\n").replace("l12\n", "L12\n"),
  // A copy of a file changed in the same commit, which diff.renames=copies reports as a copy.
  "copied.txt": lines("c", 12),
  "copysrc.txt": lines("c", 13),
  // Empty context lines, which diff.suppressBlankEmpty prints without the leading space.
  "blank.txt": "a\n\nb\n\nC\n\nd\n",
  // A binary file, which diff.default.binary=false prints as text.
  "blob.bin": "\0\u0001 not text\n",
  // A path core.quotePath decides how to print.
  "héllo.txt": "non-ASCII path\n",
  "frob.c": FROB_AFTER,
  "doc.c": DOC_AFTER,
  "sub/added.txt": "added in a subdirectory\n",
};

const SIGNATURE = [
  "gpgsig -----BEGIN SSH SIGNATURE-----",
  " U1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAgbm90IGEgcmVhbCBzaWduYXR1cmU=",
  " -----END SSH SIGNATURE-----",
].join("\n");

let harness: WorktreeInspectionHarness;
let cleanPath: string;
let cleanBaseline: InspectionBody;
let dirtyBaseline: InspectionBody;

// Replaces the head commit with a copy that carries a signature header, so
// log.showSignature has something to report. The signature does not verify,
// which is enough: Git prints its verdict either way.
function signHead(cwd: string): void {
  const commit = fencedGit(harness, cwd, ["cat-file", "commit", "HEAD"]);
  const headerEnd = commit.indexOf("\n\n");
  const signed = `${commit.slice(0, headerEnd)}\n${SIGNATURE}${commit.slice(headerEnd)}`;
  const signedSha = fencedGit(
    harness,
    cwd,
    ["hash-object", "-t", "commit", "-w", "--stdin"],
    signed,
  ).trim();
  fencedGit(harness, cwd, ["reset", "--soft", signedSha]);
}

function stageGitlink(cwd: string): void {
  const pointedAt = fencedGit(harness, harness.repoRoot, ["rev-parse", "main"]).trim();
  fencedGit(harness, cwd, ["update-index", "--add", "--cacheinfo", `160000,${pointedAt},vendored`]);
}

async function createCleanWorktree(): Promise<string> {
  const handle = await createInspectionWorktree(harness, { handoffId: CLEAN, commit: false });
  fencedGit(harness, handle.path, ["mv", "torename.txt", "renamed.txt"]);
  // A gitlink, which diff.submodule and diff.ignoreSubmodules print differently
  // or leave out. The empty directory is what an unpopulated submodule looks like.
  stageGitlink(handle.path);
  mkdirSync(join(handle.path, "vendored"));
  commitFiles(harness, handle.path, CANDIDATE_FILES, "candidate: sujet accentué");
  signHead(handle.path);
  // A tag on the head commit, which log.decorate prints next to it.
  fencedGit(harness, harness.repoRoot, ["tag", "v1", `agent/${CLEAN}`]);
  return handle.path;
}

async function createDirtyWorktree(): Promise<void> {
  const handle = await createInspectionWorktree(harness, { handoffId: DIRTY, commit: false });
  stageGitlink(handle.path);
  commitFiles(harness, handle.path, { "candidate.txt": "candidate\n" }, "candidate");
  // A populated submodule at another commit than the one recorded, which
  // diff.ignoreSubmodules=all hides from git status.
  const submodule = join(handle.path, "vendored");
  fencedGit(harness, handle.path, ["init", "-b", "main", "vendored"]);
  fencedGit(harness, submodule, [
    "-c",
    "user.name=Worktree Inspection Test",
    "-c",
    "user.email=worktree-inspection@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "another commit",
  ]);
  fencedGit(harness, handle.path, ["mv", "base.txt", "moved.txt"]);
  // A staged copy of a file changed in the same index, which status.renames=copies
  // and diff.renames=copies report as a copy.
  writeFiles(handle.path, { "staged-copy.txt": lines("c", 12), "copysrc.txt": lines("c", 13) });
  fencedGit(harness, handle.path, ["add", "--", "staged-copy.txt", "copysrc.txt"]);
  writeFiles(handle.path, {
    "candidate.txt": "uncommitted edit\n",
    "unt\u00e9.txt": "untracked, non-ASCII path\n",
    "fresh/new.txt": "untracked in a new directory\n",
  });
}

beforeAll(async () => {
  harness = createWorktreeInspectionHarness();
  commitFiles(harness, harness.repoRoot, BASE_FILES, "files the candidate changes");
  cleanPath = await createCleanWorktree();
  await createDirtyWorktree();
  cleanBaseline = await inspectViaRoute(harness, CLEAN);
  dirtyBaseline = await inspectViaRoute(harness, DIRTY);
}, 120_000);

afterAll(() => {
  harness.cleanup();
});

test("the fixture has every construct a pinned setting changes, and fits untruncated", () => {
  expect(cleanBaseline.dirty).toBe(false);
  expect(cleanBaseline.truncation.total).toBe(false);
  for (const construct of [
    "diff --git a/torename.txt b/renamed.txt\nsimilarity index 100%\nrename from torename.txt\n",
    "diff --git a/copied.txt b/copied.txt\nnew file mode 100644\n",
    "Binary files /dev/null and b/blob.bin differ\n",
    "+Subproject commit ",
    'diff --git "a/h\\303\\251llo.txt" "b/h\\303\\251llo.txt"\n',
    "\n \n-c\n+C\n \n",
    "@@ -1,6 +1,6 @@\n",
    "@@ -9,7 +9,7 @@ l8\n",
  ]) {
    expect(cleanBaseline.diff_against_main).toContain(construct);
  }
  expect(cleanBaseline.branch_log).toMatch(/^[0-9a-f]{7} candidate: sujet accentué\n$/);

  expect(dirtyBaseline.dirty).toBe(true);
  expect(dirtyBaseline.truncation.total).toBe(false);
  expect(dirtyBaseline.diff_against_main).toEndWith(
    [
      "",
      "# git status --short",
      " M candidate.txt",
      "M  copysrc.txt",
      "R  base.txt -> moved.txt",
      "A  staged-copy.txt",
      " M vendored",
      "?? fresh/new.txt",
      '?? "unt\\303\\251.txt"',
      "",
    ].join("\n"),
  );
});

async function expectCleanOutputUnchanged(settings: GitSettings): Promise<void> {
  const body = await withRepoConfig(
    harness,
    settings,
    async () => await inspectViaRoute(harness, CLEAN),
  );

  expect(body).toEqual(cleanBaseline);
}

for (const [label, settings] of DIFF_AND_LOG_SETTINGS) {
  test(`${label} leaves the diff, the branch log and dirty of a clean worktree as they are without it`, async () => {
    await expectCleanOutputUnchanged(settings);
  }, 120_000);
}

test("diff.orderFile leaves the diff, the branch log and dirty of a clean worktree as they are without it", async () => {
  const orderFile = join(harness.root, "order.txt");
  writeFileSync(orderFile, "sub/*\n");

  await expectCleanOutputUnchanged({ "diff.orderFile": orderFile });
}, 120_000);

// Not configuration, but the same effect as diff.context: Git lets this
// variable outrank an explicit --unified.
test("GIT_DIFF_OPTS in the daemon's environment leaves the diff of a clean worktree as it is without it", async () => {
  const previous = process.env.GIT_DIFF_OPTS;
  process.env.GIT_DIFF_OPTS = "--unified=0";
  try {
    const body = await inspectViaRoute(harness, CLEAN);

    expect(body).toEqual(cleanBaseline);
  } finally {
    if (previous === undefined) delete process.env.GIT_DIFF_OPTS;
    else process.env.GIT_DIFF_OPTS = previous;
  }
}, 120_000);

for (const [label, settings] of STATUS_SETTINGS) {
  test(`${label} leaves the status block of a dirty worktree as it is without it`, async () => {
    const body = await withRepoConfig(
      harness,
      settings,
      async () => await inspectViaRoute(harness, DIRTY),
    );

    expect(body).toEqual(dirtyBaseline);
  }, 120_000);
}

const STATUS_PATHS = [
  ".",
  ":(exclude)node_modules",
  ":(exclude)packages/*/node_modules",
  ":(exclude).test-storage",
];

test("under default configuration the response equals what the commands returned before they were pinned", async () => {
  const clean = await inspectHermetic(harness, CLEAN);
  const dirty = await inspectHermetic(harness, DIRTY);
  const dirtyPath = fencedGit(harness, harness.repoRoot, ["worktree", "list", "--porcelain"])
    .split("\n")
    .map((line) => line.replace(/^worktree /, ""))
    .find((line) => line.endsWith(DIRTY));
  const unpinnedDiff = (body: InspectionBody): string =>
    fencedGit(harness, harness.repoRoot, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      `${body.base_sha}...${body.head_sha}`,
    ]);
  const unpinnedLog = (body: InspectionBody): string =>
    fencedGit(harness, harness.repoRoot, [
      "log",
      "--oneline",
      `${body.base_sha}..${body.head_sha}`,
    ]);

  expect(clean.diff_against_main).toBe(unpinnedDiff(clean));
  expect(clean.branch_log).toBe(unpinnedLog(clean));
  expect(inspectionOutput(clean)).toEqual(inspectionOutput(cleanBaseline));
  const unpinnedStatus = fencedGit(harness, dirtyPath ?? "missing-dirty-worktree", [
    "status",
    "--short",
    "--untracked-files=all",
    "--",
    ...STATUS_PATHS,
  ]);
  expect(dirty.diff_against_main).toBe(
    `${unpinnedDiff(dirty)}\n# git status --short\n${unpinnedStatus}`,
  );
  expect(dirty.branch_log).toBe(unpinnedLog(dirty));
  expect(inspectionOutput(dirty)).toEqual(inspectionOutput(dirtyBaseline));
}, 120_000);

// Settings with no command-line switch are pinned with -c, which outranks
// every configuration file; the rest use the command's own switches. Every
// option here exists in Git 2.31, the oldest version the hook fence works on.
const PINNED_CONFIG = [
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

test("the inspection runs these Git commands, each with its output format pinned", async () => {
  const calls: RecordedGitCall[] = [];

  const body = await inspectHermetic(harness, CLEAN, { calls });

  const prefix = [...PINNED_CONFIG, "-C", realpathSync(cleanPath)];
  for (const call of calls) expect(call.slice(0, prefix.length)).toEqual(prefix);
  const snapshot = [
    ["rev-parse", "--show-toplevel"],
    ["rev-parse", "HEAD"],
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    ["reflog", "show", "-1", "--no-show-signature", "--format=%H:%gD:%gs", `agent/${CLEAN}`],
    ["status", "--short", "--no-branch", "--untracked-files=all", "--", ...STATUS_PATHS],
  ];
  expect(calls.map((call) => call.slice(prefix.length))).toEqual([
    ...snapshot,
    ["rev-parse", "--verify", "main^{commit}"],
    ["merge-base", body.base_sha, body.head_sha],
    [
      "diff",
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
      `${body.base_sha}...${body.head_sha}`,
    ],
    [
      "log",
      "--oneline",
      "--no-color",
      "--no-decorate",
      "--no-show-signature",
      "--encoding=UTF-8",
      `${body.base_sha}..${body.head_sha}`,
    ],
    ...snapshot,
  ]);
}, 120_000);
