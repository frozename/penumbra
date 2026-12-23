import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { type WorktreeHandle, WorktreeManager } from "@src/worktree/manager.js";
import { branchMatchesHandoffNaming } from "@src/worktree/teardown-safety.js";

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

// Deterministic recursive tree fingerprint: every entry's kind, symlink
// target and file content, sorted so construction-order noise is ignored.
function snapshotTree(dir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop() ?? "";
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const rel = path.relative(dir, fullPath);
      if (entry.isSymbolicLink()) {
        out.push(`symlink ${rel} -> ${fs.readlinkSync(fullPath)}`);
      } else if (entry.isDirectory()) {
        out.push(`dir ${rel}`);
        stack.push(fullPath);
      } else {
        out.push(`file ${rel}: ${fs.readFileSync(fullPath, "utf8")}`);
      }
    }
  }
  return out.sort();
}

describe("D2: the GC path pre-cleans nothing; git worktree remove does the deleting", () => {
  const handoffId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  let fixtureRoot = "";
  let repo = "";
  let wtBase = "";
  let wtPath = "";

  beforeEach(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r3-d2-"));
    repo = path.join(fixtureRoot, "repo");
    await initRepo(repo);
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n.test-storage\n");
    await git(repo, ["add", ".gitignore"]);
    await git(repo, ["commit", "-m", "ignore caches"]);
    fs.writeFileSync(path.join(repo, "data.txt"), "precious\n");
    await git(repo, ["add", "data.txt"]);
    await git(repo, ["commit", "-m", "tracked file"]);
    wtBase = `${repo}-worktrees`;
    wtPath = path.join(wtBase, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
  });

  function gcManager(): WorktreeManager {
    return new WorktreeManager({
      mainRepoDir: repo,
      rootDir: path.join(fixtureRoot, "unused-default-root"),
    });
  }

  async function gcTeardown(manager: WorktreeManager): Promise<void> {
    await manager.teardownWorktree(handoffId, false, undefined, true, wtPath, false);
  }

  test("a refused removal leaves scratch, markers and work byte-for-byte intact", async () => {
    // Untracked content git refuses to remove: the old GC pre-clean deleted
    // .test-storage and the mode marker before git got to refuse.
    fs.writeFileSync(path.join(wtPath, "data.txt"), "precious-changed\n");
    fs.writeFileSync(path.join(wtPath, "notes.txt"), "untracked work\n");
    fs.mkdirSync(path.join(wtPath, ".test-storage"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, ".test-storage", "scratch.db"), "data\n");
    fs.writeFileSync(path.join(wtPath, ".penumbra-worktree-mode"), "symlink_mirror\n");
    fs.mkdirSync(path.join(wtPath, "node_modules", "real"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "node_modules", "real", "index.js"), "keep me\n");
    const before = snapshotTree(wtPath);

    const manager = gcManager();
    let rejected = false;
    try {
      await gcTeardown(manager);
    } catch {
      rejected = true;
    }

    expect(rejected).toBe(true);
    expect(snapshotTree(wtPath)).toEqual(before);
    expect(fs.readFileSync(path.join(wtPath, ".test-storage", "scratch.db"), "utf8")).toBe(
      "data\n",
    );
    expect(fs.existsSync(path.join(wtPath, ".penumbra-worktree-mode"))).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(true);
  });

  test("a clean worktree's ignored content is deleted by git itself, target symlink untouched", async () => {
    // Ignored caches inside the worktree (scratch store + a symlinked
    // node_modules pointing at the main checkout) must survive a refused
    // removal and be removed by git — never followed — on success.
    const mainNm = path.join(repo, "node_modules");
    fs.mkdirSync(mainNm, { recursive: true });
    fs.writeFileSync(path.join(mainNm, "index.js"), "main deps\n");
    fs.symlinkSync(mainNm, path.join(wtPath, "node_modules"), "dir");
    fs.mkdirSync(path.join(wtPath, ".test-storage"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, ".test-storage", "scratch.db"), "data\n");

    const manager = gcManager();
    await gcTeardown(manager);

    expect(fs.existsSync(wtPath)).toBe(false);
    expect(fs.existsSync(mainNm)).toBe(true);
    expect(fs.readFileSync(path.join(mainNm, "index.js"), "utf8")).toBe("main deps\n");
  });

  test("a refused removal never touches a symlinked node_modules target", async () => {
    const mainNm = path.join(repo, "node_modules");
    fs.mkdirSync(mainNm, { recursive: true });
    fs.writeFileSync(path.join(mainNm, "index.js"), "main deps\n");
    fs.symlinkSync(mainNm, path.join(wtPath, "node_modules"), "dir");
    fs.writeFileSync(path.join(wtPath, "notes.txt"), "untracked work\n");

    const manager = gcManager();
    let rejected = false;
    try {
      await gcTeardown(manager);
    } catch {
      rejected = true;
    }

    expect(rejected).toBe(true);
    expect(fs.existsSync(mainNm)).toBe(true);
    expect(fs.readFileSync(path.join(mainNm, "index.js"), "utf8")).toBe("main deps\n");
    expect(fs.existsSync(wtPath)).toBe(true);
  });
});

describe("D4: the branch delete guard is GC-only; daemon keeps main's land-status behaviour", () => {
  // shortid of this handoff id is "12345678" (first 8 hex chars).
  const handoffId = "12345678-cccc-4ccc-8ccc-cccccccccccc";
  const collisionBranch = "feat/widget_12345678-2";
  let fixtureRoot = "";
  let repo = "";
  let wtBase = "";
  let wtPath = "";

  beforeEach(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r3-d4-"));
    repo = path.join(fixtureRoot, "repo");
    await initRepo(repo);
    wtBase = `${repo}-worktrees`;
    wtPath = path.join(wtBase, "wt-one");
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
  });

  function seedManager(branchName: string): WorktreeManager {
    const manager = new WorktreeManager({
      mainRepoDir: repo,
      rootDir: path.join(fixtureRoot, "unused-default-root"),
    });
    (manager as unknown as { worktrees: Map<string, WorktreeHandle> }).worktrees.set(handoffId, {
      handoffId,
      path: wtPath,
      branchName,
      storageRoot: path.join(wtPath, ".test-storage"),
      createdAt: new Date().toISOString(),
      status: "created",
      worktreeMode: "symlink_mirror",
    });
    return manager;
  }

  async function branchExists(name: string): Promise<boolean> {
    try {
      await git(repo, ["show-ref", "--verify", `refs/heads/${name}`]);
      return true;
    } catch {
      return false;
    }
  }

  test("the daemon path deletes a landed collision-suffixed branch (unchanged from main)", async () => {
    await git(repo, ["worktree", "add", wtPath, "-b", collisionBranch]);

    const manager = seedManager(collisionBranch);
    const result = await manager.teardownWorktree(handoffId);

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(true);
    expect(await branchExists(collisionBranch)).toBe(false);
  });

  test("the daemon path preserves an unlanded collision-suffixed branch", async () => {
    await git(repo, ["worktree", "add", wtPath, "-b", collisionBranch]);
    fs.writeFileSync(path.join(wtPath, "unique.txt"), "unique work\n");
    await git(wtPath, ["add", "unique.txt"]);
    await git(wtPath, ["commit", "-m", "unique"]);

    const manager = seedManager(collisionBranch);
    const result = await manager.teardownWorktree(handoffId);

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(await branchExists(collisionBranch)).toBe(true);
  });

  test("the GC path accepts the collision suffix and deletes the landed branch", async () => {
    await git(repo, ["worktree", "add", wtPath, "-b", collisionBranch]);

    const manager = seedManager(collisionBranch);
    const result = await manager.teardownWorktree(
      handoffId,
      /*force=*/ false,
      undefined,
      /*deleteBranch=*/ true,
      wtPath,
      /*allowForceRetry=*/ false,
    );

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(true);
    expect(await branchExists(collisionBranch)).toBe(false);
  });
});

describe("D4: branchMatchesHandoffNaming accepts the daemon collision suffix", () => {
  const handoffId = "12345678-cccc-4ccc-8ccc-cccccccccccc";

  test("accepts the plain, legacy and collision-suffixed shapes", () => {
    expect(branchMatchesHandoffNaming("feat/foo_12345678", handoffId)).toBe(true);
    expect(branchMatchesHandoffNaming("feat/foo_12345678-2", handoffId)).toBe(true);
    expect(branchMatchesHandoffNaming("feat/foo_12345678-12", handoffId)).toBe(true);
    expect(branchMatchesHandoffNaming(`agent/${handoffId}`, handoffId)).toBe(true);
  });

  test("rejects foreign shortids, missing suffixes and human branches", () => {
    expect(branchMatchesHandoffNaming("feat/foo_99999999-2", handoffId)).toBe(false);
    expect(branchMatchesHandoffNaming("feat/foo", handoffId)).toBe(false);
    expect(branchMatchesHandoffNaming("human-feature", handoffId)).toBe(false);
    expect(branchMatchesHandoffNaming("feat/foo_12345678-extra", handoffId)).toBe(false);
  });
});
