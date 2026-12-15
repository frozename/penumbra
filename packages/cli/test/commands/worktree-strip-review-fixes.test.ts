import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LiveCwdProbe } from "@src/commands/worktree-gc.js";
import { runWorktreeStripNodeModules } from "@src/commands/worktree-strip-node-modules.js";

import { expectAsyncThrow } from "./_helpers.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* sqlite already loaded */
}

const DAY_MS = 24 * 60 * 60_000;
const NO_LIVE_CWDS: LiveCwdProbe = (): Set<string> => new Set();

let storageRoot = "";
let fixtureRoot = "";
let stubRepo = "";

beforeEach(() => {
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-review-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-review-fx-"));
  stubRepo = join(fixtureRoot, "stub-repo");
  mkdirSync(join(stubRepo, ".git"), { recursive: true });
});

afterEach(() => {
  if (storageRoot) rmSync(storageRoot, { recursive: true, force: true });
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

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

interface FixtureWorktree {
  handoffId: string;
  path: string;
  nodeModules: string;
}

// Strip verifies that the .git gitfile resolves to an existing
// <repo>/.git/worktrees/<name> gitdir; fixtures stub that layout (strip
// never runs git).
function writeGitfile(wtPath: string): void {
  const name = wtPath.slice(wtPath.lastIndexOf("/") + 1);
  const gitdir = join(stubRepo, ".git", "worktrees", name);
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(wtPath, ".git"), `gitdir: ${gitdir}\n`);
}

function makeWorktree(
  baseRoot: string,
  opts: { withSources?: boolean; idleDays?: number } = {},
): FixtureWorktree {
  const handoffId = randomUUID();
  const wtPath = join(baseRoot, handoffId);
  mkdirSync(wtPath, { recursive: true });
  writeGitfile(wtPath);
  if (opts.withSources !== false) {
    mkdirSync(join(wtPath, "src"), { recursive: true });
    writeFileSync(join(wtPath, "src", "index.ts"), "export const x = 1;\n");
    const oldTime = new Date(Date.now() - (opts.idleDays ?? 10) * DAY_MS);
    utimesSync(join(wtPath, "src"), oldTime, oldTime);
    utimesSync(join(wtPath, "src", "index.ts"), oldTime, oldTime);
  }
  utimesSync(join(wtPath, ".git"), new Date(), new Date());
  const nodeModules = join(wtPath, "node_modules");
  mkdirSync(join(nodeModules, "pkg"), { recursive: true });
  writeFileSync(join(nodeModules, "pkg", "index.js"), "module.exports = {};\n");
  return { handoffId, path: wtPath, nodeModules };
}

describe("strip review fixes", () => {
  test("L1: scans <root>-controller-worktrees bases", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const wt = makeWorktree(join(`${rootA}-controller-worktrees`));

    const result = await runWorktreeStripNodeModules({
      apply: false,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.targets.map((t) => t.handoff_id)).toEqual([wt.handoffId]);
  });

  test("L3: fails closed when the handoff database cannot be opened", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    makeWorktree(join(`${rootA}-worktrees`));
    const brokenStorageRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-broken-"));
    try {
      await expectAsyncThrow(
        runWorktreeStripNodeModules({
          apply: false,
          idleDays: 7,
          projectRegistryPath: registryPath,
          storageRoot: brokenStorageRoot,
          liveCwdProbe: NO_LIVE_CWDS,
        }),
        /database/i,
      );
    } finally {
      rmSync(brokenStorageRoot, { recursive: true, force: true });
    }
  });

  test("L3: a worktree with no activity evidence is treated as NOT idle", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    // Only .git and node_modules: no source file carries an mtime, so the
    // idle scan finds zero evidence either way and must not strip.
    const wt = makeWorktree(join(`${rootA}-worktrees`), { withSources: false });

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(0);
    expect(result.targets).toEqual([]);
    const skip = result.skipped.find((s) => s.handoff_id === wt.handoffId);
    expect(skip?.reason).toBe("unverifiable_activity");
    expect(existsSync(wt.nodeModules)).toBe(true);
  });

  test("L3: a full clone (.git directory) is not treated as a worktree", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const clonePath = join(`${rootA}-worktrees`, randomUUID());
    mkdirSync(join(clonePath, ".git"), { recursive: true });
    mkdirSync(join(clonePath, "node_modules"), { recursive: true });
    writeFileSync(join(clonePath, "node_modules", "index.js"), "module.exports = {};\n");

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.targets).toEqual([]);
    expect(result.skipped.some((s) => s.path === clonePath)).toBe(false);
    expect(existsSync(join(clonePath, "node_modules"))).toBe(true);
  });

  test("re-checks the live cwd immediately before each deletion", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const wt = makeWorktree(join(`${rootA}-worktrees`));

    let probeCalls = 0;
    const liveCwdProbe: LiveCwdProbe = (): Set<string> => {
      probeCalls++;
      // Classification saw nothing live; by deletion time a process moved in.
      return probeCalls === 1 ? new Set() : new Set([wt.path]);
    };

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe,
    });

    expect(result.n_stripped).toBe(0);
    expect(existsSync(wt.nodeModules)).toBe(true);
  });

  test("a live-cwd probe error during apply skips the deletion (fail closed)", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const wt = makeWorktree(join(`${rootA}-worktrees`));

    let probeCalls = 0;
    const liveCwdProbe: LiveCwdProbe = (): Set<string> => {
      probeCalls++;
      if (probeCalls === 1) return new Set();
      throw new Error("spawn lsof ENOENT");
    };

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe,
    });

    expect(result.n_stripped).toBe(0);
    expect(existsSync(wt.nodeModules)).toBe(true);
  });

  test("an initial live-cwd probe failure skips every candidate (fail closed)", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const wt = makeWorktree(join(`${rootA}-worktrees`));

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: (): Set<string> => {
        throw new Error("spawn lsof ENOENT");
      },
    });

    expect(result.n_stripped).toBe(0);
    expect(result.targets).toEqual([]);
    const skip = result.skipped.find((s) => s.handoff_id === wt.handoffId);
    expect(skip?.reason).toBe("live_process_cwd");
    expect(existsSync(wt.nodeModules)).toBe(true);
  });

  test("symlinked node_modules still fail the lstat guard (regression)", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const wt = makeWorktree(join(`${rootA}-worktrees`));
    rmSync(wt.nodeModules, { recursive: true, force: true });
    symlinkSync(join(fixtureRoot, "elsewhere"), wt.nodeModules, "dir");

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(0);
    expect(lstatSync(wt.nodeModules).isSymbolicLink()).toBe(true);
  });
});
