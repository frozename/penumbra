import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import {
  type WorktreeCommandRunner,
  type WorktreeHandle,
  WorktreeManager,
} from "@src/worktree/manager.js";

const execFile = promisify(execFileCb);

async function git(repoDir: string, args: string[]): Promise<string> {
  const { stdout } = await execFile("git", ["-C", repoDir, ...args], { encoding: "utf8" });
  return stdout.trim();
}

async function initRepo(dir: string): Promise<void> {
  fs.mkdirSync(dir, { recursive: true });
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
}

function seedHandle(
  manager: WorktreeManager,
  handoffId: string,
  wtPath: string,
  branchName: string,
): void {
  const handle: WorktreeHandle = {
    handoffId,
    path: wtPath,
    branchName,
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

let fixtureRoot = "";
let repo = "";
let wtBase = "";

beforeEach(async () => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r4-"));
  repo = path.join(fixtureRoot, "repo");
  await initRepo(repo);
  wtBase = `${repo}-worktrees`;
  fs.mkdirSync(wtBase, { recursive: true });
});

afterEach(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  fs.rmSync(`${repo}-worktrees`, { recursive: true, force: true });
});

describe("D5: teardown never deletes a path that disagrees with the tracked handle", () => {
  const handoffId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  test("a knownPath that differs from the handle path fails without deleting anything", async () => {
    const wtA = path.join(wtBase, "wt-a");
    const wtB = path.join(wtBase, "wt-b");
    await git(repo, ["worktree", "add", wtA, "-b", `agent/${handoffId}`]);
    await git(repo, ["worktree", "add", wtB, "-b", "agent/other-holder"]);
    fs.writeFileSync(path.join(wtB, "precious.txt"), "not yours to delete\n");

    const manager = new WorktreeManager({
      mainRepoDir: repo,
      rootDir: path.join(fixtureRoot, "unused"),
    });
    seedHandle(manager, handoffId, wtA, `agent/${handoffId}`);

    let caught: unknown;
    try {
      await manager.teardownWorktree(handoffId, false, undefined, true, wtB, false);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toMatch(/does not match/);
    expect(fs.existsSync(wtA)).toBe(true);
    expect(fs.existsSync(path.join(wtB, "precious.txt"))).toBe(true);
  });

  test("a knownPath equal to the handle path tears the worktree down", async () => {
    const wtPath = path.join(wtBase, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);

    const manager = new WorktreeManager({
      mainRepoDir: repo,
      rootDir: path.join(fixtureRoot, "unused"),
    });
    seedHandle(manager, handoffId, wtPath, `agent/${handoffId}`);

    const result = await manager.teardownWorktree(handoffId, false, undefined, true, wtPath, false);

    expect(result.worktreeRemoved).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
  });
});

describe("D6: daemon rediscovery keeps main's existsSync(.git) behaviour", () => {
  const handoffId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

  // Reproduces a --separate-git-dir layout (this git build lacks the flag):
  // a genuine linked worktree whose admin dir and gitfile target live outside
  // `<repo>/.git/worktrees/`.
  async function addWorktreeWithOutsideGitDir(wtPath: string, branch: string): Promise<void> {
    await git(repo, ["worktree", "add", wtPath, "-b", branch]);
    const adminDir = fs
      .readFileSync(path.join(wtPath, ".git"), "utf8")
      .trim()
      .replace(/^gitdir:\s*/, "");
    const sepDir = path.join(fixtureRoot, "sep-gitdir", path.basename(adminDir));
    fs.mkdirSync(path.dirname(sepDir), { recursive: true });
    fs.renameSync(adminDir, sepDir);
    fs.writeFileSync(path.join(wtPath, ".git"), `gitdir: ${sepDir}\n`);
  }

  test("a daemon manager rediscovers a worktree whose gitdir lives outside .git/worktrees", async () => {
    const wtPath = path.join(wtBase, handoffId);
    await addWorktreeWithOutsideGitDir(wtPath, `agent/${handoffId}`);

    const manager = new WorktreeManager({ mainRepoDir: repo, rootDir: wtBase });
    expect(manager.listWorktrees().map((handle) => handle.handoffId)).toContain(handoffId);
  });

  test("a GC (discovery-only) manager still rejects a worktree whose gitdir lives outside .git/worktrees", async () => {
    const wtPath = path.join(wtBase, handoffId);
    await addWorktreeWithOutsideGitDir(wtPath, `agent/${handoffId}`);

    const manager = new WorktreeManager({
      mainRepoDir: repo,
      rootDir: wtBase,
      discoveryOnly: true,
    });
    expect(manager.listWorktrees()).toHaveLength(0);
    expect(await manager.discoverOrphanWorktrees()).toHaveLength(0);
  });

  test("a GC (discovery-only) manager still rejects a full clone under the base", async () => {
    const clonePath = path.join(wtBase, handoffId);
    await initRepo(clonePath);

    const manager = new WorktreeManager({
      mainRepoDir: repo,
      rootDir: wtBase,
      discoveryOnly: true,
    });
    expect(manager.listWorktrees()).toHaveLength(0);
    expect(await manager.discoverOrphanWorktrees()).toHaveLength(0);
  });
});

describe("D3: every teardown git call carries a timeout", () => {
  const handoffId = "ffffffff-ffff-4fff-8fff-ffffffffffff";

  test("GC teardown probes pass a 60s timeout and the removal the long remove bound", async () => {
    const wtPath = path.join(wtBase, handoffId);
    fs.mkdirSync(wtPath, { recursive: true });

    const calls: { isRemove: boolean; timeout: number | undefined }[] = [];
    const runner: WorktreeCommandRunner = (_cmd, args, opts) => {
      const isRemove = args.includes("remove");
      calls.push({ isRemove, timeout: opts?.timeout });
      if (args.includes("worktree") && args.includes("list")) {
        return Promise.resolve({
          stdout: `worktree ${wtPath}\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/agent/x\n\n`,
          stderr: "",
        });
      }
      if (isRemove) {
        fs.rmSync(wtPath, { recursive: true, force: true });
      }
      return Promise.resolve({ stdout: "", stderr: "" });
    };

    const manager = new WorktreeManager({
      mainRepoDir: repo,
      rootDir: path.join(fixtureRoot, "unused"),
      runner,
    });
    seedHandle(manager, handoffId, wtPath, "agent/x");

    const result = await manager.teardownWorktree(handoffId, false, undefined, true, wtPath, false);

    expect(result.worktreeRemoved).toBe(true);
    expect(calls.length).toBeGreaterThan(3);
    // Round 5 D1: the GC removal is the one call allowed to run longer than a
    // probe; every other teardown git call stays at the 60s bound.
    expect(calls.some((call) => call.isRemove && call.timeout === 15 * 60_000)).toBe(true);
    expect(calls.every((call) => call.isRemove || call.timeout === 60_000)).toBe(true);
  });
});
