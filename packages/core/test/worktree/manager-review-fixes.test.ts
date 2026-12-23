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

describe("WorktreeManager discovery-only construction", () => {
  let fixtureRoot = "";
  let mainRepoDir = "";
  let foreignBase = "";
  let wtPath = "";

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-review-"));
    mainRepoDir = path.join(fixtureRoot, "main");
    fs.mkdirSync(path.join(mainRepoDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepoDir, "node_modules", "pkg", "index.js"),
      "module.exports = 1;\n",
    );
    foreignBase = path.join(fixtureRoot, "foreign-worktrees");
    wtPath = path.join(foreignBase, "11111111-1111-4111-8111-111111111111");
    fs.mkdirSync(path.join(wtPath, "node_modules", "real"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "node_modules", "real", "index.js"), "keep me\n");
    fs.writeFileSync(path.join(wtPath, ".git"), "gitdir: /nonexistent/modules\n");
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  test("discoveryOnly construction never rewrites discovered node_modules and tags the owning project", () => {
    const before = snapshotTree(fixtureRoot);
    const manager = new WorktreeManager({
      mainRepoDir,
      rootDir: path.join(fixtureRoot, "unused-default-root"),
      extraDiscoveryBases: [foreignBase],
      discoveryOnly: true,
      resolveProjectIdForBase: (base: string): string | undefined =>
        base === foreignBase ? "pa" : undefined,
    });

    expect(snapshotTree(fixtureRoot)).toEqual(before);
    const handles = manager.listWorktrees();
    expect(handles).toHaveLength(1);
    expect(handles[0]?.projectId).toBe("pa");
    const nm = fs.lstatSync(path.join(wtPath, "node_modules"));
    expect(nm.isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(wtPath, "node_modules", "real", "index.js"), "utf8")).toBe(
      "keep me\n",
    );
  });

  test("contrast: without discoveryOnly the same construction repoints the foreign node_modules", () => {
    new WorktreeManager({
      mainRepoDir,
      rootDir: path.join(fixtureRoot, "unused-default-root"),
      extraDiscoveryBases: [foreignBase],
    });

    const nm = path.join(wtPath, "node_modules");
    expect(fs.lstatSync(nm).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(nm)).toBe(path.join(mainRepoDir, "node_modules"));
  });
});

describe("WorktreeManager teardown against the owning repo", () => {
  const handoffId = "22222222-2222-4222-8222-222222222222";
  let fixtureRoot = "";
  let repoA = "";
  let otherRepo = "";
  let wtBase = "";
  let wtPath = "";

  beforeEach(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-review-teardown-"));
    repoA = path.join(fixtureRoot, "repoA");
    otherRepo = path.join(fixtureRoot, "otherRepo");
    await initRepo(repoA);
    await initRepo(otherRepo);
    wtBase = `${repoA}-worktrees`;
    wtPath = path.join(wtBase, handoffId);
    await git(repoA, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
  });

  afterEach(() => {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(wtBase, { recursive: true, force: true });
  });

  function reviewManager(): WorktreeManager {
    return new WorktreeManager({
      rootDir: path.join(fixtureRoot, "unused-default-root"),
      mainRepoDir: otherRepo,
      extraDiscoveryBases: [wtBase],
      resolveProjectRoot: (project_id: string): string | undefined =>
        project_id === "pa" ? repoA : undefined,
      resolveProjectIdForBase: (base: string): string | undefined =>
        base === wtBase ? "pa" : undefined,
    });
  }

  test("removes a rediscovered foreign worktree via the repo that owns its gitdir", async () => {
    const manager = reviewManager();
    const result = await manager.teardownWorktree(handoffId);

    expect(result.worktreeRemoved).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
  });

  test("hydrates an orphan by known path and removes it without --force", async () => {
    fs.mkdirSync(path.join(wtPath, ".test-storage"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, ".test-storage", "worktree-mode"), "isolated_install\n");
    // Fleet repos ignore .test-storage/ via info/exclude; the GC path lets
    // `git worktree remove` delete ignored content itself (no pre-clean).
    fs.appendFileSync(path.join(repoA, ".git", "info", "exclude"), ".test-storage/\n");

    const manager = reviewManager();
    // isolated_install without the ready marker: rediscovery must not adopt it
    expect(manager.listWorktrees()).toHaveLength(0);

    const result = await manager.teardownWorktree(
      handoffId,
      /*force=*/ false,
      undefined,
      /*deleteBranch=*/ true,
      wtPath,
      /*allowForceRetry=*/ false,
    );

    expect(result.worktreeRemoved).toBe(true);
    expect(fs.existsSync(wtPath)).toBe(false);
  });
});

describe("WorktreeManager teardown force-retry policy", () => {
  const handoffId = "33333333-3333-4333-8333-333333333333";
  let rootDir = "";
  let repoDir = "";
  let fakeBinDir = "";
  let logPath = "";
  let originalPath: string | undefined;
  let originalLog: string | undefined;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-noretry-root-"));
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-noretry-repo-"));
    fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wt-noretry-bin-"));
    logPath = path.join(fakeBinDir, "git-calls.log");
    originalPath = process.env.PATH;
    originalLog = process.env["FAKE_GIT_LOG"];
    process.env["FAKE_GIT_LOG"] = logPath;
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ workspaces: [] }, null, 2),
    );

    const gitScript = [
      "#!/bin/sh",
      'echo "$*" >> "$FAKE_GIT_LOG"',
      'cmd="$*"',
      'case "$cmd" in',
      '  *"worktree remove --force "*)',
      "    target=${cmd##*worktree remove --force }",
      '    target=${target%\\"}',
      '    target=${target#\\"}',
      '    rm -rf "$target"',
      "    exit 0",
      "    ;;",
      '  *"worktree remove "*)',
      "    exit 1",
      "    ;;",
      '  *"rev-parse --git-common-dir"*)',
      "    exit 1",
      "    ;;",
      '  *"branch -D "*)',
      "    exit 0",
      "    ;;",
      '  *"rev-parse --verify --quiet "*)',
      "    exit 1",
      "    ;;",
      "  *)",
      "    exit 0",
      "    ;;",
      "esac",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(fakeBinDir, "git"), gitScript, { mode: 0o755 });
    process.env.PATH = `${fakeBinDir}${path.delimiter}${originalPath ?? ""}`;
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalLog === undefined) delete process.env["FAKE_GIT_LOG"];
    else process.env["FAKE_GIT_LOG"] = originalLog;
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  });

  function seedManager(): WorktreeManager {
    const manager = new WorktreeManager({ rootDir, mainRepoDir: repoDir });
    const worktreePath = path.join(rootDir, handoffId);
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, ".git"), "gitdir: /nonexistent/modules\n");
    (manager as unknown as { worktrees: Map<string, WorktreeHandle> }).worktrees.set(handoffId, {
      handoffId,
      path: worktreePath,
      branchName: `agent/${handoffId}`,
      storageRoot: path.join(worktreePath, ".test-storage"),
      createdAt: new Date().toISOString(),
      status: "created",
      worktreeMode: "symlink_mirror",
    });
    return manager;
  }

  function gitCalls(): string {
    try {
      return fs.readFileSync(logPath, "utf8");
    } catch {
      return "";
    }
  }

  test("allowForceRetry=false fails instead of retrying with --force", async () => {
    const manager = seedManager();
    let rejected = false;
    try {
      await manager.teardownWorktree(handoffId, false, undefined, true, undefined, false);
    } catch {
      rejected = true;
    }

    expect(rejected).toBe(true);
    expect(gitCalls()).not.toContain("worktree remove --force");
    expect(fs.existsSync(path.join(rootDir, handoffId))).toBe(true);
  });

  test("default teardown still retries with --force on failure", async () => {
    const manager = seedManager();
    const result = await manager.teardownWorktree(handoffId, false);

    expect(result.worktreeRemoved).toBe(true);
    expect(gitCalls()).toContain("worktree remove --force");
    expect(fs.existsSync(path.join(rootDir, handoffId))).toBe(false);
  });
});
