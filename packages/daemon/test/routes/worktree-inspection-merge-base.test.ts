import { expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  inspectWorktreeForHandoff,
  type WorktreeInspectionCommandRunner,
  type WorktreeInspectionResult,
} from "@src/routes/worktree-inspection.js";
import { worktreesInspectRoute } from "@src/routes/worktrees.js";

import {
  controlledGitArgs,
  createInspectionWorktree,
  createWorktreeInspectionHarness,
  gitOutput,
  type WorktreeInspectionHarness,
} from "../helpers/worktree-inspection.js";

const execFile = promisify(execFileCb);
const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BASE_FIELDS = [
  "base_ref",
  "base_sha",
  "base_scope",
  "base_fallback",
  "base_attempted_ref",
  "base_fallback_reason",
] as const;

// The output-format switches the inspection passes to git diff and git log;
// worktree-inspection-config-output.test.ts covers what each one pins.
const PINNED_DIFF_FORMAT = [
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
];
const PINNED_LOG_FORMAT = [
  "--oneline",
  "--no-color",
  "--no-decorate",
  "--no-show-signature",
  "--encoding=UTF-8",
];

interface InspectBody {
  diff_against_main: string;
  branch_log: string;
  head_sha: string;
  base_ref: string;
  base_sha: string;
  merge_base_sha?: string;
  base_scope: string;
  base_fallback: boolean;
  dirty: boolean;
  truncation: { total: boolean };
}

type GitCall = { args: string[]; timeout: number };

function revParse(harness: WorktreeInspectionHarness, ref: string): string {
  return gitOutput(harness, harness.repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
}

function commitFile(
  harness: WorktreeInspectionHarness,
  cwd: string,
  file: string,
  content: string,
): string {
  writeFileSync(join(cwd, file), content);
  gitOutput(harness, cwd, ["add", file]);
  gitOutput(harness, cwd, ["commit", "-m", `write ${file}`]);
  return gitOutput(harness, cwd, ["rev-parse", "HEAD"]).trim();
}

function twoDotDiff(harness: WorktreeInspectionHarness, from: string, to: string): string {
  return gitOutput(harness, harness.repoRoot, ["diff", "--no-ext-diff", "--no-textconv", from, to]);
}

async function inspect(
  harness: WorktreeInspectionHarness,
  handoffId: string,
): Promise<InspectBody> {
  const res = await worktreesInspectRoute(
    new Request(`http://h/worktrees/${handoffId}`),
    handoffId,
    harness.services,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as InspectBody;
}

function actualGitRunner(harness: WorktreeInspectionHarness): WorktreeInspectionCommandRunner {
  return async (args, opts) =>
    await execFile("git", controlledGitArgs(args), {
      ...opts,
      encoding: "utf8",
      env: harness.gitEnv,
    });
}

// Runs Git for real and records each call; `onMergeBase` replaces the merge-base call.
function recordingRunner(
  harness: WorktreeInspectionHarness,
  calls: GitCall[],
  onMergeBase?: () => Promise<{ stdout: string; stderr: string }>,
): WorktreeInspectionCommandRunner {
  const actual = actualGitRunner(harness);
  return async (args, opts) => {
    calls.push({ args: [...args], timeout: opts.timeout });
    if (onMergeBase !== undefined && args.includes("merge-base")) return await onMergeBase();
    return await actual(args, opts);
  };
}

function timeoutKill(command: string): Error {
  return Object.assign(new Error(`Command failed: git ${command}`), {
    killed: true,
    signal: "SIGTERM",
    code: null,
    stdout: "",
    stderr: "",
  });
}

// The inspection passes its pinned `-c` settings and `-C <path>` ahead of the Git command.
function commandOf(call: GitCall): string[] {
  return call.args.slice(call.args.indexOf("-C") + 2);
}

function commandNames(calls: readonly GitCall[]): string[] {
  return calls.map((call) => commandOf(call)[0] ?? "?");
}

function expectInspection(result: WorktreeInspectionResult): InspectBody {
  if (!result.ok) throw new Error(`expected a successful inspection: ${result.message}`);
  return result.inspection;
}

// A worktree on main whose one commit edits base.txt, after which main gains
// two commits: one edits the same line of base.txt, one adds later.txt.
async function worktreeBehindAdvancedMain(harness: WorktreeInspectionHarness): Promise<{
  handoffId: string;
  path: string;
  forkPoint: string;
  advancedBase: string;
}> {
  const handle = await createInspectionWorktree(harness, { commit: false });
  const forkPoint = revParse(harness, "main");
  commitFile(harness, handle.path, "base.txt", "base\ncandidate line\n");
  commitFile(harness, harness.repoRoot, "base.txt", "base changed on main\n");
  const advancedBase = commitFile(harness, harness.repoRoot, "later.txt", "later\n");
  return { handoffId: handle.handoffId, path: handle.path, forkPoint, advancedBase };
}

test("after base_ref advances past the fork point, base_sha is the advanced revision and merge_base_sha is the fork point", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId, forkPoint, advancedBase } = await worktreeBehindAdvancedMain(harness);

    const body = await inspect(harness, handoffId);

    expect(body.base_ref).toBe("main");
    expect(body.base_fallback).toBe(false);
    expect(body.base_sha).toBe(advancedBase);
    expect(body.base_sha).toBe(revParse(harness, "main"));
    expect(body.base_sha).not.toBe(forkPoint);
    expect(body.merge_base_sha).toMatch(FULL_OBJECT_ID);
    expect(body.merge_base_sha).toBe(forkPoint);
    expect(body.merge_base_sha).toBe(
      gitOutput(harness, harness.repoRoot, ["merge-base", body.base_sha, body.head_sha]).trim(),
    );
  } finally {
    harness.cleanup();
  }
});

test("the diff of a worktree behind its base is the change from merge_base_sha to head, not from base_sha", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId, forkPoint } = await worktreeBehindAdvancedMain(harness);

    const body = await inspect(harness, handoffId);

    expect(body.dirty).toBe(false);
    expect(body.truncation.total).toBe(false);
    expect(body.diff_against_main).toBe(twoDotDiff(harness, forkPoint, body.head_sha));
    expect(body.diff_against_main).toBe(
      twoDotDiff(harness, body.merge_base_sha ?? "missing-merge-base-sha", body.head_sha),
    );
    const fromBaseSha = twoDotDiff(harness, body.base_sha, body.head_sha);
    expect(fromBaseSha).not.toBe(body.diff_against_main);
    expect(fromBaseSha).toContain("later.txt");
    expect(body.diff_against_main).not.toContain("later.txt");
    expect(body.diff_against_main).not.toContain("base changed on main");
  } finally {
    harness.cleanup();
  }
});

test("a saved diff applies at merge_base_sha and reproduces the head tree, and does not apply at base_sha", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId } = await worktreeBehindAdvancedMain(harness);
    const body = await inspect(harness, handoffId);
    const patchPath = join(harness.root, "saved.patch");
    writeFileSync(patchPath, body.diff_against_main);

    const atMergeBase = join(harness.root, "apply-at-merge-base");
    gitOutput(harness, harness.repoRoot, [
      "worktree",
      "add",
      "--detach",
      atMergeBase,
      body.merge_base_sha ?? "missing-merge-base-sha",
    ]);
    gitOutput(harness, atMergeBase, ["apply", "--index", patchPath]);
    expect(gitOutput(harness, atMergeBase, ["write-tree"]).trim()).toBe(
      gitOutput(harness, harness.repoRoot, ["rev-parse", `${body.head_sha}^{tree}`]).trim(),
    );

    const atBaseSha = join(harness.root, "apply-at-base-sha");
    gitOutput(harness, harness.repoRoot, ["worktree", "add", "--detach", atBaseSha, body.base_sha]);
    expect(() => gitOutput(harness, atBaseSha, ["apply", "--check", patchPath])).toThrow();
  } finally {
    harness.cleanup();
  }
});

test("merge_base_sha equals base_sha while the base has not moved since the worktree was made", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const handle = await createInspectionWorktree(harness);

    const body = await inspect(harness, handle.handoffId);

    expect(body.base_sha).toBe(revParse(harness, "main"));
    expect(body.merge_base_sha).toBe(body.base_sha);
    expect(body.diff_against_main).toBe(twoDotDiff(harness, body.base_sha, body.head_sha));
  } finally {
    harness.cleanup();
  }
});

test("merge_base_sha follows the fallback base: the merge base of main and head", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    gitOutput(harness, harness.repoRoot, ["checkout", "-b", "feature/base"]);
    commitFile(harness, harness.repoRoot, "feature-only.txt", "feature only\n");
    gitOutput(harness, harness.repoRoot, ["checkout", "main"]);
    const forkOfFeature = revParse(harness, "main");
    const handle = await createInspectionWorktree(harness, { branchBase: "feature/base" });
    gitOutput(harness, harness.repoRoot, ["branch", "-D", "feature/base"]);
    const advancedMain = commitFile(harness, harness.repoRoot, "later.txt", "later\n");

    const body = await inspect(harness, handle.handoffId);

    expect(body.base_fallback).toBe(true);
    expect(body.base_ref).toBe("main");
    expect(body.base_sha).toBe(advancedMain);
    expect(body.merge_base_sha).toBe(forkOfFeature);
    expect(body.diff_against_main).toBe(twoDotDiff(harness, forkOfFeature, body.head_sha));
    expect(body.diff_against_main).toContain("feature-only.txt");
    expect(body.diff_against_main).not.toContain("later.txt");
  } finally {
    harness.cleanup();
  }
});

test("with two merge bases, merge_base_sha is the one the returned diff starts from", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const handle = await createInspectionWorktree(harness);
    const candidateTip = gitOutput(harness, handle.path, ["rev-parse", "HEAD"]).trim();
    const mainTip = commitFile(harness, harness.repoRoot, "main-side.txt", "main side\n");
    gitOutput(harness, harness.repoRoot, [
      "merge",
      "--no-ff",
      "-m",
      "main takes candidate",
      candidateTip,
    ]);
    commitFile(harness, harness.repoRoot, "main-later.txt", "main later\n");
    gitOutput(harness, handle.path, ["merge", "--no-ff", "-m", "candidate takes main", mainTip]);
    commitFile(harness, handle.path, "candidate-later.txt", "candidate later\n");

    const body = await inspect(harness, handle.handoffId);

    const mergeBases = gitOutput(harness, harness.repoRoot, [
      "merge-base",
      "--all",
      body.base_sha,
      body.head_sha,
    ])
      .trim()
      .split("\n")
      .sort();
    expect(mergeBases).toEqual([candidateTip, mainTip].sort());
    const mergeBase = body.merge_base_sha ?? "missing-merge-base-sha";
    expect(mergeBases).toContain(mergeBase);
    expect(body.truncation.total).toBe(false);
    expect(body.diff_against_main).toBe(twoDotDiff(harness, mergeBase, body.head_sha));
    const otherMergeBase = mergeBases.find((sha) => sha !== mergeBase) ?? "missing-merge-base";
    expect(twoDotDiff(harness, otherMergeBase, body.head_sha)).not.toBe(body.diff_against_main);
  } finally {
    harness.cleanup();
  }
});

test("the merge base costs one git merge-base call between base resolution and the diff and log calls", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId, forkPoint, advancedBase } = await worktreeBehindAdvancedMain(harness);
    const calls: GitCall[] = [];

    const body = expectInspection(
      await inspectWorktreeForHandoff(harness.services, handoffId, {
        expectedProjectId: "project-a",
        inspectionTimeoutMs: 30_000,
        runGit: recordingRunner(harness, calls),
      }),
    );

    expect(body.merge_base_sha).toBe(forkPoint);
    const names = commandNames(calls);
    expect(names.filter((name) => name === "merge-base")).toHaveLength(1);
    const mergeBaseAt = names.indexOf("merge-base");
    expect(calls.slice(mergeBaseAt - 1, mergeBaseAt + 3).map((call) => commandOf(call))).toEqual([
      ["rev-parse", "--verify", "main^{commit}"],
      ["merge-base", advancedBase, body.head_sha],
      ["diff", ...PINNED_DIFF_FORMAT, `${advancedBase}...${body.head_sha}`],
      ["log", ...PINNED_LOG_FORMAT, `${advancedBase}..${body.head_sha}`],
    ]);
    const mergeBaseTimeout = calls[mergeBaseAt]?.timeout ?? 0;
    expect(mergeBaseTimeout).toBeGreaterThan(0);
    expect(mergeBaseTimeout).toBeLessThanOrEqual(30_000);
  } finally {
    harness.cleanup();
  }
});

test("a failing merge-base call omits merge_base_sha and leaves every other field of the inspection as it was", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId } = await worktreeBehindAdvancedMain(harness);
    const withMergeBase = expectInspection(
      await inspectWorktreeForHandoff(harness.services, handoffId, {
        expectedProjectId: "project-a",
        runGit: actualGitRunner(harness),
      }),
    );
    expect(withMergeBase.merge_base_sha).toMatch(FULL_OBJECT_ID);
    const expected: Record<string, unknown> = { ...withMergeBase };
    delete expected.merge_base_sha;

    const failures = [
      (): Promise<never> =>
        Promise.reject(Object.assign(new Error("Command failed: git merge-base"), { code: 1 })),
      (): Promise<never> =>
        Promise.reject(Object.assign(new Error("fatal: bad object"), { code: 128 })),
      (): Promise<{ stdout: string; stderr: string }> =>
        Promise.resolve({ stdout: "", stderr: "" }),
      (): Promise<{ stdout: string; stderr: string }> =>
        Promise.resolve({ stdout: "not-an-object-id\n", stderr: "" }),
      (): Promise<{ stdout: string; stderr: string }> =>
        Promise.resolve({ stdout: `${withMergeBase.base_sha.slice(0, 12)}\n`, stderr: "" }),
    ];
    for (const failure of failures) {
      const calls: GitCall[] = [];
      const result = await inspectWorktreeForHandoff(harness.services, handoffId, {
        expectedProjectId: "project-a",
        runGit: recordingRunner(harness, calls, failure),
      });
      const inspection = expectInspection(result);
      expect(inspection).not.toHaveProperty("merge_base_sha");
      expect<Record<string, unknown>>({ ...inspection }).toStrictEqual(expected);
      expect(commandNames(calls).filter((name) => name === "merge-base")).toHaveLength(1);
    }
  } finally {
    harness.cleanup();
  }
});

test("a base that shares no history with head still fails at the diff, with no merge_base_sha to report", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const handle = await createInspectionWorktree(harness);
    gitOutput(harness, harness.repoRoot, ["checkout", "--orphan", "unrelated"]);
    commitFile(harness, harness.repoRoot, "unrelated.txt", "unrelated\n");
    gitOutput(harness, harness.repoRoot, ["branch", "-f", "main", "unrelated"]);
    const calls: GitCall[] = [];

    const result = await inspectWorktreeForHandoff(harness.services, handle.handoffId, {
      expectedProjectId: "project-a",
      runGit: recordingRunner(harness, calls),
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected inspection failure");
    expect(result.code).toBe("inspection_failed");
    expect(result.message).toContain("no merge base");
    expect(result).not.toHaveProperty("partial");
    expect(commandNames(calls).at(-1)).toBe("diff");
  } finally {
    harness.cleanup();
  }
});

test("a deadline during the diff returns merge_base_sha with the other base fields in the partial", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId, forkPoint, advancedBase } = await worktreeBehindAdvancedMain(harness);
    const actual = actualGitRunner(harness);

    const result = await inspectWorktreeForHandoff(harness.services, handoffId, {
      expectedProjectId: "project-a",
      runGit: async (args, opts) => {
        if (args.includes("diff")) throw timeoutKill("diff");
        return await actual(args, opts);
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected deadline failure");
    expect(result.message).toMatch(
      /^worktree inspection deadline expired during diff \(git diff\)/,
    );
    expect(result.partial).toMatchObject({
      base_ref: "main",
      base_sha: advancedBase,
      merge_base_sha: forkPoint,
      base_scope: "task",
      base_fallback: false,
      verified: false,
    });
  } finally {
    harness.cleanup();
  }
});

test("a deadline during the merge-base call names that step and returns the base fields without merge_base_sha", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId, advancedBase } = await worktreeBehindAdvancedMain(harness);
    const calls: GitCall[] = [];

    const result = await inspectWorktreeForHandoff(harness.services, handoffId, {
      expectedProjectId: "project-a",
      runGit: recordingRunner(harness, calls, () => Promise.reject(timeoutKill("merge-base"))),
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected deadline failure");
    expect(result.message).toMatch(
      /^worktree inspection deadline expired during merge-base \(git merge-base\) after \d+ ms \(budget 5000 ms\)$/,
    );
    expect(result.partial).toMatchObject({ base_ref: "main", base_sha: advancedBase });
    for (const field of BASE_FIELDS) expect(result.partial).toHaveProperty(field);
    expect(result.partial).not.toHaveProperty("merge_base_sha");
    expect(commandNames(calls).at(-1)).toBe("merge-base");
  } finally {
    harness.cleanup();
  }
});

test("a deadline during base resolution returns neither the base fields nor merge_base_sha", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId } = await worktreeBehindAdvancedMain(harness);
    const calls: GitCall[] = [];
    const record = recordingRunner(harness, calls);

    const result = await inspectWorktreeForHandoff(harness.services, handoffId, {
      expectedProjectId: "project-a",
      runGit: async (args, opts) => {
        if (args.includes("--verify")) throw timeoutKill("rev-parse");
        return await record(args, opts);
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected deadline failure");
    expect(result.partial).toBeDefined();
    for (const field of [...BASE_FIELDS, "merge_base_sha"]) {
      expect(result.partial).not.toHaveProperty(field);
    }
    expect(commandNames(calls)).not.toContain("merge-base");
  } finally {
    harness.cleanup();
  }
});

test("a budget already spent when the base resolves skips merge-base, and the diff step reports the deadline", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const { handoffId, advancedBase } = await worktreeBehindAdvancedMain(harness);
    const calls: GitCall[] = [];
    const record = recordingRunner(harness, calls);
    let expired = false;

    const result = await inspectWorktreeForHandoff(harness.services, handoffId, {
      expectedProjectId: "project-a",
      deadline: () => ({ remaining_ms: expired ? 0 : 4_321, expired }),
      runGit: async (args, opts) => {
        const gitResult = await record(args, opts);
        if (args.includes("--verify")) expired = true;
        return gitResult;
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected deadline failure");
    expect(result.message).toMatch(
      /^worktree inspection deadline expired during diff \(git diff\) after \d+ ms \(budget 4321 ms\)$/,
    );
    expect(commandNames(calls)).not.toContain("merge-base");
    expect(result.partial).toMatchObject({ base_ref: "main", base_sha: advancedBase });
    expect(result.partial).not.toHaveProperty("merge_base_sha");
  } finally {
    harness.cleanup();
  }
});
