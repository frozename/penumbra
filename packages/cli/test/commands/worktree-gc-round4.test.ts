import { loadSqliteVec, migrate, type WorktreeHandle } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  defaultUnlandedWorkProbe,
  GcProbeError,
  gitStatusIsDirty,
  type LiveCwdProbe,
  runWorktreeGc,
} from "@src/commands/worktree-gc.js";

import { expectAsyncThrow } from "./_helpers.js";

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
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-r4-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-r4-fx-"));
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

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return stdout.trim();
}

async function initGitRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@example.com"]);
  await git(dir, ["config", "user.name", "test"]);
  writeFileSync(join(dir, "README.md"), "# test\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "init"]);
}

// Prepends a directory holding fake `git`/`lsof` executables to PATH for the
// duration of fn, then always restores the original PATH.
async function withShimmedBinDir<T>(
  files: Record<string, string>,
  fn: () => Promise<T>,
): Promise<T> {
  const originalPath = process.env.PATH;
  const shimDir = mkdtempSync(join(tmpdir(), "penumbra-gc-r4-shim-"));
  for (const [name, body] of Object.entries(files)) {
    const target = join(shimDir, name);
    writeFileSync(target, body);
    chmodSync(target, 0o755);
  }
  process.env.PATH = `${shimDir}:${originalPath ?? ""}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = originalPath;
    rmSync(shimDir, { recursive: true, force: true });
  }
}

const HANGING_GIT = "#!/bin/sh\nsleep 30\n";
const SILENT_GIT = "#!/bin/sh\nexit 0\n";

describe("D1: the dirty probe sees work that git status hides", () => {
  test("untracked files hidden by status.showUntrackedFiles=no are still dirty", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    await git(repo, ["config", "status.showUntrackedFiles", "no"]);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
    writeFileSync(join(wtPath, "untracked-notes.txt"), "keep me\n");

    // Sanity: plain git status in the worktree really does hide the file,
    // which is the whole point of the -c override in the probe.
    expect(await git(wtPath, ["status", "--porcelain"])).toBe("");
    expect(await gitStatusIsDirty(wtPath)).toBe(true);
  });

  test("an assume-unchanged tracked file with local edits is dirty", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
    await git(wtPath, ["update-index", "--assume-unchanged", "README.md"]);
    writeFileSync(join(wtPath, "README.md"), "# edited locally, hidden from status\n");

    expect(await git(wtPath, ["status", "--porcelain"])).toBe("");
    expect(await gitStatusIsDirty(wtPath)).toBe(true);
  });

  test("a skip-worktree tracked file with local edits is dirty", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
    await git(wtPath, ["update-index", "--skip-worktree", "README.md"]);
    writeFileSync(join(wtPath, "README.md"), "# skip-worktree edit, hidden from status\n");

    expect(await git(wtPath, ["status", "--porcelain"])).toBe("");
    expect(await gitStatusIsDirty(wtPath)).toBe(true);
  });

  test("apply skips an assume-unchanged worktree instead of reaping it", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
    await git(wtPath, ["update-index", "--assume-unchanged", "README.md"]);
    writeFileSync(join(wtPath, "README.md"), "# hidden local edit\n");
    seedHandoff(handoffId, "completed", OLD_RESOLVED);
    const registryPath = writeRegistry({ pa: repo });

    const teardownCalls: string[] = [];
    const result = await runWorktreeGc({
      storageRoot,
      apply: true,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      worktreeManager: {
        listWorktrees: (): WorktreeHandle[] => [
          {
            handoffId,
            path: wtPath,
            branchName: `agent/${handoffId}`,
            storageRoot: join(wtPath, ".test-storage"),
            createdAt: OLD_RESOLVED,
            status: "created",
            worktreeMode: "symlink_mirror",
          },
        ],
        teardownWorktree: (id: string): Promise<unknown> => {
          teardownCalls.push(id);
          return Promise.resolve({ worktreeRemoved: true });
        },
      },
      projectRegistryPath: registryPath,
      mainRepoDir: repo,
      rootDir: join(fixtureRoot, "unused"),
    });

    expect(result.n_removed).toBe(0);
    expect(teardownCalls).toEqual([]);
    expect(
      result.skipped.some((s) => s.handoff_id === handoffId && s.reason === "dirty_worktree"),
    ).toBe(true);
    expect(existsSync(wtPath)).toBe(true);
    expect(readFileSync(join(wtPath, "README.md"), "utf8")).toBe("# hidden local edit\n");
  });
});

describe("D2: classification rejects worktrees teardown would refuse", () => {
  test("a locked worktree is skipped as locked, not listed as would-remove", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", "--detach", wtPath]);
    await git(repo, ["worktree", "lock", wtPath, "--reason", "under investigation"]);
    seedHandoff(handoffId, "completed", OLD_RESOLVED);
    const registryPath = writeRegistry({ pa: repo });

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      projectRegistryPath: registryPath,
      mainRepoDir: repo,
      rootDir: join(fixtureRoot, "unused"),
    });

    expect(result.candidates).toHaveLength(0);
    expect(result.skipped.some((s) => s.handoff_id === handoffId && s.reason === "locked")).toBe(
      true,
    );
    expect(existsSync(wtPath)).toBe(true);
  });

  test("a worktree in a repo declaring submodules is skipped as submodules", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    writeFileSync(
      join(repo, ".gitmodules"),
      '[submodule "fake"]\n\tpath = fake\n\turl = https://example.invalid/fake.git\n',
    );
    await git(repo, ["add", ".gitmodules"]);
    await git(repo, ["commit", "-m", "declare submodule"]);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);
    seedHandoff(handoffId, "completed", OLD_RESOLVED);
    const registryPath = writeRegistry({ pa: repo });

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      projectRegistryPath: registryPath,
      mainRepoDir: repo,
      rootDir: join(fixtureRoot, "unused"),
    });

    expect(result.candidates).toHaveLength(0);
    expect(
      result.skipped.some((s) => s.handoff_id === handoffId && s.reason === "submodules"),
    ).toBe(true);
    expect(existsSync(wtPath)).toBe(true);
  });

  test("a worktree path git does not register is skipped as not_registered", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const realId = randomUUID();
    const realWt = join(`${repo}-worktrees`, realId);
    await git(repo, ["worktree", "add", "--detach", realWt]);

    // A directory whose gitfile points at another worktree's gitdir: git
    // commands resolve through it, but `git worktree list` never names it.
    const ghostId = randomUUID();
    const ghostWt = join(`${repo}-worktrees`, ghostId);
    mkdirSync(ghostWt, { recursive: true });
    writeFileSync(join(ghostWt, ".git"), `gitdir: ${join(realWt, ".git")}\n`);
    seedHandoff(ghostId, "completed", OLD_RESOLVED);
    const registryPath = writeRegistry({ pa: repo });

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      worktreeManager: {
        listWorktrees: (): WorktreeHandle[] => [
          {
            handoffId: ghostId,
            path: ghostWt,
            branchName: `agent/${ghostId}`,
            storageRoot: join(ghostWt, ".test-storage"),
            createdAt: OLD_RESOLVED,
            status: "created",
            worktreeMode: "symlink_mirror",
          },
        ],
        teardownWorktree: (id: string): Promise<unknown> =>
          Promise.reject(new Error(`teardown must not run for ${id}`)),
      },
      projectRegistryPath: registryPath,
      mainRepoDir: repo,
      rootDir: join(fixtureRoot, "unused"),
    });

    expect(result.candidates).toHaveLength(0);
    expect(
      result.skipped.some((s) => s.handoff_id === ghostId && s.reason === "not_registered"),
    ).toBe(true);
  });
});

describe("D3: every GC git probe carries a timeout", () => {
  test("gitStatusIsDirty raises a probe error when git hangs past the timeout", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", wtPath, "-b", `agent/${handoffId}`]);

    await withShimmedBinDir({ git: HANGING_GIT }, async () => {
      await expectAsyncThrow(gitStatusIsDirty(wtPath, { timeoutMs: 300 }), /git status failed/);
    });
  });

  test("defaultUnlandedWorkProbe raises a probe error when git hangs past the timeout", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", "--detach", wtPath]);

    await withShimmedBinDir({ git: HANGING_GIT }, async () => {
      await expectAsyncThrow(
        defaultUnlandedWorkProbe(wtPath, { timeoutMs: 300 }),
        /rev-parse HEAD failed/,
      );
    });
  });
});

describe("D4: an empty rev-parse HEAD is a probe failure, not a safe verdict", () => {
  test("defaultUnlandedWorkProbe throws when git resolves HEAD to no output", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await git(repo, ["worktree", "add", "--detach", wtPath]);

    await withShimmedBinDir({ git: SILENT_GIT }, async () => {
      let caught: unknown;
      try {
        await defaultUnlandedWorkProbe(wtPath);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(GcProbeError);
      expect(String(caught)).toMatch(/rev-parse HEAD/);
    });
  });
});
