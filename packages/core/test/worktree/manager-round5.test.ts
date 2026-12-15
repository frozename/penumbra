import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { WorktreeManager } from "@src/worktree/manager.js";

import { makeFakeRunner, seedHandle } from "./_round5-helpers.js";

// Round 5 review fix D1: `git worktree remove` on the GC path gets its own
// long timeout while the daemon path stays unbounded, so a slow removal of a
// huge fleet worktree is never killed half-way.

const GC_REMOVE_TIMEOUT_MS = 15 * 60_000;

let fixtureRoot = "";
let repoDir = "";
let wtBase = "";

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r5-"));
  repoDir = path.join(fixtureRoot, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  wtBase = path.join(fixtureRoot, "worktrees");
  fs.mkdirSync(wtBase, { recursive: true });
});

afterEach(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("D1: worktree remove timeouts are path-specific", () => {
  test("the GC removal passes the long remove timeout, not the 60s probe bound", async () => {
    const handoffId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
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
    const removeCall = fake.findCall(
      (args) => args.includes("worktree") && args.includes("remove"),
    );
    expect(removeCall).toBeDefined();
    expect(removeCall?.timeout).toBe(GC_REMOVE_TIMEOUT_MS);
  });

  test("the daemon removal passes no timeout at all", async () => {
    const handoffId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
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
    const removeCall = fake.findCall(
      (args) => args.includes("worktree") && args.includes("remove"),
    );
    expect(removeCall).toBeDefined();
    expect(removeCall?.timeout).toBeUndefined();
  });
});
