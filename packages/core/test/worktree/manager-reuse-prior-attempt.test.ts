import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { exec as execCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { WorktreeManager } from "@src/worktree/manager.js";

type ExecResult = { stdout: string; stderr: string };
const exec: (command: string, opts?: { cwd?: string }) => Promise<ExecResult> = promisify(execCb);

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("expected promise to reject but it resolved");
}

async function setupTempRepo(prefix: string): Promise<string> {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  await exec(`git init -b main`, { cwd: repoDir });
  await exec(`git config user.email "test@example.com"`, { cwd: repoDir });
  await exec(`git config user.name "test"`, { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# test\n");
  await exec(`git add . && git commit -m "init"`, { cwd: repoDir });
  return repoDir;
}

function worktreeGitDir(wtPath: string): string {
  const raw = fs.readFileSync(path.join(wtPath, ".git"), "utf8").trim();
  const gitDir = /^gitdir:\s*(\S.*)$/i.exec(raw)?.[1] ?? "";
  return path.isAbsolute(gitDir) ? gitDir : path.resolve(wtPath, gitDir);
}

describe("WorktreeManager.createWorktree — re-claim of a requeued handoff", () => {
  let homeRoot: string;
  let homeRepo: string;
  let originalWorktreeRoot: string | undefined;
  const handoffId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  beforeEach(async () => {
    originalWorktreeRoot = process.env.PENUMBRA_WORKTREE_ROOT;
    delete process.env.PENUMBRA_WORKTREE_ROOT;
    homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-reuse-"));
    homeRepo = await setupTempRepo("penumbra-wt-reuserepo-");
  });

  afterEach(() => {
    if (originalWorktreeRoot === undefined) {
      delete process.env.PENUMBRA_WORKTREE_ROOT;
    } else {
      process.env.PENUMBRA_WORKTREE_ROOT = originalWorktreeRoot;
    }
    fs.rmSync(homeRoot, { recursive: true, force: true });
    fs.rmSync(homeRepo, { recursive: true, force: true });
    fs.rmSync(`${homeRepo}-worktrees`, { recursive: true, force: true });
  });

  it("reuses the prior attempt's worktree for the same handoff when its git state is sane", async () => {
    // Both constructed before the worktree exists, like two long-running
    // workers: neither's boot-time rediscovery sees the handoff.
    const prior = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const reclaim = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const priorHandle = await prior.createWorktree(handoffId);
    const marker = path.join(priorHandle.path, "prior-work.txt");
    fs.writeFileSync(marker, "prior attempt output\n");

    const handle = await reclaim.createWorktree(handoffId, { reusePriorAttempt: true });

    expect(handle.path).toBe(priorHandle.path);
    expect(handle.branchName).toBe(priorHandle.branchName);
    expect(fs.readFileSync(marker, "utf8")).toBe("prior attempt output\n");
    expect(reclaim.getWorktree(handoffId)?.path).toBe(priorHandle.path);

    await prior.teardownWorktree(handoffId, true);
  });

  it("fails with worktree_in_use_by_prior_attempt when the prior worktree is mid-rebase", async () => {
    // Both constructed before the worktree exists, like two long-running
    // workers: neither's boot-time rediscovery sees the handoff.
    const prior = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const reclaim = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const priorHandle = await prior.createWorktree(handoffId);
    fs.mkdirSync(path.join(worktreeGitDir(priorHandle.path), "rebase-merge"), { recursive: true });

    const message = await rejectionMessage(
      reclaim.createWorktree(handoffId, { reusePriorAttempt: true }),
    );
    expect(message).toContain("worktree_in_use_by_prior_attempt");
    expect(fs.existsSync(priorHandle.path)).toBe(true);

    fs.rmSync(path.join(worktreeGitDir(priorHandle.path), "rebase-merge"), {
      recursive: true,
      force: true,
    });
    await prior.teardownWorktree(handoffId, true);
  });

  it("fails with worktree_in_use_by_prior_attempt when the prior worktree is on another branch", async () => {
    // Both constructed before the worktree exists, like two long-running
    // workers: neither's boot-time rediscovery sees the handoff.
    const prior = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const reclaim = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const priorHandle = await prior.createWorktree(handoffId);
    await exec(`git -C "${priorHandle.path}" checkout -b unrelated/branch`);

    const message = await rejectionMessage(
      reclaim.createWorktree(handoffId, { reusePriorAttempt: true }),
    );
    expect(message).toContain("worktree_in_use_by_prior_attempt");
    expect(fs.existsSync(priorHandle.path)).toBe(true);
  });

  it("reuses a worktree a restarted worker rediscovered at boot", async () => {
    const prior = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const priorHandle = await prior.createWorktree(handoffId);

    const restarted = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const handle = await restarted.createWorktree(handoffId, { reusePriorAttempt: true });
    expect(handle.path).toBe(priorHandle.path);

    await prior.teardownWorktree(handoffId, true);
  });

  it("keeps the non-destructive worktree_path_exists guard when reuse is not requested", async () => {
    // Both constructed before the worktree exists, like two long-running
    // workers: neither's boot-time rediscovery sees the handoff.
    const prior = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const reclaim = new WorktreeManager({ rootDir: homeRoot, mainRepoDir: homeRepo });
    const priorHandle = await prior.createWorktree(handoffId);

    const message = await rejectionMessage(reclaim.createWorktree(handoffId));
    expect(message).toContain("worktree_path_exists");
    expect(fs.existsSync(priorHandle.path)).toBe(true);

    await prior.teardownWorktree(handoffId, true);
  });
});
