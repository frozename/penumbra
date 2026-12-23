import { WorktreeManager } from "@penumbra/core";
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getWorktreeSnapshot } from "@src/worker/worktree-snapshot.js";

// Probe: getWorktreeSnapshot runs `git status` in the agent worktree, which
// refreshes a stale index and can fire post-index-change. The repo below sets
// a RELATIVE core.hooksPath and the "agent" writes the hook file itself, so
// an unfenced run executes agent-authored code on the host. The control case
// proves the hook fires at all; the default (fenced) run must not.

const HANDOFF_ID = "99999999-9999-4999-8999-999999999999";

interface ProbeRepo {
  base: string;
  worktreePath: string;
  marker: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function setupProbeRepo(): Promise<ProbeRepo> {
  const base = mkdtempSync(join(tmpdir(), "penumbra-snapshot-probe-"));
  const repoDir = join(base, "repo");
  const marker = join(base, "host-ran-hook");
  mkdirSync(repoDir);

  git(repoDir, ["init", "-q", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Probe Author"]);
  git(repoDir, ["config", "user.email", "probe@example.test"]);
  writeFileSync(join(repoDir, "tracked.txt"), "tracked\n");
  git(repoDir, ["add", "tracked.txt"]);
  git(repoDir, ["commit", "-qm", "base"]);

  const manager = new WorktreeManager({ mainRepoDir: repoDir, rootDir: join(base, "worktrees") });
  const handle = await manager.createWorktree(HANDOFF_ID);

  // Relative core.hooksPath: git resolves it inside this worktree, and the
  // agent-owned path is not fenced, so the agent can write the hook itself.
  git(handle.path, ["config", "core.hooksPath", "tools/git-hooks"]);
  const hooksDir = join(handle.path, "tools", "git-hooks");
  mkdirSync(hooksDir, { recursive: true });
  const hook = join(hooksDir, "post-index-change");
  writeFileSync(hook, `#!/bin/sh\nprintf 'HOST RAN HOOK\\n' >> "${marker}"\n`);
  chmodSync(hook, 0o755);

  return { base, worktreePath: handle.path, marker };
}

// `git status` writes the index only when it refreshes stale stat info, so
// bump the mtime without changing content to make the next status write.
function staleTheIndex(worktreePath: string): void {
  const future = new Date(Date.now() + 10_000);
  utimesSync(join(worktreePath, "tracked.txt"), future, future);
}

interface SnapshotDeps {
  getWorktree: (id: string) => { path: string; branchName: string };
}

function depsFor(repo: ProbeRepo): SnapshotDeps {
  return {
    getWorktree: (id: string): { path: string; branchName: string } => ({
      path: repo.worktreePath,
      branchName: `agent/${id}`,
    }),
  };
}

describe("getWorktreeSnapshot never runs agent-authored hooks", () => {
  test("the default fenced run does not fire a relative-hooksPath post-index-change hook", async () => {
    const repo = await setupProbeRepo();
    try {
      // Control: unfenced (the pre-fix behavior, a bare process env) must
      // fire the hook, proving the probe is meaningful.
      staleTheIndex(repo.worktreePath);
      await getWorktreeSnapshot(HANDOFF_ID, { ...depsFor(repo), env: { ...process.env } });
      expect(existsSync(repo.marker)).toBe(true);

      // Fenced default run: same stale-index condition, no marker may appear.
      rmSync(repo.marker, { force: true });
      staleTheIndex(repo.worktreePath);
      const result = await getWorktreeSnapshot(HANDOFF_ID, depsFor(repo));
      expect(existsSync(repo.marker)).toBe(false);
      // The untracked hook file itself makes the status dirty; the point is
      // the snapshot ran at all without firing the hook.
      expect(result.dirty).toBe(true);
    } finally {
      rmSync(repo.base, { recursive: true, force: true });
    }
  });

  test("the default fenced run does not execute a relative core.fsmonitor command", async () => {
    const repo = await setupProbeRepo();
    try {
      // The agent also points core.fsmonitor at an executable it wrote inside
      // the worktree; git runs that command on every status, so an unfenced
      // snapshot executes agent code on the host even with hooks disabled.
      git(repo.worktreePath, ["config", "core.fsmonitor", "tools/fsmon"]);
      const helperDir = join(repo.worktreePath, "tools");
      mkdirSync(helperDir, { recursive: true });
      const helper = join(helperDir, "fsmon");
      writeFileSync(helper, `#!/bin/sh\nprintf 'HOST RAN FSMON\\n' >> "${repo.marker}"\n`);
      chmodSync(helper, 0o755);

      // Control: unfenced must run the helper, proving the probe is meaningful.
      await getWorktreeSnapshot(HANDOFF_ID, { ...depsFor(repo), env: { ...process.env } });
      expect(existsSync(repo.marker)).toBe(true);

      // Fenced default run: no marker may appear.
      rmSync(repo.marker, { force: true });
      const result = await getWorktreeSnapshot(HANDOFF_ID, depsFor(repo));
      expect(existsSync(repo.marker)).toBe(false);
      expect(result.dirty).toBe(true);
    } finally {
      rmSync(repo.base, { recursive: true, force: true });
    }
  });
});
