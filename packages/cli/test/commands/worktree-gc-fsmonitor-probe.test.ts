import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { gitStatusIsDirty } from "@src/commands/worktree-gc.js";

// Probe: a linked agent worktree whose shared repo config points
// core.fsmonitor at a RELATIVE helper inside the worktree (the agent writes
// both the config entry and the executable). git runs that helper on the
// host during status/diff unless the argv fence neutralizes it: the helper
// path is agent-authored and relative to the worktree root, so only a
// real-git probe through the production probe function proves the fence.

interface Fixture {
  base: string;
  repoDir: string;
  worktreeDir: string;
  marker: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function setupHostileFsmonitorWorktree(): Fixture {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-gc-fsmon-")));
  const repoDir = path.join(base, "repo");
  const worktreeDir = path.join(base, "wt");
  const marker = path.join(base, "fsmon-ran");
  fs.mkdirSync(repoDir);
  git(repoDir, ["init", "-q", "--initial-branch", "main"]);
  git(repoDir, ["config", "user.name", "Fsmon Tester"]);
  git(repoDir, ["config", "user.email", "fsmon@example.test"]);
  fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n");
  git(repoDir, ["add", "base.txt"]);
  git(repoDir, ["commit", "-qm", "base"]);
  git(repoDir, ["worktree", "add", "-q", "-b", "agent/h-fsmon", worktreeDir, "main"]);

  // The agent-owned helper: relative core.fsmonitor, executable inside the
  // worktree, records its own execution on the host. It is committed on the
  // worktree branch so the tree is otherwise clean: an untracked or ignored
  // helper would make the dirtiness probe report work for its own fixture.
  const toolsDir = path.join(worktreeDir, "tools");
  fs.mkdirSync(toolsDir);
  const helper = path.join(toolsDir, "fsmon");
  fs.writeFileSync(helper, `#!/bin/sh\nprintf 'fsmon\\n' >> "${marker}"\n`);
  fs.chmodSync(helper, 0o755);
  git(worktreeDir, ["add", "tools/fsmon"]);
  git(worktreeDir, ["commit", "-qm", "add fsmonitor helper"]);
  // core.fsmonitor lives in the shared repo config, so it is set once and
  // every worktree of the repo inherits it.
  git(repoDir, ["config", "core.fsmonitor", "tools/fsmon"]);
  return { base, repoDir, worktreeDir, marker };
}

describe("worktree-gc gitStatusIsDirty fsmonitor probe", () => {
  test("control: an unfenced git status runs the relative fsmonitor helper", () => {
    const fixture = setupHostileFsmonitorWorktree();
    try {
      execFileSync("git", ["-C", fixture.worktreeDir, "status", "--porcelain"], {
        encoding: "utf8",
      });
      expect(fs.existsSync(fixture.marker)).toBe(true);
      expect(fs.readFileSync(fixture.marker, "utf8")).toContain("fsmon");
    } finally {
      fs.rmSync(fixture.base, { recursive: true, force: true });
    }
  });

  test("gitStatusIsDirty does not run the agent-authored fsmonitor helper", async () => {
    const fixture = setupHostileFsmonitorWorktree();
    try {
      const dirty = await gitStatusIsDirty(fixture.worktreeDir);
      expect(dirty).toBe(false);
      expect(fs.existsSync(fixture.marker)).toBe(false);
    } finally {
      fs.rmSync(fixture.base, { recursive: true, force: true });
    }
  });
});
