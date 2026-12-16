import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { WorktreeManager } from "@src/worktree/manager.js";

const execFile = promisify(execFileCb);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", args, { cwd, encoding: "utf8" });
  return stdout;
}

interface HookedRepo {
  base: string;
  repoDir: string;
  marker: string;
}

// A host repo whose core.hooksPath carries post-checkout and
// reference-transaction hooks that record their execution, plus an agent
// branch whose package.json embeds husky hook configs (the shape the path
// fence cannot see). Hook execution is only observable through the marker.
async function setupHookedRepo(): Promise<HookedRepo> {
  const base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-hookless-base-")),
  );
  const repoDir = path.join(base, "repo");
  const marker = path.join(base, "hook-ran");
  fs.mkdirSync(repoDir);

  await git(repoDir, ["init", "--initial-branch", "main"]);
  await git(repoDir, ["config", "user.name", "Hook Tester"]);
  await git(repoDir, ["config", "user.email", "hook@example.test"]);
  fs.writeFileSync(path.join(repoDir, "base.txt"), "base\n");
  await git(repoDir, ["add", "base.txt"]);
  await git(repoDir, ["commit", "-m", "base"]);

  await git(repoDir, ["checkout", "-b", "agent/h-agentic"]);
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({
      scripts: { prepare: "husky" },
      husky: { hooks: { "post-checkout": "true" } },
    }),
  );
  await git(repoDir, ["add", "package.json"]);
  await git(repoDir, ["commit", "-m", "feat: agent branch"]);
  await git(repoDir, ["checkout", "main"]);

  const hooksDir = path.join(base, "hooks-live");
  fs.mkdirSync(hooksDir);
  for (const hook of ["post-checkout", "reference-transaction"]) {
    const hookPath = path.join(hooksDir, hook);
    fs.writeFileSync(hookPath, `#!/bin/sh\nprintf '%s\\n' "${hook}" >> "${marker}"\n`);
    fs.chmodSync(hookPath, 0o755);
  }
  await git(repoDir, ["config", "core.hooksPath", hooksDir]);
  return { base, repoDir, marker };
}

describe("hookless worktree creation on agentic-lineage refs", () => {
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

  it("stageMergedBase creates the stage worktree without running repo hooks", async () => {
    const stageBranch = await manager.stageMergedBase("h-stage", ["main", "agent/h-agentic"], {
      agentic: true,
    });
    expect(stageBranch).toBe("stage/h-stage");
    const ref = await git(repo.repoDir, ["rev-parse", "--verify", "refs/heads/stage/h-stage"]);
    expect(ref.trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.existsSync(repo.marker)).toBe(false);
  });

  it("a leaf worktree based on the stage ref is created without running repo hooks", async () => {
    await manager.stageMergedBase("h-stage", ["main", "agent/h-agentic"], { agentic: true });
    const handle = await manager.createWorktree("h-leaf", { baseRef: "stage/h-stage" });
    expect(handle.branchName).toBe("agent/h-leaf");
    expect(fs.existsSync(repo.marker)).toBe(false);
  });

  it("a leaf worktree based on an agent branch is created without running repo hooks", async () => {
    const handle = await manager.createWorktree("h-leaf-agent", { baseRef: "agent/h-agentic" });
    expect(handle.branchName).toBe("agent/h-leaf-agent");
    expect(fs.existsSync(repo.marker)).toBe(false);
  });

  it("an unfenced git command still runs repo hooks (harness control)", async () => {
    await git(repo.repoDir, [
      "worktree",
      "add",
      "--detach",
      path.join(repo.base, "control-wt"),
      "HEAD",
    ]);
    expect(fs.existsSync(repo.marker)).toBe(true);
  });
});
