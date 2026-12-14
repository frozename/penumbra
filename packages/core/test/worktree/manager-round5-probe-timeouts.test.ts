import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { WorktreeManager } from "@src/worktree/manager.js";

import { BRANCH_SHA, makeFakeRunner, seedHandle } from "./_round5-helpers.js";

// Round 5 review fix D2: the branch-land probes on the GC teardown path carry
// the 60s probe timeout; the daemon path keeps them unbounded, and a
// timed-out probe preserves the branch instead of losing it.

const PROBE_TIMEOUT_MS = 60_000;

let fixtureRoot = "";
let repoDir = "";
let wtBase = "";

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r5b-"));
  repoDir = path.join(fixtureRoot, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  wtBase = path.join(fixtureRoot, "worktrees");
  fs.mkdirSync(wtBase, { recursive: true });
});

afterEach(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("D2: branch-land probes are bounded on the GC path only", () => {
  test("the GC teardown passes the 60s probe timeout to the land-status probes", async () => {
    const handoffId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const wtPath = path.join(wtBase, handoffId);
    fs.mkdirSync(wtPath, { recursive: true });
    const fake = makeFakeRunner({ repoDir, wtPath, handoffId });
    const manager = new WorktreeManager({
      mainRepoDir: repoDir,
      rootDir: wtBase,
      runner: fake.runner,
    });
    seedHandle(manager, handoffId, wtPath);

    const result = await manager.teardownWorktree(handoffId, false, undefined, true, wtPath, false);

    expect(result.worktreeRemoved).toBe(true);
    const probeCall = fake.findCall(
      (args) => args.includes("merge-base") && args.includes("--is-ancestor"),
    );
    expect(probeCall).toBeDefined();
    expect(probeCall?.timeout).toBe(PROBE_TIMEOUT_MS);
  });

  test("the daemon teardown leaves the land-status probes unbounded", async () => {
    const handoffId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const wtPath = path.join(wtBase, handoffId);
    fs.mkdirSync(wtPath, { recursive: true });
    const fake = makeFakeRunner({ repoDir, wtPath, handoffId });
    const manager = new WorktreeManager({
      mainRepoDir: repoDir,
      rootDir: wtBase,
      runner: fake.runner,
    });
    seedHandle(manager, handoffId, wtPath);

    const result = await manager.teardownWorktree(handoffId, false);

    expect(result.worktreeRemoved).toBe(true);
    const probeCall = fake.findCall(
      (args) => args.includes("merge-base") && args.includes("--is-ancestor"),
    );
    expect(probeCall).toBeDefined();
    expect(probeCall?.timeout).toBeUndefined();
  });

  test("a timed-out GC land probe preserves the branch", async () => {
    const handoffId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const wtPath = path.join(wtBase, handoffId);
    fs.mkdirSync(wtPath, { recursive: true });
    const fake = makeFakeRunner({
      repoDir,
      wtPath,
      handoffId,
      onMergeBase: () =>
        Promise.reject(
          Object.assign(new Error("CommandTimedOut"), {
            killed: true,
            code: null,
            signal: "SIGTERM",
          }),
        ),
    });
    const manager = new WorktreeManager({
      mainRepoDir: repoDir,
      rootDir: wtBase,
      runner: fake.runner,
    });
    seedHandle(manager, handoffId, wtPath);

    const result = await manager.teardownWorktree(handoffId, false, undefined, true, wtPath, false);

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(result.branchSha).toBe(BRANCH_SHA);
    const deleteCall = fake.findCall((args) => args.includes("branch") && args.includes("-D"));
    expect(deleteCall).toBeUndefined();
  });
});
