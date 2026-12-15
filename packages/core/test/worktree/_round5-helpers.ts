import * as fs from "node:fs";
import * as path from "node:path";

import {
  type WorktreeCommandRunner,
  type WorktreeHandle,
  WorktreeManager,
} from "@src/worktree/manager.js";

export const BRANCH_SHA = "1234567890abcdef1234567890abcdef123456";

export interface RunnerCall {
  args: string[];
  timeout: number | undefined;
}

export interface FakeRunner {
  runner: WorktreeCommandRunner;
  calls: RunnerCall[];
  findCall: (match: (args: string[]) => boolean) => RunnerCall | undefined;
}

// A runner that fakes a repo with one linked worktree (`wtPath`, branch
// `agent/<handoffId>`) whose branch lands: merge-base --is-ancestor succeeds,
// and the branch disappears after `branch -D`.
export function makeFakeRunner(opts: {
  repoDir: string;
  wtPath: string;
  handoffId: string;
  onMergeBase?: () => Promise<{ stdout: string; stderr: string }>;
}): FakeRunner {
  const { repoDir, wtPath, handoffId } = opts;
  const calls: RunnerCall[] = [];
  let branchDeleted = false;
  const runner: WorktreeCommandRunner = (cmd, args, runnerOpts) => {
    void cmd;
    calls.push({ args, timeout: runnerOpts?.timeout });
    const has = (...needles: string[]): boolean => needles.every((needle) => args.includes(needle));
    if (has("--git-common-dir")) {
      return Promise.resolve({ stdout: `${repoDir}/.git\n`, stderr: "" });
    }
    if (has("worktree", "list")) {
      return Promise.resolve({
        stdout: `worktree ${wtPath}\nHEAD ${BRANCH_SHA}\nbranch refs/heads/agent/${handoffId}\n\n`,
        stderr: "",
      });
    }
    if (has("worktree", "remove")) {
      fs.rmSync(wtPath, { recursive: true, force: true });
      return Promise.resolve({ stdout: "", stderr: "" });
    }
    if (has("merge-base", "--is-ancestor")) {
      if (opts.onMergeBase !== undefined) return opts.onMergeBase();
      return Promise.resolve({ stdout: "", stderr: "" });
    }
    if (has("rev-parse", "--verify", "--quiet")) {
      const err = new Error("fatal: branch not found");
      (err as { code?: number }).code = 1;
      return branchDeleted
        ? Promise.reject(err)
        : Promise.resolve({ stdout: `${BRANCH_SHA}\n`, stderr: "" });
    }
    if (has("branch", "-D")) {
      branchDeleted = true;
      return Promise.resolve({ stdout: "", stderr: "" });
    }
    return Promise.resolve({ stdout: "", stderr: "" });
  };
  return {
    runner,
    calls,
    findCall: (match): RunnerCall | undefined => calls.find((call) => match(call.args)),
  };
}

export function seedHandle(manager: WorktreeManager, handoffId: string, wtPath: string): void {
  const handle: WorktreeHandle = {
    handoffId,
    path: wtPath,
    branchName: `agent/${handoffId}`,
    storageRoot: path.join(wtPath, ".test-storage"),
    createdAt: new Date().toISOString(),
    status: "created",
    worktreeMode: "symlink_mirror",
  };
  (manager as unknown as { worktrees: Map<string, WorktreeHandle> }).worktrees.set(
    handoffId,
    handle,
  );
}
