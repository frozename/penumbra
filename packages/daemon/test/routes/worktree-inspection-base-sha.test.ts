import { type WorktreeHandle } from "@penumbra/core";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { worktreesInspectRoute } from "@src/routes/worktrees.js";

import {
  createInspectionWorktree,
  createWorktreeInspectionHarness,
  gitOutput,
  type WorktreeInspectionHarness,
} from "../helpers/worktree-inspection.js";

const FULL_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const STATUS_BLOCK_HEADER = "\n# git status --short\n";
const ROUND_ONE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROUND_TWO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface InspectBody {
  worktree: Record<string, unknown>;
  diff_against_main: string;
  branch_log: string;
  head_sha: string;
  base_ref: string;
  base_sha?: string;
  base_scope: string;
  base_fallback: boolean;
  base_attempted_ref: string;
  base_fallback_reason: string | null;
  dirty: boolean;
  truncation: { total: boolean };
}

function commitFeatureBase(harness: WorktreeInspectionHarness): void {
  gitOutput(harness, harness.repoRoot, ["checkout", "-b", "feature/base"]);
  writeFileSync(join(harness.repoRoot, "feature-only.txt"), "feature only\n");
  gitOutput(harness, harness.repoRoot, ["add", "feature-only.txt"]);
  gitOutput(harness, harness.repoRoot, ["commit", "-m", "feature only"]);
  gitOutput(harness, harness.repoRoot, ["checkout", "main"]);
}

function revParse(harness: WorktreeInspectionHarness, ref: string): string {
  return gitOutput(harness, harness.repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
}

async function inspectRaw(harness: WorktreeInspectionHarness, handoffId: string): Promise<string> {
  const res = await worktreesInspectRoute(
    new Request(`http://h/worktrees/${handoffId}`),
    handoffId,
    harness.services,
  );
  expect(res.status).toBe(200);
  return await res.text();
}

async function inspect(
  harness: WorktreeInspectionHarness,
  handoffId: string,
): Promise<InspectBody> {
  return JSON.parse(await inspectRaw(harness, handoffId)) as InspectBody;
}

function diffFrom(harness: WorktreeInspectionHarness, cwd: string, body: InspectBody): string {
  return gitOutput(harness, cwd, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    `${body.base_sha ?? "missing-base-sha"}...${body.head_sha}`,
  ]);
}

function logFrom(harness: WorktreeInspectionHarness, cwd: string, body: InspectBody): string {
  return gitOutput(harness, cwd, [
    "log",
    "--oneline",
    `${body.base_sha ?? "missing-base-sha"}..${body.head_sha}`,
  ]);
}

async function createSecondRound(
  harness: WorktreeInspectionHarness,
): Promise<{ roundOne: WorktreeHandle; roundTwo: WorktreeHandle }> {
  const roundOne = await createInspectionWorktree(harness, {
    handoffId: ROUND_ONE,
    branchBase: "feature/base",
  });
  const roundTwo = await createInspectionWorktree(harness, {
    handoffId: ROUND_TWO,
    branchBase: roundOne.branchName,
    commit: false,
  });
  writeFileSync(join(roundTwo.path, "round-two.txt"), "round two\n");
  gitOutput(harness, roundTwo.path, ["add", "round-two.txt"]);
  gitOutput(harness, roundTwo.path, ["commit", "-m", "round two"]);
  return { roundOne, roundTwo };
}

test("worktree.inspect returns base_sha, the revision base_ref resolved to at inspection time", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    commitFeatureBase(harness);
    const handle = await createInspectionWorktree(harness, { branchBase: "feature/base" });

    const body = await inspect(harness, handle.handoffId);

    expect(body.base_ref).toBe("feature/base");
    expect(body.base_fallback).toBe(false);
    expect(body.base_sha).toMatch(FULL_OBJECT_ID);
    expect(body.base_sha).toBe(revParse(harness, body.base_ref));
    expect(body.base_sha).not.toBe(revParse(harness, "main"));
    expect(body.truncation.total).toBe(false);
    expect(diffFrom(harness, handle.path, body)).toBe(body.diff_against_main);
    expect(logFrom(harness, handle.path, body)).toBe(body.branch_log);
  } finally {
    harness.cleanup();
  }
});

test("base_sha still reproduces the returned diff after base_ref moves and is deleted", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    commitFeatureBase(harness);
    const handle = await createInspectionWorktree(harness, { branchBase: "feature/base" });
    const body = await inspect(harness, handle.handoffId);
    const inspectedBase = revParse(harness, "feature/base");

    gitOutput(harness, harness.repoRoot, ["checkout", "feature/base"]);
    writeFileSync(join(harness.repoRoot, "later.txt"), "later\n");
    gitOutput(harness, harness.repoRoot, ["add", "later.txt"]);
    gitOutput(harness, harness.repoRoot, ["commit", "-m", "later"]);
    gitOutput(harness, harness.repoRoot, ["checkout", "main"]);
    expect(revParse(harness, "feature/base")).not.toBe(inspectedBase);
    gitOutput(harness, harness.repoRoot, ["branch", "-D", "feature/base"]);

    expect(body.base_sha).toBe(inspectedBase);
    expect(diffFrom(harness, handle.path, body)).toBe(body.diff_against_main);
  } finally {
    harness.cleanup();
  }
});

test("base_sha reproduces the diff ahead of the appended status block of a dirty worktree", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const handle = await createInspectionWorktree(harness);
    writeFileSync(join(handle.path, "uncommitted.txt"), "uncommitted\n");

    const body = await inspect(harness, handle.handoffId);

    expect(body.dirty).toBe(true);
    expect(body.base_sha).toBe(revParse(harness, "main"));
    const committedDiff = diffFrom(harness, handle.path, body);
    expect(committedDiff).toContain("candidate.txt");
    expect(body.diff_against_main.startsWith(`${committedDiff}${STATUS_BLOCK_HEADER}`)).toBe(true);
    expect(body.diff_against_main.slice(committedDiff.length)).toContain("uncommitted.txt");
  } finally {
    harness.cleanup();
  }
});

test("base_sha is the fallback ref's revision when the dispatch base does not resolve", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    commitFeatureBase(harness);
    const handle = await createInspectionWorktree(harness, { branchBase: "feature/base" });
    const attemptedBase = revParse(harness, "feature/base");
    gitOutput(harness, harness.repoRoot, ["branch", "-D", "feature/base"]);

    const body = await inspect(harness, handle.handoffId);

    expect(body.base_fallback).toBe(true);
    expect(body.base_fallback_reason).toBe("unresolvable");
    expect(body.base_attempted_ref).toBe("feature/base");
    expect(body.base_ref).toBe("main");
    expect(body.base_sha).toBe(revParse(harness, "main"));
    expect(body.base_sha).not.toBe(attemptedBase);
    expect(diffFrom(harness, handle.path, body)).toBe(body.diff_against_main);
    expect(body.diff_against_main).toContain("feature-only.txt");
  } finally {
    harness.cleanup();
  }
});

test("base_sha of a later round is the root base the stacked diff was taken against", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    commitFeatureBase(harness);
    const { roundOne, roundTwo } = await createSecondRound(harness);
    const rootBase = revParse(harness, "feature/base");
    const roundOneTip = revParse(harness, roundOne.branchName);

    const body = await inspect(harness, roundTwo.handoffId);

    expect(body.base_scope).toBe("stack");
    expect(body.base_ref).toBe("feature/base");
    expect(body.base_sha).toBe(rootBase);
    expect(body.base_sha).not.toBe(roundOneTip);
    expect(body.base_sha).not.toBe(revParse(harness, "main"));
    expect(diffFrom(harness, roundTwo.path, body)).toBe(body.diff_against_main);
    expect(body.diff_against_main).toContain("candidate.txt");
    expect(body.diff_against_main).toContain("round-two.txt");
    expect(logFrom(harness, roundTwo.path, body)).toBe(body.branch_log);
  } finally {
    harness.cleanup();
  }
});

test("base_sha stays the root base revision after the earlier round's branch is removed", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    commitFeatureBase(harness);
    const { roundOne, roundTwo } = await createSecondRound(harness);
    const rootBase = revParse(harness, "feature/base");
    gitOutput(harness, harness.repoRoot, ["worktree", "remove", "--force", roundOne.path]);
    gitOutput(harness, harness.repoRoot, ["branch", "-D", roundOne.branchName]);

    const body = await inspect(harness, roundTwo.handoffId);

    expect(body.base_fallback).toBe(false);
    expect(body.base_ref).toBe("feature/base");
    expect(body.base_sha).toBe(rootBase);
    expect(diffFrom(harness, roundTwo.path, body)).toBe(body.diff_against_main);
  } finally {
    harness.cleanup();
  }
});

test("the inspection body carries base_sha and never the handle's dispatchBaseline", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const handle = await createInspectionWorktree(harness);
    expect(handle.dispatchBaseline?.baseSha).toMatch(FULL_OBJECT_ID);
    expect(Object.keys(handle)).not.toContain("dispatchBaseline");

    const raw = await inspectRaw(harness, handle.handoffId);
    const body = JSON.parse(raw) as InspectBody;

    for (const key of ["dispatchBaseline", "baseSha", "authorIdent", "localTips", "parentRef"]) {
      expect({ key, present: raw.includes(key) }).toEqual({ key, present: false });
    }
    expect(body).not.toHaveProperty("dispatchBaseline");
    expect(body.worktree).not.toHaveProperty("dispatchBaseline");
    expect(Object.keys(body.worktree).sort()).toEqual(Object.keys(handle).sort());
    expect(body.base_sha).toMatch(FULL_OBJECT_ID);
  } finally {
    harness.cleanup();
  }
});
