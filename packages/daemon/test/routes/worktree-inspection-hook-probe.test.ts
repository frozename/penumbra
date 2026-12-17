import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { inspectWorktreeForHandoff } from "@src/routes/worktree-inspection.js";

import {
  createInspectionWorktree,
  createWorktreeInspectionHarness,
} from "../helpers/worktree-inspection.js";

// Probe: inspectWorktreeForHandoff's default runner runs `git status` in the
// agent worktree, which refreshes a stale index and can fire
// post-index-change. The worktree gets a RELATIVE core.hooksPath and an
// agent-written hook, so an unfenced run executes agent-authored code on the
// daemon host. The control case proves the hook fires; the default (fenced)
// runner must not run it.

function staleTheIndex(worktreePath: string): void {
  const future = new Date(Date.now() + 10_000);
  utimesSync(join(worktreePath, "candidate.txt"), future, future);
}

function installAgentHook(worktreePath: string, marker: string): void {
  // Relative core.hooksPath resolves inside the worktree, where the agent
  // can write the hook file itself.
  execFileSync("git", ["config", "core.hooksPath", "tools/git-hooks"], {
    cwd: worktreePath,
    encoding: "utf8",
  });
  const hooksDir = join(worktreePath, "tools", "git-hooks");
  mkdirSync(hooksDir, { recursive: true });
  const hook = join(hooksDir, "post-index-change");
  writeFileSync(hook, `#!/bin/sh\nprintf 'HOST RAN HOOK\\n' >> "${marker}"\n`);
  chmodSync(hook, 0o755);
}

test("worktree inspection's default runner never fires an agent-authored hook", async () => {
  const harness = createWorktreeInspectionHarness();
  try {
    const handle = await createInspectionWorktree(harness);
    const marker = join(harness.root, "host-ran-hook");
    installAgentHook(handle.path, marker);

    // Control: a plain unfenced `git status` on the same stale-index state
    // fires the hook, proving the probe is meaningful.
    staleTheIndex(handle.path);
    execFileSync("git", ["status", "--short"], {
      cwd: handle.path,
      encoding: "utf8",
      env: harness.gitEnv,
    });
    expect(existsSync(marker)).toBe(true);

    // Fenced default runner: same stale-index condition, no marker may appear.
    rmSync(marker, { force: true });
    staleTheIndex(handle.path);
    const result = await inspectWorktreeForHandoff(harness.services, handle.handoffId);
    expect(existsSync(marker)).toBe(false);
    expect(result.ok).toBe(true);
  } finally {
    harness.cleanup();
  }
});
