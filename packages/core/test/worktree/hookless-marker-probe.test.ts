import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { WorktreeManager } from "@src/worktree/manager.js";

const execFile = promisify(execFileCb);

// Probe: a real git repo whose DEFAULT .git/hooks directory carries marker
// hooks (post-checkout, post-merge, pre-commit, pre-push,
// reference-transaction, post-rewrite) that record their execution, plus an
// agent branch whose package.json embeds husky-v4 hook configs. Every
// host-side git operation under test must complete without any marker
// appearing: the path fence (core.hooksPath=/dev/null via the env) keeps
// repository hook scripts from running, agentic seat or plain seat alike.

const MARKER_HOOKS = [
  "post-checkout",
  "post-merge",
  "pre-commit",
  "pre-push",
  "reference-transaction",
  "post-rewrite",
] as const;

const HUSKY_V4_PACKAGE_JSON = JSON.stringify(
  {
    scripts: { prepare: "husky" },
    husky: { hooks: { "post-checkout": "true", "pre-commit": "true" } },
  },
  null,
  2,
);

interface HookedRepo {
  base: string;
  repoDir: string;
  marker: string;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, encoding: "utf8" });
  return stdout;
}

async function setupHookedRepo(): Promise<HookedRepo> {
  const base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-hook-marker-base-")),
  );
  const repoDir = path.join(base, "repo");
  const marker = path.join(base, "hook-ran");
  fs.mkdirSync(repoDir);

  await git(repoDir, ["init", "--initial-branch", "main"]);
  await git(repoDir, ["config", "user.name", "Marker Tester"]);
  await git(repoDir, ["config", "user.email", "marker@example.test"]);
  fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n");
  await git(repoDir, ["add", "base.txt"]);
  await git(repoDir, ["commit", "-m", "base"]);

  await git(repoDir, ["checkout", "-b", "agent/h-agentic"]);
  fs.writeFileSync(path.join(repoDir, "package.json"), `${HUSKY_V4_PACKAGE_JSON}\n`);
  fs.writeFileSync(path.join(repoDir, "agent-file.txt"), "agent change\n");
  await git(repoDir, ["add", "package.json", "agent-file.txt"]);
  await git(repoDir, ["commit", "-m", "feat: agent branch"]);
  await git(repoDir, ["checkout", "main"]);

  // The marker hooks are installed LAST so the setup commits above cannot
  // pollute the marker file. No core.hooksPath is configured: the hooks live
  // at git's default .git/hooks location.
  const hooksDir = path.join(repoDir, ".git", "hooks");
  for (const hook of MARKER_HOOKS) {
    const hookPath = path.join(hooksDir, hook);
    fs.writeFileSync(hookPath, `#!/bin/sh\nprintf '%s\\n' "${hook}" >> "${marker}"\n`);
    fs.chmodSync(hookPath, 0o755);
  }
  return { base, repoDir, marker };
}

function markerContent(repo: HookedRepo): string {
  return fs.readFileSync(repo.marker, "utf8");
}

describe("hookless marker probe on default .git/hooks", () => {
  let repo: HookedRepo;
  let manager: WorktreeManager;

  beforeEach(async (): Promise<void> => {
    repo = await setupHookedRepo();
    manager = new WorktreeManager({
      mainRepoDir: repo.repoDir,
      rootDir: path.join(repo.base, "worktrees"),
    });
  });

  afterEach((): void => {
    fs.rmSync(repo.base, { recursive: true, force: true });
  });

  test("control: unfenced git operations run the repository hooks", async (): Promise<void> => {
    // Unfenced worktree add in the main checkout fires post-checkout.
    await git(repo.repoDir, [
      "worktree",
      "add",
      "--detach",
      path.join(repo.base, "control-wt"),
      "HEAD",
    ]);
    expect(markerContent(repo)).toContain("post-checkout");

    // Unfenced commit fires pre-commit.
    await git(repo.repoDir, ["checkout", "-b", "control-commit"]);
    fs.writeFileSync(path.join(repo.repoDir, "base.txt"), "control change\n");
    await git(repo.repoDir, ["add", "base.txt"]);
    await git(repo.repoDir, ["commit", "-m", "control"]);
    expect(markerContent(repo)).toContain("pre-commit");
  });

  test("stageMergedBase on an agentic lineage writes no hook marker", async (): Promise<void> => {
    const stageRef = await manager.stageMergedBase("h-stage-agentic", ["main", "agent/h-agentic"], {
      agentic: true,
    });
    expect(stageRef).toBe("stage/h-stage-agentic");
    expect(fs.existsSync(repo.marker)).toBe(false);
  });

  test("stageMergedBase on a plain seat writes no hook marker", async (): Promise<void> => {
    // Plain seat: no argv prefix and no --no-verify — only the env fence
    // keeps the merge commit (and its post-merge hook) from running.
    const stageRef = await manager.stageMergedBase("h-stage-plain", ["main", "agent/h-agentic"]);
    expect(stageRef).toBe("stage/h-stage-plain");
    expect(fs.existsSync(repo.marker)).toBe(false);
  });

  test("createWorktree from a stage ref writes no hook marker", async (): Promise<void> => {
    await manager.stageMergedBase("h-stage-source", ["main", "agent/h-agentic"], {
      agentic: true,
    });
    const wt = await manager.createWorktree("h-leaf-stage", { baseRef: "stage/h-stage-source" });
    expect(wt.branchName).toBe("agent/h-leaf-stage");
    expect(fs.existsSync(repo.marker)).toBe(false);
  });

  test("createWorktree from an agent ref writes no hook marker", async (): Promise<void> => {
    const wt = await manager.createWorktree("h-leaf-agent", { baseRef: "agent/h-agentic" });
    expect(wt.branchName).toBe("agent/h-leaf-agent");
    expect(fs.existsSync(repo.marker)).toBe(false);
  });
});
