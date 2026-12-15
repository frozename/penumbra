import { loadSqliteVec, migrate, type WorktreeHandle } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  GcProbeError,
  gitStatusIsDirty,
  type LiveCwdProbe,
  runWorktreeGc,
} from "@src/commands/worktree-gc.js";

const execFileAsync = promisify(execFileCb);

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* sqlite already loaded */
}

const GRACE_MS = 2 * 60 * 60_000;
const OLD_RESOLVED = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
const NO_LIVE_CWDS: LiveCwdProbe = (): Set<string> => new Set();

let storageRoot = "";
let fixtureRoot = "";

beforeEach(() => {
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-r2-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-r2-fx-"));
});

afterEach(() => {
  if (storageRoot) rmSync(storageRoot, { recursive: true, force: true });
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

function seedHandoff(handoff_id: string, status: string, resolved_at: string | null): void {
  const db = new Database(join(storageRoot, "db.sqlite"));
  db.run(
    `INSERT INTO handoffs (
       handoff_id, ts, project_id, conversation_id, from_agent, to_agent,
       to_role, message, status, resolved_at, use_worktree, chain_task_type
     ) VALUES (?, '2026-05-01T00:00:00.000Z', NULL, ?, 'maestro', 'worker',
               NULL, 'do work', ?, ?, 1, 'implement_small')`,
    [handoff_id, `c-${handoff_id}`, status, resolved_at],
  );
  db.close();
}

function writeRegistry(roots: Record<string, string>): string {
  const registryPath = join(fixtureRoot, "projects.yaml");
  const lines = ["projects:"];
  for (const [projectId, rootPath] of Object.entries(roots)) {
    lines.push(`  - project_id: ${projectId}`);
    lines.push(`    root_path: ${rootPath}`);
    mkdirSync(rootPath, { recursive: true });
  }
  writeFileSync(registryPath, `${lines.join("\n")}\n`);
  return registryPath;
}

async function initGitRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await execFileAsync("git", ["-C", dir, "init", "-b", "main"]);
  await execFileAsync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
  await execFileAsync("git", ["-C", dir, "config", "user.name", "test"]);
  writeFileSync(join(dir, "README.md"), "# test\n");
  await execFileAsync("git", ["-C", dir, "add", "."]);
  await execFileAsync("git", ["-C", dir, "commit", "-m", "init"]);
}

describe("D1: the ignored-path allowlist covers fleet build caches", () => {
  let repo = "";

  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), "penumbra-gc-r2-d1-"));
    await initGitRepo(repo);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  test("fleet cache paths (.test-storage, .husky/_, *.tsbuildinfo, .npm, .bun, local_cache) are not dirty", async () => {
    writeFileSync(
      join(repo, ".gitignore"),
      [".test-storage/", ".npm/", ".bun/", "local_cache/", ".husky/_/", "*.tsbuildinfo", ""].join(
        "\n",
      ),
    );
    await execFileAsync("git", ["-C", repo, "add", ".gitignore"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "ignore caches"]);
    mkdirSync(join(repo, ".test-storage"), { recursive: true });
    writeFileSync(join(repo, ".test-storage", "scratch.db"), "db\n");
    mkdirSync(join(repo, ".npm", "_cacache"), { recursive: true });
    writeFileSync(join(repo, ".npm", "_cacache", "entry"), "cache\n");
    mkdirSync(join(repo, ".bun", "install-cache"), { recursive: true });
    writeFileSync(join(repo, ".bun", "install-cache", "entry"), "cache\n");
    mkdirSync(join(repo, "local_cache"), { recursive: true });
    writeFileSync(join(repo, "local_cache", "entry"), "cache\n");
    mkdirSync(join(repo, ".husky", "_"), { recursive: true });
    writeFileSync(join(repo, ".husky", "_", "husky.sh"), "#!/bin/sh\n");
    writeFileSync(join(repo, "tsconfig.tsbuildinfo"), "{}\n");
    expect(await gitStatusIsDirty(repo)).toBe(false);
  });

  test("genuinely untracked and modified tracked-area files stay dirty", async () => {
    writeFileSync(join(repo, "notes.txt"), "wip\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
    rmSync(join(repo, "notes.txt"));
    writeFileSync(join(repo, "README.md"), "# changed\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
  });

  test("ignored files outside the allowlist stay dirty", async () => {
    writeFileSync(join(repo, ".gitignore"), "scratch/\n");
    await execFileAsync("git", ["-C", repo, "add", ".gitignore"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "ignore scratch"]);
    mkdirSync(join(repo, "scratch"));
    writeFileSync(join(repo, "scratch", "notes.txt"), "wip\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
  });
});

describe("D3: dirty probes fail closed when git state cannot be read", () => {
  test("an unreadable .git directory raises a probe error, never a clean verdict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "penumbra-gc-r2-d3-"));
    try {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, "README.md"), "# test\n");
      let caught: unknown;
      try {
        await gitStatusIsDirty(dir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GcProbeError);
      expect((caught as GcProbeError).unverifiable).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a gitfile whose gitdir is missing raises an unverifiable error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "penumbra-gc-r2-d3b-"));
    try {
      writeFileSync(join(dir, ".git"), "gitdir: /nonexistent/moved/repo/.git/worktrees/x\n");
      writeFileSync(join(dir, "README.md"), "# test\n");
      let caught: unknown;
      try {
        await gitStatusIsDirty(dir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GcProbeError);
      expect((caught as GcProbeError).unverifiable).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("D4: GC discovery excludes full clones and never depends on cwd", () => {
  test("a full clone named like a handoff inside a worktree base is not a candidate", async () => {
    const repoRoot = join(fixtureRoot, "proj");
    const registryPath = writeRegistry({ pa: repoRoot });
    const cloneHandoffId = "e1e1e1e1-e1e1-41e1-81e1-e1e1e1e1e1e1";
    const clonePath = join(`${repoRoot}-worktrees`, cloneHandoffId);
    await initGitRepo(clonePath);
    seedHandoff(cloneHandoffId, "completed", OLD_RESOLVED);

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      dirtyWorktreeProbe: (): boolean => false,
      unlandedWorkProbe: (): Promise<boolean> => Promise.resolve(false),
      projectRegistryPath: registryPath,
      mainRepoDir: repoRoot,
    });

    expect(result.candidates).toHaveLength(0);
  });

  test("discovery bases come from the registry, not the process cwd", async () => {
    const repoRoot = join(fixtureRoot, "proj");
    const registryPath = writeRegistry({ pa: repoRoot });
    const registryHandoffId = "e2e2e2e2-e2e2-42e2-82e2-e2e2e2e2e2e2";
    const registryWt = join(`${repoRoot}-worktrees`, registryHandoffId);
    mkdirSync(registryWt, { recursive: true });
    writeFileSync(join(registryWt, ".git"), "gitdir: /nonexistent/modules\n");
    seedHandoff(registryHandoffId, "completed", OLD_RESOLVED);

    // A cwd-relative `<cwd>-worktrees` base with a look-alike handoff must be
    // ignored: GC discovery is registry-driven only.
    const cwdDir = mkdtempSync(join(tmpdir(), "penumbra-gc-r2-cwd-"));
    const originalCwd = process.cwd();
    try {
      const cwdWt = join(`${cwdDir}-worktrees`, "e3e3e3e3-e3e3-43e3-83e3-e3e3e3e3e3e3");
      mkdirSync(cwdWt, { recursive: true });
      writeFileSync(join(cwdWt, ".git"), "gitdir: /nonexistent/modules\n");
      seedHandoff("e3e3e3e3-e3e3-43e3-83e3-e3e3e3e3e3e3", "completed", OLD_RESOLVED);

      process.chdir(cwdDir);
      const result = await runWorktreeGc({
        storageRoot,
        apply: false,
        gracePeriodMs: GRACE_MS,
        liveCwdProbe: NO_LIVE_CWDS,
        dirtyWorktreeProbe: (): boolean => false,
        // Fake gitfile fixtures carry no readable git state; the discovery
        // assertions here are independent of the unlanded-HEAD probe.
        unlandedWorkProbe: (): Promise<boolean> => Promise.resolve(false),
        removabilityProbe: (): Promise<null> => Promise.resolve(null),
        projectRegistryPath: registryPath,
      });
      expect(result.candidates.map((c) => c.handoff_id)).toEqual([registryHandoffId]);
    } finally {
      process.chdir(originalCwd);
      rmSync(cwdDir, { recursive: true, force: true });
    }
  });

  test("an explicitly set PENUMBRA_WORKTREE_ROOT base is scanned", async () => {
    const repoRoot = join(fixtureRoot, "proj");
    const registryPath = writeRegistry({ pa: repoRoot });
    const envBase = join(fixtureRoot, "env-base");
    const envHandoffId = "e4e4e4e4-e4e4-44e4-84e4-e4e4e4e4e4e4";
    const envWt = join(envBase, envHandoffId);
    mkdirSync(envWt, { recursive: true });
    writeFileSync(join(envWt, ".git"), "gitdir: /nonexistent/modules\n");
    seedHandoff(envHandoffId, "completed", OLD_RESOLVED);

    process.env.PENUMBRA_WORKTREE_ROOT = envBase;
    try {
      const result = await runWorktreeGc({
        storageRoot,
        apply: false,
        gracePeriodMs: GRACE_MS,
        liveCwdProbe: NO_LIVE_CWDS,
        dirtyWorktreeProbe: (): boolean => false,
        unlandedWorkProbe: (): Promise<boolean> => Promise.resolve(false),
        removabilityProbe: (): Promise<null> => Promise.resolve(null),
        projectRegistryPath: registryPath,
      });
      expect(result.candidates.map((c) => c.handoff_id)).toEqual([envHandoffId]);
    } finally {
      delete process.env.PENUMBRA_WORKTREE_ROOT;
    }
  });
});

describe("D5: worktrees carrying unlanded work are never reaped", () => {
  async function makeRepoWithWorktree(
    handoffId: string,
    setup: (repo: string, wtPath: string) => Promise<void>,
  ): Promise<{ repo: string; wtPath: string; registryPath: string }> {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await setup(repo, wtPath);
    const registryPath = writeRegistry({ pa: repo });
    seedHandoff(handoffId, "completed", OLD_RESOLVED);
    return { repo, wtPath, registryPath };
  }

  test("a detached HEAD with unique commits is skipped as unlanded_work", async () => {
    const handoffId = "e5e5e5e5-e5e5-45e5-85e5-e5e5e5e5e5e5";
    const { wtPath, registryPath } = await makeRepoWithWorktree(handoffId, async (repo, wt) => {
      await execFileAsync("git", ["-C", repo, "worktree", "add", "--detach", wt]);
      writeFileSync(join(wt, "unique.txt"), "unique work\n");
      await execFileAsync("git", ["-C", wt, "add", "."]);
      await execFileAsync("git", ["-C", wt, "commit", "-m", "unique work"]);
    });

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      projectRegistryPath: registryPath,
      mainRepoDir: join(fixtureRoot, "repo"),
    });

    expect(result.candidates).toHaveLength(0);
    expect(result.skipped).toEqual([
      { handoff_id: handoffId, path: wtPath, reason: "unlanded_work" },
    ]);
  });

  test("a worktree whose commits are merged into main stays eligible", async () => {
    const handoffId = "e6e6e6e6-e6e6-46e6-86e6-e6e6e6e6e6e6";
    const { registryPath } = await makeRepoWithWorktree(handoffId, async (repo, wt) => {
      await execFileAsync("git", ["-C", repo, "worktree", "add", wt, "-b", `agent/${handoffId}`]);
      writeFileSync(join(wt, "landed.txt"), "landed work\n");
      await execFileAsync("git", ["-C", wt, "add", "."]);
      await execFileAsync("git", ["-C", wt, "commit", "-m", "landed work"]);
      await execFileAsync("git", ["-C", repo, "merge", `agent/${handoffId}`]);
    });

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      projectRegistryPath: registryPath,
      mainRepoDir: join(fixtureRoot, "repo"),
    });

    expect(result.candidates.map((c) => c.handoff_id)).toEqual([handoffId]);
    expect(result.skipped).toHaveLength(0);
  });

  test("a detached HEAD rescued by a surviving tag stays eligible", async () => {
    const handoffId = "e7e7e7e7-e7e7-47e7-87e7-e7e7e7e7e7e7";
    const { registryPath } = await makeRepoWithWorktree(handoffId, async (repo, wt) => {
      await execFileAsync("git", ["-C", repo, "worktree", "add", "--detach", wt]);
      writeFileSync(join(wt, "unique.txt"), "unique work\n");
      await execFileAsync("git", ["-C", wt, "add", "."]);
      await execFileAsync("git", ["-C", wt, "commit", "-m", "unique work"]);
      const { stdout } = await execFileAsync("git", ["-C", wt, "rev-parse", "HEAD"]);
      await execFileAsync("git", ["-C", repo, "tag", "rescue", stdout.trim()]);
    });

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      projectRegistryPath: registryPath,
      mainRepoDir: join(fixtureRoot, "repo"),
    });

    expect(result.candidates.map((c) => c.handoff_id)).toEqual([handoffId]);
    expect(result.skipped).toHaveLength(0);
  });
});

describe("D7: the live-cwd probe runs once for classification, not per candidate", () => {
  test("a dry run over many candidates probes lsof exactly once", async () => {
    const handoffIds = ["f1", "f2", "f3"];
    for (const id of handoffIds) seedHandoff(id, "completed", OLD_RESOLVED);
    let probeCalls = 0;
    const countingProbe: LiveCwdProbe = (): Set<string> => {
      probeCalls += 1;
      return new Set();
    };
    const wm = {
      listWorktrees: (): WorktreeHandle[] =>
        handoffIds.map((id) => ({
          handoffId: id,
          path: `/tmp/test-worktrees/${id}`,
          branchName: `agent/${id}`,
          storageRoot: `/tmp/test-worktrees/${id}/.test-storage`,
          createdAt: OLD_RESOLVED,
          status: "created" as const,
          worktreeMode: "symlink_mirror" as const,
        })),
      teardownWorktree: (): Promise<void> => Promise.resolve(),
    };

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: countingProbe,
      dirtyWorktreeProbe: (): boolean => false,
      unlandedWorkProbe: (): Promise<boolean> => Promise.resolve(false),
      worktreeManager: wm,
    });

    expect(result.candidates).toHaveLength(3);
    expect(probeCalls).toBe(1);
  });
});
