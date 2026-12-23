import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-r3-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-r3-fx-"));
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

// Runs fn with PATH pointing at an empty directory so every git/lsof spawn
// fails (an empty PATH string makes Bun fall back to a default search path),
// then always restores the original PATH.
async function withBrokenPath<T>(fn: () => Promise<T>): Promise<T> {
  const originalPath = process.env.PATH;
  const emptyDir = mkdtempSync(join(tmpdir(), "penumbra-gc-r3-nopath-"));
  process.env.PATH = emptyDir;
  try {
    return await fn();
  } finally {
    process.env.PATH = originalPath;
    rmSync(emptyDir, { recursive: true, force: true });
  }
}

describe("D1: probe failures skip instead of collapsing into a clean verdict", () => {
  test("a transient git spawn failure skips a unique-commit worktree instead of reaping it", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    writeFileSync(join(repo, ".gitignore"), "scratch/\n");
    await execFileAsync("git", ["-C", repo, "add", ".gitignore"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "ignore scratch"]);

    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await execFileAsync("git", ["-C", repo, "worktree", "add", "--detach", wtPath]);
    writeFileSync(join(wtPath, "unique.txt"), "unique work\n");
    await execFileAsync("git", ["-C", wtPath, "add", "unique.txt"]);
    await execFileAsync("git", ["-C", wtPath, "commit", "-m", "unique"]);
    const uniqueSha = (
      await execFileAsync("git", ["-C", wtPath, "rev-parse", "HEAD"])
    ).stdout.trim();
    // Ignored content outside the allowlist: with a working probe this worktree
    // would skip as dirty_worktree; with a broken probe it must skip as
    // probe_error and never be reaped.
    mkdirSync(join(wtPath, "scratch"));
    writeFileSync(join(wtPath, "scratch", "notes.txt"), "wip\n");

    const registryPath = writeRegistry({ pa: repo });
    seedHandoff(handoffId, "completed", OLD_RESOLVED);

    const result = await withBrokenPath(() =>
      runWorktreeGc({
        storageRoot,
        apply: true,
        gracePeriodMs: GRACE_MS,
        liveCwdProbe: NO_LIVE_CWDS,
        projectRegistryPath: registryPath,
        mainRepoDir: repo,
        rootDir: join(fixtureRoot, "unused"),
      }),
    );

    expect(result.n_removed).toBe(0);
    expect(
      result.skipped.some((s) => s.handoff_id === handoffId && s.reason === "probe_error"),
    ).toBe(true);
    expect(existsSync(wtPath)).toBe(true);
    // The unique commit is still reachable through the shared object store.
    const reachable = (
      await execFileAsync("git", ["-C", repo, "rev-parse", "--verify", uniqueSha])
    ).stdout.trim();
    expect(reachable).toBe(uniqueSha);
  });

  test("defaultUnlandedWorkProbe throws when git cannot be spawned", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    await execFileAsync("git", ["-C", repo, "worktree", "add", "--detach", wtPath]);

    await withBrokenPath(async () => {
      await expectAsyncThrow(defaultUnlandedWorkProbe(wtPath), /rev-parse/);
    });
  });

  test("a non-checkout directory is not a probe failure for the unlanded probe", async () => {
    const plainDir = mkdtempSync(join(tmpdir(), "penumbra-gc-r3-plain-"));
    try {
      writeFileSync(join(plainDir, "loose.txt"), "not a repo\n");
      expect(await defaultUnlandedWorkProbe(plainDir)).toBe(false);
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });

  test("gitStatusIsDirty raises GcProbeError when git cannot be spawned", async () => {
    const repo = join(fixtureRoot, "repo");
    await initGitRepo(repo);
    let caught: unknown;
    try {
      await withBrokenPath(() => gitStatusIsDirty(repo));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GcProbeError);
    expect((caught as GcProbeError).unverifiable).toBe(false);
  });
});

describe("D6: dry run reports unreadable and missing-gitdir worktrees as skipped", () => {
  test("a gitfile whose gitdir is missing is skipped as unverifiable, not a candidate", async () => {
    const repo = join(fixtureRoot, "repo");
    mkdirSync(repo, { recursive: true });
    const registryPath = writeRegistry({ pa: repo });
    const handoffId = randomUUID();
    const wtPath = join(`${repo}-worktrees`, handoffId);
    mkdirSync(wtPath, { recursive: true });
    writeFileSync(join(wtPath, ".git"), "gitdir: /nonexistent/moved/repo/.git/worktrees/x\n");
    writeFileSync(join(wtPath, "keep.txt"), "do not touch\n");
    seedHandoff(handoffId, "completed", OLD_RESOLVED);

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
      result.skipped.some((s) => s.handoff_id === handoffId && s.reason === "unverifiable"),
    ).toBe(true);
    expect(existsSync(join(wtPath, "keep.txt"))).toBe(true);
  });
});

describe("D7: build-cache allowlist position rules", () => {
  let repo = "";

  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), "penumbra-gc-r3-d7-"));
    await initGitRepo(repo);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  async function commitGitignore(patterns: string[]): Promise<void> {
    writeFileSync(join(repo, ".gitignore"), `${patterns.join("\n")}\n`);
    await execFileAsync("git", ["-C", repo, "add", ".gitignore"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "ignore patterns"]);
  }

  test("a top-level ignored build directory is a cache, not dirty", async () => {
    await commitGitignore(["build/"]);
    mkdirSync(join(repo, "build"));
    writeFileSync(join(repo, "build", "out.js"), "compiled\n");
    expect(await gitStatusIsDirty(repo)).toBe(false);
  });

  test("a nested ignored node_modules at any depth is a cache, not dirty", async () => {
    await commitGitignore(["node_modules"]);
    // A tracked sibling keeps git from collapsing the whole packages/ subtree
    // into one ignored entry: the nested node_modules is listed on its own.
    mkdirSync(join(repo, "packages", "x"), { recursive: true });
    writeFileSync(join(repo, "packages", "x", "package.json"), '{"name": "x"}\n');
    await execFileAsync("git", ["-C", repo, "add", "packages/x/package.json"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "workspace"]);
    mkdirSync(join(repo, "packages", "x", "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "packages", "x", "node_modules", "pkg", "index.js"), "dep\n");
    expect(await gitStatusIsDirty(repo)).toBe(false);
  });

  test("a nested ignored build directory with hand-written content is dirty", async () => {
    await commitGitignore(["build/"]);
    // Tracked siblings keep git listing the nested build/ on its own instead
    // of collapsing the whole subtree.
    mkdirSync(join(repo, "packages", "x"), { recursive: true });
    writeFileSync(join(repo, "packages", "x", "package.json"), '{"name": "x"}\n');
    await execFileAsync("git", ["-C", repo, "add", "packages/x/package.json"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "workspace"]);
    mkdirSync(join(repo, "packages", "x", "build"), { recursive: true });
    writeFileSync(join(repo, "packages", "x", "build", "handwritten.txt"), "not a cache\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
  });

  test("a nested ignored target directory with hand-written content is dirty", async () => {
    await commitGitignore(["target/"]);
    mkdirSync(join(repo, "crates", "app"), { recursive: true });
    writeFileSync(join(repo, "crates", "app", "Cargo.toml"), "[package]\n");
    await execFileAsync("git", ["-C", repo, "add", "crates/app/Cargo.toml"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "crate"]);
    mkdirSync(join(repo, "crates", "app", "target"), { recursive: true });
    writeFileSync(join(repo, "crates", "app", "target", "notes.txt"), "hand written\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
  });
});

describe("D3: one for-each-ref --contains pass scales to many worktrees and refs", () => {
  test("200 worktrees over a 1,000-ref repo classify in well under 60s", async () => {
    const repo = join(fixtureRoot, "repo");
    mkdirSync(repo, { recursive: true });
    await execFileAsync("git", ["-C", repo, "init", "-b", "main"]);
    await execFileAsync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", repo, "config", "user.name", "test"]);
    await execFileAsync("git", ["-C", repo, "commit", "--allow-empty", "-m", "init"]);
    const headSha = (await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim();

    // 1,000 refs in one packed-refs file: the old per-ref merge-base probe
    // would spawn hundreds of thousands of git processes for 200 candidates.
    const packedLines = ["# pack-refs with: peeled fully-peeled sorted"];
    for (let i = 0; i < 1_000; i++) {
      packedLines.push(`${headSha} refs/heads/r${String(i).padStart(3, "0")}`);
    }
    writeFileSync(join(repo, ".git", "packed-refs"), `${packedLines.join("\n")}\n`);

    const handoffIds: string[] = [];
    const base = `${repo}-worktrees`;
    mkdirSync(base, { recursive: true });
    for (let i = 0; i < 200; i++) {
      const handoffId = randomUUID();
      handoffIds.push(handoffId);
      await execFileAsync("git", [
        "-C",
        repo,
        "worktree",
        "add",
        "--detach",
        join(base, handoffId),
      ]);
      seedHandoff(handoffId, "completed", OLD_RESOLVED);
    }
    const registryPath = writeRegistry({ pa: repo });

    const startMs = Date.now();
    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      projectRegistryPath: registryPath,
      mainRepoDir: repo,
      rootDir: join(fixtureRoot, "unused"),
    });
    const elapsedMs = Date.now() - startMs;

    expect(result.skipped).toHaveLength(0);
    expect(result.candidates.map((c) => c.handoff_id).sort()).toEqual([...handoffIds].sort());
    expect(elapsedMs).toBeLessThan(60_000);
  }, 120_000);
});
