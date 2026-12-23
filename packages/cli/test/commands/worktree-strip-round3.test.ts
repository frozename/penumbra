import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LiveCwdProbe } from "@src/commands/worktree-gc.js";
import { runWorktreeStripNodeModules } from "@src/commands/worktree-strip-node-modules.js";

const DAY_MS = 24 * 60 * 60_000;
const NO_LIVE_CWDS: LiveCwdProbe = (): Set<string> => new Set();

let storageRoot = "";
let fixtureRoot = "";
let stubRepo = "";

beforeEach(() => {
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-r3-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-r3-fx-"));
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

// An idle strippable worktree: real node_modules, old mtimes, and a `.git`
// gitfile whose gitdir points wherever the test wants (valid layout by
// default; strip never runs git).
function makeWorktree(
  wtPath: string,
  opts: { gitdir?: string } = {},
): { handoffId: string; nodeModules: string } {
  const handoffId = wtPath.slice(wtPath.lastIndexOf("/") + 1);
  mkdirSync(wtPath, { recursive: true });
  const gitdir = opts.gitdir ?? join(stubRepo, ".git", "worktrees", handoffId);
  if (opts.gitdir === undefined) mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(wtPath, ".git"), `gitdir: ${gitdir}\n`);
  mkdirSync(join(wtPath, "src"), { recursive: true });
  writeFileSync(join(wtPath, "src", "index.ts"), "export const x = 1;\n");
  mkdirSync(join(wtPath, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(wtPath, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
  const oldTime = new Date(Date.now() - 10 * DAY_MS);
  utimesSync(join(wtPath, "src"), oldTime, oldTime);
  utimesSync(join(wtPath, "src", "index.ts"), oldTime, oldTime);
  return { handoffId, nodeModules: join(wtPath, "node_modules") };
}

describe("D5: strip scan bases come only from the registry and PENUMBRA_WORKTREE_ROOT", () => {
  test("a cwd-derived <cwd>-worktrees base is never scanned", async () => {
    const cwdDir = mkdtempSync(join(tmpdir(), "penumbra-strip-r3-cwd-"));
    const otherRoot = join(fixtureRoot, "other-proj");
    const registryPath = writeRegistry({ op: otherRoot });
    try {
      const handoffId = randomUUID();
      const wtPath = join(`${cwdDir}-worktrees`, handoffId);
      const ctrlPath = join(`${cwdDir}-controller-worktrees`, "ctrl-job");
      makeWorktree(wtPath);
      makeWorktree(ctrlPath);

      const originalCwd = process.cwd();
      try {
        process.chdir(cwdDir);
        const result = await runWorktreeStripNodeModules({
          apply: true,
          idleDays: 7,
          projectRegistryPath: registryPath,
          storageRoot,
          liveCwdProbe: NO_LIVE_CWDS,
        });
        expect(result.targets).toHaveLength(0);
        expect(result.n_stripped).toBe(0);
      } finally {
        process.chdir(originalCwd);
      }
      expect(existsSync(join(wtPath, "node_modules", "pkg", "index.js"))).toBe(true);
      expect(existsSync(join(ctrlPath, "node_modules", "pkg", "index.js"))).toBe(true);
    } finally {
      rmSync(cwdDir, { recursive: true, force: true });
    }
  });
});

describe("D5: strip verifies the gitfile resolves to <repo>/.git/worktrees/<name>", () => {
  test("a genuine registered-worktree layout is stripped", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = `${rootA}-worktrees`;
    const handoffId = randomUUID();
    const { nodeModules } = makeWorktree(join(base, handoffId));

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(1);
    expect(result.targets.map((t) => t.handoff_id)).toEqual([handoffId]);
    expect(existsSync(nodeModules)).toBe(false);
  });

  test("a gitfile whose gitdir is missing is skipped as unverifiable_worktree", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = `${rootA}-worktrees`;
    const handoffId = randomUUID();
    const wtPath = join(base, handoffId);
    const { nodeModules } = makeWorktree(wtPath, {
      gitdir: "/nonexistent/moved/repo/.git/worktrees/x",
    });

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(0);
    expect(result.targets).toHaveLength(0);
    expect(
      result.skipped.some(
        (s) => s.handoff_id === handoffId && s.reason === "unverifiable_worktree",
      ),
    ).toBe(true);
    expect(existsSync(nodeModules)).toBe(true);
  });

  test("a gitfile pointing at a foreign gitdir is skipped", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = `${rootA}-worktrees`;
    const otherRepo = join(fixtureRoot, "other");
    mkdirSync(join(otherRepo, ".git"), { recursive: true });
    const handoffId = randomUUID();
    const wtPath = join(base, handoffId);
    const { nodeModules } = makeWorktree(wtPath, { gitdir: join(otherRepo, ".git") });

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(0);
    expect(
      result.skipped.some(
        (s) => s.handoff_id === handoffId && s.reason === "unverifiable_worktree",
      ),
    ).toBe(true);
    expect(existsSync(nodeModules)).toBe(true);
  });

  test("a gitdir whose worktree name does not match the directory is skipped", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = `${rootA}-worktrees`;
    const handoffId = randomUUID();
    const wtPath = join(base, handoffId);
    const foreignGitdir = join(stubRepo, ".git", "worktrees", "some-other-name");
    mkdirSync(foreignGitdir, { recursive: true });
    const { nodeModules } = makeWorktree(wtPath, { gitdir: foreignGitdir });

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(0);
    expect(
      result.skipped.some(
        (s) => s.handoff_id === handoffId && s.reason === "unverifiable_worktree",
      ),
    ).toBe(true);
    expect(existsSync(nodeModules)).toBe(true);
  });
});
