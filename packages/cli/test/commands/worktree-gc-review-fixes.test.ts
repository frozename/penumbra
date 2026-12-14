import { loadSqliteVec, migrate, type WorktreeHandle } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile as execFileCb, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";

import {
  collectLiveProcessCwds,
  createGcWorktreeManager,
  gitStatusIsDirty,
  type LiveCwdProbe,
  parseLsofCwdOutput,
  runWorktreeGc,
} from "@src/commands/worktree-gc.js";
import { runWorktreeStripNodeModules } from "@src/commands/worktree-strip-node-modules.js";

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
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-review-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-review-fx-"));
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

function countGcEvents(): number {
  const db = new Database(join(storageRoot, "db.sqlite"), { readonly: true });
  try {
    const row = db
      .query<
        { n: number },
        []
      >(`SELECT COUNT(*) AS n FROM dispatch_events WHERE kind='worktree.gc'`)
      .get();
    return row?.n ?? -1;
  } finally {
    db.close();
  }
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

// Foreign-repo fixture in the shape H1 worries about: a main checkout with a
// real node_modules, plus a discovered worktree whose node_modules is a real
// directory that a mirroring constructor would delete and repoint.
function makeHazardFixture(): { mainRepo: string; foreignRoot: string; wtPath: string } {
  const mainRepo = join(fixtureRoot, "main");
  mkdirSync(join(mainRepo, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(mainRepo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
  const foreignRoot = join(fixtureRoot, "foreign");
  mkdirSync(foreignRoot, { recursive: true });
  const wtPath = join(`${foreignRoot}-worktrees`, "44444444-4444-4444-8444-444444444444");
  mkdirSync(join(wtPath, "node_modules", "real"), { recursive: true });
  writeFileSync(join(wtPath, "node_modules", "real", "index.js"), "keep me\n");
  writeFileSync(join(wtPath, ".git"), "gitdir: /nonexistent/modules\n");
  return { mainRepo, foreignRoot, wtPath };
}

function snapshotTree(dir: string): string[] {
  const out: string[] = [];
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop() ?? "";
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const rel = join(relative(fixtureRoot, dir), entry.name);
      if (entry.isSymbolicLink()) {
        out.push(`symlink ${rel} -> ${readlinkSync(fullPath)}`);
      } else if (entry.isDirectory()) {
        out.push(`dir ${rel}`);
        stack.push(fullPath);
      } else {
        out.push(`file ${rel}: ${readFileSync(fullPath, "utf8")}`);
      }
    }
  }
  return out.sort();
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

describe("H1: GC manager construction and dry run are side-effect free", () => {
  test("constructing the GC manager over a foreign-root fixture leaves every tree byte-for-byte untouched", () => {
    const { mainRepo, foreignRoot } = makeHazardFixture();
    const registryPath = writeRegistry({ pa: foreignRoot });
    const before = snapshotTree(fixtureRoot);

    createGcWorktreeManager({
      mainRepoDir: mainRepo,
      projectRegistryPath: registryPath,
      rootDir: join(fixtureRoot, "unused"),
    });

    expect(snapshotTree(fixtureRoot)).toEqual(before);
  });

  test("a full dry run performs zero writes across the fixture trees", async () => {
    const { mainRepo, foreignRoot } = makeHazardFixture();
    const registryPath = writeRegistry({ pa: foreignRoot });
    seedHandoff("44444444-4444-4444-8444-444444444444", "completed", OLD_RESOLVED);
    const before = snapshotTree(fixtureRoot);

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      dirtyWorktreeProbe: (): boolean => false,
      // The hazard fixture's gitfile points at a missing gitdir; the zero-write
      // assertion is about manager construction, not git-state probing.
      unlandedWorkProbe: (): Promise<boolean> => Promise.resolve(false),
      removabilityProbe: (): Promise<null> => Promise.resolve(null),
      projectRegistryPath: registryPath,
      mainRepoDir: mainRepo,
      rootDir: join(fixtureRoot, "unused"),
    });

    expect(result.candidates.map((c) => c.handoff_id)).toEqual([
      "44444444-4444-4444-8444-444444444444",
    ]);
    expect(result.n_removed).toBe(0);
    expect(snapshotTree(fixtureRoot)).toEqual(before);
  });
});

describe("H2: live-cwd probe parses real lsof output and fails closed", () => {
  test("parseLsofCwdOutput extracts cwd paths from the n-lines of -F pcn output", () => {
    const stdout = [
      "p619",
      "cSafari",
      "n/Applications/Safari.app/Contents/MacOS/Safari",
      "p620",
      "czsh",
      "n/Users/alice/repos/project",
      "p621",
      "cnode",
      "n/",
      "",
    ].join("\n");

    expect(parseLsofCwdOutput(stdout)).toEqual(
      new Set([
        "/Applications/Safari.app/Contents/MacOS/Safari",
        "/Users/alice/repos/project",
        "/",
      ]),
    );
  });

  test("a live-cwd probe error skips every candidate instead of reaping them", async () => {
    seedHandoff("h-probe-fail", "completed", OLD_RESOLVED);
    const teardownCalls: string[] = [];
    const wm = {
      listWorktrees: (): WorktreeHandle[] => [
        {
          handoffId: "h-probe-fail",
          path: "/tmp/test-worktrees/h-probe-fail",
          branchName: "agent/h-probe-fail",
          storageRoot: "/tmp/test-worktrees/h-probe-fail/.test-storage",
          createdAt: OLD_RESOLVED,
          status: "created" as const,
          worktreeMode: "symlink_mirror" as const,
        },
      ],
      teardownWorktree: (id: string): Promise<void> => {
        teardownCalls.push(id);
        return Promise.resolve();
      },
    };

    const result = await runWorktreeGc({
      storageRoot,
      apply: true,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: (): Set<string> => {
        throw new Error("spawn lsof ENOENT");
      },
      dirtyWorktreeProbe: (): boolean => false,
      worktreeManager: wm,
    });

    expect(result.n_removed).toBe(0);
    expect(result.skipped).toEqual([
      {
        handoff_id: "h-probe-fail",
        path: "/tmp/test-worktrees/h-probe-fail",
        reason: "live_process_cwd",
      },
    ]);
    expect(teardownCalls).toEqual([]);
  });
});

async function lsofAvailable(): Promise<boolean> {
  try {
    await execFileAsync("lsof", ["-v"]);
    return true;
  } catch (err) {
    // macOS keeps lsof in /usr/sbin, which a restricted PATH may omit.
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? ((err as Error & { code?: string }).code ?? "")
        : "";
    if (code === "ENOENT" && existsSync("/usr/sbin/lsof")) {
      process.env.PATH = `${process.env.PATH ?? ""}:/usr/sbin`;
      try {
        await execFileAsync("lsof", ["-v"]);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

const itWithLsof: typeof test = (await lsofAvailable()) ? test : test.skip;

itWithLsof(
  "integration: a process with its cwd inside a worktree keeps it out of gc and strip",
  async () => {
    const foreignRoot = join(fixtureRoot, "foreign");
    mkdirSync(foreignRoot, { recursive: true });
    const handoffId = "55555555-5555-4555-8555-555555555555";
    const wtPath = join(`${foreignRoot}-worktrees`, handoffId);
    mkdirSync(join(wtPath, "src"), { recursive: true });
    writeFileSync(join(wtPath, ".git"), "gitdir: /nonexistent/modules\n");
    writeFileSync(join(wtPath, "src", "index.ts"), "export const x = 1;\n");
    mkdirSync(join(wtPath, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(wtPath, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
    const registryPath = writeRegistry({ pa: foreignRoot });
    seedHandoff(handoffId, "completed", OLD_RESOLVED);

    const child = spawn("/bin/sleep", ["60"], { cwd: wtPath, stdio: "ignore" });
    try {
      // Poll: lsof must observe the freshly spawned cwd before the assertion.
      let cwds = new Set<string>();
      const resolved = realpathSync(wtPath);
      for (let attempt = 0; attempt < 20; attempt++) {
        cwds = await collectLiveProcessCwds();
        if (cwds.has(resolved)) break;
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 250));
      }
      expect(cwds.has(resolved)).toBe(true);

      const gcResult = await runWorktreeGc({
        storageRoot,
        apply: true,
        gracePeriodMs: GRACE_MS,
        dirtyWorktreeProbe: (): boolean => false,
        projectRegistryPath: registryPath,
        mainRepoDir: join(fixtureRoot, "other"),
        rootDir: join(fixtureRoot, "unused"),
      });
      expect(gcResult.n_removed).toBe(0);
      expect(
        gcResult.skipped.some((s) => s.handoff_id === handoffId && s.reason === "live_process_cwd"),
      ).toBe(true);

      const stripResult = await runWorktreeStripNodeModules({
        apply: true,
        idleDays: 7,
        projectRegistryPath: registryPath,
        storageRoot,
      });
      expect(stripResult.n_stripped).toBe(0);
      expect(existsSync(join(wtPath, "node_modules"))).toBe(true);
      expect(
        stripResult.skipped.some(
          (s) => s.handoff_id === handoffId && s.reason === "live_process_cwd",
        ),
      ).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  },
);

describe("M1: teardown runs against the worktree's own repo and only counts real removals", () => {
  test("reaps a foreign-root tracked worktree via its owning repo", async () => {
    const repoA = join(fixtureRoot, "repoA");
    const otherRepo = join(fixtureRoot, "otherRepo");
    await initGitRepo(repoA);
    await initGitRepo(otherRepo);
    const handoffId = "66666666-6666-4666-8666-666666666666";
    const wtPath = join(`${repoA}-worktrees`, handoffId);
    await execFileAsync("git", [
      "-C",
      repoA,
      "worktree",
      "add",
      wtPath,
      "-b",
      `agent/${handoffId}`,
    ]);
    const registryPath = writeRegistry({ pa: repoA });
    seedHandoff(handoffId, "completed", OLD_RESOLVED);

    const result = await runWorktreeGc({
      storageRoot,
      apply: true,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      projectRegistryPath: registryPath,
      mainRepoDir: otherRepo,
      rootDir: join(fixtureRoot, "unused"),
    });

    expect(result.n_removed).toBe(1);
    expect(result.n_failed).toBe(0);
    expect(existsSync(wtPath)).toBe(false);
    expect(countGcEvents()).toBe(1);
  });

  test("a teardown that reports no-op is neither counted nor recorded", async () => {
    seedHandoff("h-noop", "completed", OLD_RESOLVED);
    const calls: unknown[][] = [];
    const wm = {
      listWorktrees: (): WorktreeHandle[] => [
        {
          handoffId: "h-noop",
          path: "/tmp/test-worktrees/h-noop",
          branchName: "agent/h-noop",
          storageRoot: "/tmp/test-worktrees/h-noop/.test-storage",
          createdAt: OLD_RESOLVED,
          status: "created" as const,
          worktreeMode: "symlink_mirror" as const,
        },
      ],
      teardownWorktree: (...args: unknown[]): Promise<unknown> => {
        calls.push(args);
        return Promise.resolve({ worktreeRemoved: false, branchDeleted: false });
      },
    };

    const result = await runWorktreeGc({
      storageRoot,
      apply: true,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      dirtyWorktreeProbe: (): boolean => false,
      worktreeManager: wm,
    });

    expect(result.n_removed).toBe(0);
    expect(countGcEvents()).toBe(0);
    // M3: GC teardown is non-force, keeps branch deletion, passes the
    // candidate path for orphan hydration, and forbids the --force retry.
    expect(calls).toEqual([
      ["h-noop", false, undefined, true, "/tmp/test-worktrees/h-noop", false],
    ]);
  });
});

describe("M2: gitStatusIsDirty fails closed", () => {
  let repo = "";

  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), "penumbra-gc-dirty-"));
    await initGitRepo(repo);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  test("a clean checkout is not dirty", async () => {
    expect(await gitStatusIsDirty(repo)).toBe(false);
  });

  test("uncommitted modifications are dirty", async () => {
    writeFileSync(join(repo, "README.md"), "# changed\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
  });

  test("untracked files are dirty", async () => {
    writeFileSync(join(repo, "notes.txt"), "wip\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
  });

  test("ignored files outside known build caches are dirty", async () => {
    writeFileSync(join(repo, ".gitignore"), "scratch/\n");
    await execFileAsync("git", ["-C", repo, "add", ".gitignore"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "ignore scratch"]);
    mkdirSync(join(repo, "scratch"));
    writeFileSync(join(repo, "scratch", "notes.txt"), "wip\n");
    expect(await gitStatusIsDirty(repo)).toBe(true);
  });

  test("ignored node_modules does not count as dirty", async () => {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    await execFileAsync("git", ["-C", repo, "add", ".gitignore"]);
    await execFileAsync("git", ["-C", repo, "commit", "-m", "ignore node_modules"]);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
    expect(await gitStatusIsDirty(repo)).toBe(false);
  });

  test("a path that is not a git checkout reports not dirty (no git state to lose)", async () => {
    const plainDir = mkdtempSync(join(tmpdir(), "penumbra-gc-plain-"));
    try {
      writeFileSync(join(plainDir, "loose.txt"), "not a repo\n");
      expect(await gitStatusIsDirty(plainDir)).toBe(false);
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });

  test("a missing path reports not dirty", async () => {
    expect(await gitStatusIsDirty(join(repo, "gone"))).toBe(false);
  });
});

describe("L1/L2: controller-worktree bases and dry-run skip reporting", () => {
  test("discovers worktrees under <root>-controller-worktrees", async () => {
    const rootA = join(fixtureRoot, "projA");
    mkdirSync(rootA, { recursive: true });
    const registryPath = writeRegistry({ pa: rootA });
    const handoffId = "77777777-7777-4777-8777-777777777777";
    const wtPath = join(`${rootA}-controller-worktrees`, handoffId);
    mkdirSync(wtPath, { recursive: true });
    writeFileSync(join(wtPath, ".git"), "gitdir: /nonexistent/modules\n");
    seedHandoff(handoffId, "completed", OLD_RESOLVED);

    const result = await runWorktreeGc({
      storageRoot,
      apply: false,
      gracePeriodMs: GRACE_MS,
      liveCwdProbe: NO_LIVE_CWDS,
      dirtyWorktreeProbe: (): boolean => false,
      // Fake gitfile fixtures carry no readable git state; the discovery
      // assertion here is independent of the git-state probes.
      unlandedWorkProbe: (): Promise<boolean> => Promise.resolve(false),
      removabilityProbe: (): Promise<null> => Promise.resolve(null),
      worktreeManager: createGcWorktreeManager({
        mainRepoDir: join(fixtureRoot, "main"),
        projectRegistryPath: registryPath,
        rootDir: join(fixtureRoot, "unused"),
      }),
    });

    expect(result.candidates.map((c) => c.handoff_id)).toEqual([handoffId]);
  });

  test("dry run keeps skipped candidates out of the candidate list with reasons", async () => {
    const handoffIds = ["h-clean", "h-live", "h-dirty"];
    for (const id of handoffIds) seedHandoff(id, "completed", OLD_RESOLVED);
    const paths = new Map<string, string>(
      handoffIds.map((id) => [id, `/tmp/test-worktrees/${id}`]),
    );
    const livePath = paths.get("h-live") ?? "";
    const dirtyPath = paths.get("h-dirty") ?? "";
    const wm = {
      listWorktrees: (): WorktreeHandle[] =>
        handoffIds.map((id) => ({
          handoffId: id,
          path: paths.get(id) ?? "",
          branchName: `agent/${id}`,
          storageRoot: `${paths.get(id) ?? ""}/.test-storage`,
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
      liveCwdProbe: (): Set<string> => new Set([livePath]),
      dirtyWorktreeProbe: (worktreePath: string): boolean => worktreePath === dirtyPath,
      worktreeManager: wm,
    });

    expect(result.candidates.map((c) => c.handoff_id)).toEqual(["h-clean"]);
    expect(result.skipped).toEqual([
      { handoff_id: "h-live", path: livePath, reason: "live_process_cwd" },
      { handoff_id: "h-dirty", path: dirtyPath, reason: "dirty_worktree" },
    ]);
  });
});

describe("L3: gc db failures surface", () => {
  // Explicit timeout: under a full-suite run this test can queue behind slow
  // siblings and must not be killed by the default 5s per-test timeout.
  test("a storage root without a database rejects instead of silently proceeding", async () => {
    const brokenRoot = mkdtempSync(join(tmpdir(), "penumbra-gc-broken-"));
    try {
      await expectAsyncThrow(
        runWorktreeGc({
          storageRoot: brokenRoot,
          apply: false,
          liveCwdProbe: NO_LIVE_CWDS,
        }),
        /database/i,
      );
    } finally {
      rmSync(brokenRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
