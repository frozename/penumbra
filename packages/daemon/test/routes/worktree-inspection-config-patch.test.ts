import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  applyAtMergeBase,
  commitFiles,
  fencedGit,
  type GitSettings,
  headTree,
  inspectHermetic,
  inspectViaRoute,
  type RecordedGitCall,
  withRepoConfig,
} from "../helpers/worktree-inspection-config.js";
import {
  createInspectionWorktree,
  createWorktreeInspectionHarness,
  type WorktreeInspectionHarness,
} from "../helpers/worktree-inspection.js";

// The inspection diff is meant to be saved and applied on top of
// merge_base_sha. Each setting below, written to the repository's own
// configuration, used to change the diff format so that plain `git apply`
// rejected the diff or wrote the change to the wrong path.

const NOTES = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";
const NOTES_CHANGED = NOTES.replace("five\n", "FIVE\n");
// sub/same.txt has a same-named file one directory up with the same content, so
// a diff whose paths lose a leading component still finds matching context.
const SAME = "alpha\nbeta\ngamma\n";
const SAME_CHANGED = SAME.replace("beta\n", "BETA\n");

const MODIFIED: Readonly<Record<string, string>> = { "notes.txt": NOTES_CHANGED };
const ADDED_AT_TOP_LEVEL: Readonly<Record<string, string>> = { "top.txt": "added at the top\n" };
const ADDED_IN_SUBDIRECTORY: Readonly<Record<string, string>> = {
  "sub/new.txt": "added in a subdirectory\n",
};
const SUBDIRECTORY_FILE_WITH_SAME_NAMED_FILE_ABOVE: Readonly<Record<string, string>> = {
  "sub/same.txt": SAME_CHANGED,
};

const SCENARIOS: readonly { name: string; handoffId: string; files: Record<string, string> }[] = [
  { name: "modified file", handoffId: "a0000000-0000-4000-8000-000000000001", files: MODIFIED },
  {
    name: "file added at the top level",
    handoffId: "a0000000-0000-4000-8000-000000000002",
    files: ADDED_AT_TOP_LEVEL,
  },
  {
    name: "file added in a subdirectory",
    handoffId: "a0000000-0000-4000-8000-000000000003",
    files: ADDED_IN_SUBDIRECTORY,
  },
  {
    name: "change to a subdirectory file with a same-named file one directory up",
    handoffId: "a0000000-0000-4000-8000-000000000004",
    files: SUBDIRECTORY_FILE_WITH_SAME_NAMED_FILE_ABOVE,
  },
  {
    name: "all four together",
    handoffId: "a0000000-0000-4000-8000-000000000005",
    files: {
      ...MODIFIED,
      ...ADDED_AT_TOP_LEVEL,
      ...ADDED_IN_SUBDIRECTORY,
      ...SUBDIRECTORY_FILE_WITH_SAME_NAMED_FILE_ABOVE,
    },
  },
];
const ALL_FOUR = "a0000000-0000-4000-8000-000000000005";
const DIRTY = "a0000000-0000-4000-8000-000000000006";

// The table in the issue, one row per setting value that broke the patch.
// diff.srcPrefix and diff.dstPrefix exist from Git 2.45; an older Git ignores them.
const BREAKING_SETTINGS: readonly (readonly [string, GitSettings])[] = [
  ["diff.noprefix=true", { "diff.noprefix": "true" }],
  ["empty diff.srcPrefix and diff.dstPrefix", { "diff.srcPrefix": "", "diff.dstPrefix": "" }],
  [
    "diff.srcPrefix and diff.dstPrefix without a slash",
    { "diff.srcPrefix": "x", "diff.dstPrefix": "y" },
  ],
  [
    "diff.srcPrefix and diff.dstPrefix with two path components",
    { "diff.srcPrefix": "x/y/", "diff.dstPrefix": "p/q/" },
  ],
  ["color.ui=always", { "color.ui": "always" }],
  ["color.diff=always", { "color.diff": "always" }],
  ["diff.context=0", { "diff.context": "0" }],
  [
    "diff.noprefix, color.ui=always and diff.context=0 together",
    { "diff.noprefix": "true", "color.ui": "always", "diff.context": "0" },
  ],
];

// Not in the issue's table: the built-in default diff driver, set as binary,
// turned every text change into a "Binary files ... differ" line.
const DEFAULT_DRIVER_SETTINGS: readonly (readonly [string, GitSettings])[] = [
  ["diff.default.binary=true", { "diff.default.binary": "true" }],
];

// The issue lists these as not affecting the patch; they must stay that way.
const HARMLESS_SETTINGS: readonly (readonly [string, GitSettings])[] = [
  ["default configuration", {}],
  ["diff.mnemonicPrefix=true", { "diff.mnemonicPrefix": "true" }],
  ["single-directory prefixes", { "diff.srcPrefix": "old/", "diff.dstPrefix": "new/" }],
  ["color.ui=auto", { "color.ui": "auto" }],
];

// The diff of the "all four together" worktree under default configuration, as
// the route returned it before the format was pinned.
const ALL_FOUR_DIFF = `diff --git a/notes.txt b/notes.txt
index 30a44a5..25f935b 100644
--- a/notes.txt
+++ b/notes.txt
@@ -2,7 +2,7 @@ one
 two
 three
 four
-five
+FIVE
 six
 seven
 eight
diff --git a/sub/new.txt b/sub/new.txt
new file mode 100644
index 0000000..1c6d4d7
--- /dev/null
+++ b/sub/new.txt
@@ -0,0 +1 @@
+added in a subdirectory
diff --git a/sub/same.txt b/sub/same.txt
index 85c3040..e50310a 100644
--- a/sub/same.txt
+++ b/sub/same.txt
@@ -1,3 +1,3 @@
 alpha
-beta
+BETA
 gamma
diff --git a/top.txt b/top.txt
new file mode 100644
index 0000000..180661b
--- /dev/null
+++ b/top.txt
@@ -0,0 +1 @@
+added at the top
`;

const DIRTY_STATUS_BLOCK = `
# git status --short
 M candidate.txt
?? untracked.txt
`;

let harness: WorktreeInspectionHarness;

beforeAll(async () => {
  harness = createWorktreeInspectionHarness();
  commitFiles(
    harness,
    harness.repoRoot,
    { "notes.txt": NOTES, "same.txt": SAME, "sub/same.txt": SAME },
    "files the candidates change",
  );
  for (const scenario of SCENARIOS) {
    const handle = await createInspectionWorktree(harness, {
      handoffId: scenario.handoffId,
      commit: false,
    });
    commitFiles(harness, handle.path, scenario.files, `candidate: ${scenario.name}`);
  }
  const dirty = await createInspectionWorktree(harness, { handoffId: DIRTY });
  writeFileSync(join(dirty.path, "candidate.txt"), "uncommitted edit\n");
  writeFileSync(join(dirty.path, "untracked.txt"), "untracked\n");
}, 120_000);

afterAll(() => {
  harness.cleanup();
});

async function applyEveryScenario(): Promise<{
  outcomes: Record<string, { applied: boolean; tree: string }>;
  expected: Record<string, { applied: boolean; tree: string }>;
}> {
  const outcomes: Record<string, { applied: boolean; tree: string }> = {};
  const expected: Record<string, { applied: boolean; tree: string }> = {};
  for (const scenario of SCENARIOS) {
    const body = await inspectViaRoute(harness, scenario.handoffId);
    expect(body.dirty).toBe(false);
    expect(body.truncation.total).toBe(false);
    outcomes[scenario.name] = applyAtMergeBase(harness, body);
    expected[scenario.name] = { applied: true, tree: headTree(harness, body.head_sha) };
  }
  return { outcomes, expected };
}

for (const [label, settings] of [
  ...BREAKING_SETTINGS,
  ...DEFAULT_DRIVER_SETTINGS,
  ...HARMLESS_SETTINGS,
]) {
  test(`with ${label}, the inspection diff applied at merge_base_sha reproduces the head tree`, async () => {
    await withRepoConfig(harness, settings, async () => {
      const { outcomes, expected } = await applyEveryScenario();
      expect(outcomes).toEqual(expected);
    });
  }, 120_000);
}

test("under default configuration the diff is byte for byte what it was before the format was pinned", async () => {
  const body = await inspectHermetic(harness, ALL_FOUR);

  expect(body.diff_against_main).toBe(ALL_FOUR_DIFF);
  expect(body.diff_against_main).toBe(
    fencedGit(harness, harness.repoRoot, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      `${body.base_sha}...${body.head_sha}`,
    ]),
  );
  expect(body.branch_log).toBe(
    fencedGit(harness, harness.repoRoot, [
      "log",
      "--oneline",
      `${body.base_sha}..${body.head_sha}`,
    ]),
  );
  expect(body.branch_log).toMatch(/^[0-9a-f]{7} candidate: all four together\n$/);
  expect(body.dirty).toBe(false);
  expect(body.truncation).toEqual({ diff_against_main: false, branch_log: false, total: false });
}, 120_000);

test("under default configuration the status block of a dirty worktree is byte for byte what it was", async () => {
  const body = await inspectHermetic(harness, DIRTY);

  expect(body.dirty).toBe(true);
  expect(body.diff_against_main).toBe(
    `${fencedGit(harness, harness.repoRoot, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      `${body.base_sha}...${body.head_sha}`,
    ])}${DIRTY_STATUS_BLOCK}`,
  );
  expect(body.diff_against_main).toContain("+++ b/candidate.txt\n");
}, 120_000);

test("the response has the fields it had before the format was pinned", async () => {
  const body = await withRepoConfig(
    harness,
    { "diff.noprefix": "true" },
    async () => await inspectViaRoute(harness, ALL_FOUR),
  );

  expect(Object.keys(body).sort()).toEqual([
    "base_attempted_ref",
    "base_fallback",
    "base_fallback_reason",
    "base_ref",
    "base_scope",
    "base_sha",
    "branch_log",
    "branch_name",
    "diff_against_main",
    "dirty",
    "head_sha",
    "merge_base_sha",
    "truncation",
    "worktree",
  ]);
  expect(Object.keys(body.truncation).sort()).toEqual(["branch_log", "diff_against_main", "total"]);
}, 120_000);

// --default-prefix would pin the prefixes too, but only from Git 2.41, and the
// route has to work on older versions. No older Git runs here, so this is a
// stand-in for one: the runner refuses the option the way such a Git does. It
// shows that the route never passes the option and that the explicit prefixes
// override diff.noprefix on the installed Git, not how an older Git behaves.
test("a runner that refuses --default-prefix, as a Git older than 2.41 does, still returns the pinned diff under diff.noprefix", async () => {
  const unconfigured = await inspectHermetic(harness, ALL_FOUR);
  const calls: RecordedGitCall[] = [];

  const body = await withRepoConfig(
    harness,
    { "diff.noprefix": "true" },
    async () =>
      await inspectHermetic(harness, ALL_FOUR, { calls, rejectOption: "--default-prefix" }),
  );

  expect(body.diff_against_main).toBe(unconfigured.diff_against_main);
  expect(body.diff_against_main).toBe(ALL_FOUR_DIFF);
  const diffCall = calls.find((call) => call.includes("diff")) ?? [];
  expect(diffCall).toContain("--src-prefix=a/");
  expect(diffCall).toContain("--dst-prefix=b/");
  expect(calls.flat()).not.toContain("--default-prefix");
}, 120_000);
