import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { type WorktreeHandle, WorktreeManager } from "@src/worktree/manager.js";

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

describe("D2: GC teardown verifies removability before destroying anything", () => {
  const handoffId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let fixtureRoot = "";
  let repo = "";
  let wtBase = "";
  let wtPath = "";

  beforeEach(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r2-d2-"));
    repo = path.join(fixtureRoot, "repo");
    await initRepo(repo);
    fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n.test-storage\n");
    await git(repo, ["add", ".gitignore"]);
    await git(repo, ["commit", "-m", "ignore caches"]);
    fs.writeFileSync(path.join(repo, "bun.lock"), "lockfile\n");
    fs.writeFileSync(path.join(repo, "data.txt"), "precious\n");
    await git(repo, ["add", "bun.lock", "data.txt"]);
    await git(repo, ["commit", "-m", "tracked files"]);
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

  function seedScratchAndWork(): void {
    // Tracked-file modifications plus penumbra scratch: a non-force remove
    // would fail on the modifications, so nothing may be deleted first.
    fs.writeFileSync(path.join(wtPath, "bun.lock"), "lockfile-corrupted\n");
    fs.writeFileSync(path.join(wtPath, "data.txt"), "precious-changed\n");
    fs.mkdirSync(path.join(wtPath, ".test-storage"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, ".test-storage", "scratch.db"), "data\n");
    fs.mkdirSync(path.join(wtPath, "node_modules", "real"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "node_modules", "real", "index.js"), "keep me\n");
    fs.writeFileSync(path.join(wtPath, ".penumbra-worktree-mode"), "symlink_mirror\n");
  }

  test("a locked worktree is left byte-for-byte intact and the teardown rejects", async () => {
    seedScratchAndWork();
    await git(repo, ["worktree", "lock", wtPath, "--reason", "under investigation"]);
    const before = snapshotTree(wtPath);

    const manager = gcManager();
    let rejected = false;
    try {
      await manager.teardownWorktree(handoffId, false, undefined, true, wtPath, false);
    } catch {
      rejected = true;
    }

    expect(rejected).toBe(true);
    expect(snapshotTree(wtPath)).toEqual(before);
    expect(fs.existsSync(path.join(wtPath, ".test-storage", "scratch.db"))).toBe(true);
    expect(fs.readFileSync(path.join(wtPath, "bun.lock"), "utf8")).toBe("lockfile-corrupted\n");
    expect(fs.existsSync(path.join(wtPath, "node_modules", "real", "index.js"))).toBe(true);
  });

  test("a worktree whose repo declares submodules is left intact and the teardown rejects", async () => {
    const inner = path.join(fixtureRoot, "inner");
    fs.mkdirSync(inner, { recursive: true });
    await git(inner, ["init", "-b", "main"]);
    await git(inner, ["config", "user.email", "test@example.com"]);
    await git(inner, ["config", "user.name", "test"]);
    fs.writeFileSync(path.join(inner, "inner.txt"), "inner\n");
    await git(inner, ["add", "."]);
    await git(inner, ["commit", "-m", "inner init"]);
    await execFile(
      "git",
      [
        "-C",
        repo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        path.relative(repo, inner),
        "sub",
      ],
      { encoding: "utf8" },
    );
    await git(repo, ["commit", "-m", "add submodule"]);
    // The worktree created in beforeEach predates the submodule commit; make a
    // fresh one on the submodule-bearing tip.
    const subWt = path.join(wtBase, handoffId);
    fs.rmSync(subWt, { recursive: true, force: true });
    await git(repo, ["worktree", "prune"]);
    await git(repo, ["worktree", "add", subWt, "-b", "agent/r2-submodule-holder"]);
    fs.mkdirSync(path.join(subWt, ".test-storage"), { recursive: true });
    fs.writeFileSync(path.join(subWt, ".test-storage", "scratch.db"), "data\n");
    const before = snapshotTree(subWt);

    const manager = gcManager();
    let rejected = false;
    try {
      await manager.teardownWorktree(handoffId, false, undefined, true, subWt, false);
    } catch {
      rejected = true;
    }

    expect(rejected).toBe(true);
    expect(snapshotTree(subWt)).toEqual(before);
  });

  test("a clean unlocked worktree is removed and its symlinked node_modules unlinked", async () => {
    const mainNm = path.join(fixtureRoot, "main-nm");
    fs.mkdirSync(mainNm, { recursive: true });
    fs.symlinkSync(mainNm, path.join(wtPath, "node_modules"), "dir");

    const manager = gcManager();
    const result = await manager.teardownWorktree(handoffId, false, undefined, true, wtPath, false);

    expect(result.worktreeRemoved).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
  });
});

describe("D4: discovery only adopts genuine linked worktrees", () => {
  const handoffId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  let fixtureRoot = "";
  let repo = "";
  let base = "";

  beforeEach(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r2-d4-"));
    repo = path.join(fixtureRoot, "repo");
    await initRepo(repo);
    base = `${repo}-worktrees`;
    fs.mkdirSync(base, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(`${repo}-worktrees`, { recursive: true, force: true });
  });

  // GC discovery (discoveryOnly) is the eligibility gate that must reject
  // full clones and foreign gitdirs; daemon rediscovery deliberately keeps
  // main's lenient existsSync(.git) behaviour.
  function managerFor(protectedRoots?: Set<string>): WorktreeManager {
    return new WorktreeManager({
      mainRepoDir: repo,
      rootDir: base,
      discoveryOnly: true,
      ...(protectedRoots !== undefined ? { protectedRoots } : {}),
    });
  }

  test("a full clone (.git directory) named like a handoff is never discovered", async () => {
    const clonePath = path.join(base, handoffId);
    await initRepo(clonePath);

    const manager = managerFor();
    expect(manager.listWorktrees()).toHaveLength(0);
    expect(await manager.discoverOrphanWorktrees()).toHaveLength(0);
  });

  test("a gitfile pointing at a real non-worktree gitdir is never discovered", async () => {
    const otherRepo = path.join(fixtureRoot, "other");
    await initRepo(otherRepo);
    const wtPath = path.join(base, handoffId);
    fs.mkdirSync(wtPath, { recursive: true });
    fs.writeFileSync(path.join(wtPath, ".git"), `gitdir: ${path.join(otherRepo, ".git")}\n`);

    const manager = managerFor();
    expect(manager.listWorktrees()).toHaveLength(0);
    expect(await manager.discoverOrphanWorktrees()).toHaveLength(0);
  });

  test("a genuine linked worktree under a protected root is never discovered", async () => {
    const wtPath = path.join(base, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);

    const manager = managerFor(new Set([wtPath, fs.realpathSync(wtPath)]));
    expect(manager.listWorktrees()).toHaveLength(0);
    expect(await manager.discoverOrphanWorktrees()).toHaveLength(0);
  });
});

describe("D5: branch deletion never destroys non-handoff or in-use branches", () => {
  const handoffId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  let fixtureRoot = "";
  let repo = "";
  let wtBase = "";

  beforeEach(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r2-d5-"));
    repo = path.join(fixtureRoot, "repo");
    await initRepo(repo);
    wtBase = `${repo}-worktrees`;
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
  });

  function seedManager(wtPath: string, branchName: string): WorktreeManager {
    const manager = new WorktreeManager({
      mainRepoDir: repo,
      rootDir: path.join(fixtureRoot, "unused"),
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

  test("a branch checked out in another worktree survives teardown", async () => {
    const wt1 = path.join(wtBase, "wt-one");
    const wt2 = path.join(wtBase, "wt-two");
    await git(repo, ["worktree", "add", wt1, "-b", "agent/other-real"]);
    await git(repo, ["worktree", "add", wt2, "-b", `agent/${handoffId}`]);

    // The handle claims agent/<handoffId> but the worktree to remove sits on
    // a different branch while agent/<handoffId> is checked out in wt2.
    const manager = seedManager(wt1, `agent/${handoffId}`);
    const result = await manager.teardownWorktree(handoffId);

    expect(result.worktreeRemoved).toBe(true);
    expect(fs.existsSync(wt1)).toBe(false);
    expect(result.branchDeleted).toBe(false);
    expect(await branchExists(`agent/${handoffId}`)).toBe(true);
  });

  test("a human-created branch (not handoff naming) survives GC teardown", async () => {
    const wt1 = path.join(wtBase, "wt-one");
    await git(repo, ["worktree", "add", wt1, "--detach"]);
    await git(repo, ["branch", "human-feature"]);

    // The naming delete guard is GC-path only (D4): the daemon path keeps
    // main's land-status-only behaviour.
    const manager = seedManager(wt1, "human-feature");
    const result = await manager.teardownWorktree(
      handoffId,
      /*force=*/ false,
      undefined,
      /*deleteBranch=*/ true,
      wt1,
      /*allowForceRetry=*/ false,
    );

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(await branchExists("human-feature")).toBe(true);
  });

  test("the default branch is never deleted even if a handle claims it", async () => {
    const wt1 = path.join(wtBase, "wt-one");
    await git(repo, ["worktree", "add", wt1, "-b", "agent/some-other"]);

    const manager = seedManager(wt1, "main");
    const result = await manager.teardownWorktree(handoffId);

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(await branchExists("main")).toBe(true);
  });
});

describe("D6: daemon teardown uses repoRootFor; git-common-dir is GC-only", () => {
  const handoffId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  let fixtureRoot = "";
  let repoA = "";
  let repoB = "";
  let wtBase = "";
  let wtPath = "";

  beforeEach(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-r2-d6-"));
    repoA = path.join(fixtureRoot, "repoA");
    repoB = path.join(fixtureRoot, "repoB");
    await initRepo(repoA);
    await initRepo(repoB);
    wtBase = `${repoA}-worktrees`;
    wtPath = path.join(wtBase, handoffId);
    await git(repoA, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
  });

  test("without a GC knownPath the repo resolves via repoRootFor, not git-common-dir", async () => {
    // No project mapping: repoRootFor falls back to mainRepoDir (repoB).
    // A daemon-path teardown must fail loudly instead of silently switching
    // to repoA via the worktree's gitdir.
    const manager = new WorktreeManager({
      mainRepoDir: repoB,
      rootDir: path.join(fixtureRoot, "unused"),
      extraDiscoveryBases: [wtBase],
    });

    let rejected = false;
    try {
      await manager.teardownWorktree(handoffId);
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(true);

    // The GC path (knownPath given) resolves the owning repo from the gitdir.
    const gcResult = await manager.teardownWorktree(
      handoffId,
      false,
      undefined,
      true,
      wtPath,
      false,
    );
    expect(gcResult.worktreeRemoved).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
  });
});
