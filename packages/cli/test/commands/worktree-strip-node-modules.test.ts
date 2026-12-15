import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LiveCwdProbe } from "@src/commands/worktree-gc.js";
import { runWorktreeStripNodeModules } from "@src/commands/worktree-strip-node-modules.js";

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
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-gc-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-fixture-"));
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
  opts: { realNodeModules?: boolean; symlinkTarget?: string; idleDays?: number } = {},
): FixtureWorktree {
  const handoffId = randomUUID();
  const wtPath = join(baseRoot, handoffId);
  mkdirSync(join(wtPath, "src"), { recursive: true });
  writeGitfile(wtPath);
  writeFileSync(join(wtPath, "src", "index.ts"), "export const x = 1;\n");
  const nodeModules = join(wtPath, "node_modules");
  if (opts.symlinkTarget !== undefined) {
    symlinkSync(opts.symlinkTarget, nodeModules, "dir");
  } else if (opts.realNodeModules !== false) {
    mkdirSync(join(nodeModules, "pkg"), { recursive: true });
    writeFileSync(join(nodeModules, "pkg", "index.js"), "module.exports = {};\n");
  }
  const idleDays = opts.idleDays ?? 10;
  const oldTime = new Date(Date.now() - idleDays * DAY_MS);
  utimesSync(join(wtPath, "src"), oldTime, oldTime);
  utimesSync(join(wtPath, "src", "index.ts"), oldTime, oldTime);
  utimesSync(join(wtPath, ".git"), oldTime, oldTime);
  return { handoffId, path: wtPath, nodeModules };
}

describe("runWorktreeStripNodeModules", () => {
  test("dry run lists idle worktrees from every project root without removing anything", async () => {
    const rootA = join(fixtureRoot, "projA");
    const rootB = join(fixtureRoot, "projB");
    const registryPath = writeRegistry({ pa: rootA, pb: rootB });
    const wtA = makeWorktree(join(`${rootA}-worktrees`));
    const wtB = makeWorktree(join(`${rootB}-worktrees`));

    const result = await runWorktreeStripNodeModules({
      apply: false,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.dry_run).toBe(true);
    expect(result.targets.map((t) => t.handoff_id).sort()).toEqual(
      [wtA.handoffId, wtB.handoffId].sort(),
    );
    expect(result.n_stripped).toBe(0);
    expect(existsSync(wtA.nodeModules)).toBe(true);
    expect(existsSync(wtB.nodeModules)).toBe(true);
  });

  test("--apply removes only the real top-level node_modules dir", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const wt = makeWorktree(join(`${rootA}-worktrees`));

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.dry_run).toBe(false);
    expect(result.n_stripped).toBe(1);
    expect(result.targets.map((t) => t.handoff_id)).toEqual([wt.handoffId]);
    // node_modules gone; worktree, branch material and source files untouched
    expect(existsSync(wt.nodeModules)).toBe(false);
    expect(existsSync(wt.path)).toBe(true);
    expect(readFileSync(join(wt.path, "src", "index.ts"), "utf8")).toContain("export const x");
    expect(existsSync(join(wt.path, ".git"))).toBe(true);
  });

  test("never strips a symlinked node_modules or the symlink target of another worktree", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = join(`${rootA}-worktrees`);
    const target = makeWorktree(base);
    const mirror = makeWorktree(base, { realNodeModules: false });
    symlinkSync(target.nodeModules, mirror.nodeModules, "dir");

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(0);
    const reasons = new Map(result.skipped.map((s) => [s.handoff_id, s.reason]));
    expect(reasons.get(target.handoffId)).toBe("symlink_target_of_other_worktree");
    expect(reasons.get(mirror.handoffId)).toBe("node_modules_is_symlink");
    expect(existsSync(target.nodeModules)).toBe(true);
    expect(lstatSync(mirror.nodeModules).isSymbolicLink()).toBe(true);
  });

  test("skips worktrees with files modified outside node_modules within idleDays", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = join(`${rootA}-worktrees`);
    const idle = makeWorktree(base, { idleDays: 10 });
    const busy = makeWorktree(base, { idleDays: 10 });
    const recentTime = new Date(Date.now() - 1 * DAY_MS);
    writeFileSync(join(busy.path, "src", "fresh.ts"), "export const fresh = true;\n");
    utimesSync(join(busy.path, "src", "fresh.ts"), recentTime, recentTime);

    const result = await runWorktreeStripNodeModules({
      apply: false,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.targets.map((t) => t.handoff_id)).toEqual([idle.handoffId]);
    const busySkip = result.skipped.find((s) => s.handoff_id === busy.handoffId);
    expect(busySkip?.reason).toBe("recent_activity");
  });

  test("idle-days threshold controls eligibility", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    makeWorktree(join(`${rootA}-worktrees`), { idleDays: 10 });

    const lenient = await runWorktreeStripNodeModules({
      apply: false,
      idleDays: 30,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });
    expect(lenient.targets).toEqual([]);

    const strict = await runWorktreeStripNodeModules({
      apply: false,
      idleDays: 5,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });
    expect(strict.targets).toHaveLength(1);
  });

  test("skips the main repo checkout and worktrees with an active handoff or live cwd", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    mkdirSync(join(rootA, "node_modules"), { recursive: true });
    const base = join(`${rootA}-worktrees`);
    const active = makeWorktree(base);
    seedHandoff(active.handoffId, "dispatched", null);
    const live = makeWorktree(base);

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: (): Set<string> => new Set([live.path]),
    });

    expect(result.n_stripped).toBe(0);
    const reasons = new Map(result.skipped.map((s) => [s.handoff_id, s.reason]));
    expect(reasons.get(active.handoffId)).toBe("active_handoff");
    expect(reasons.get(live.handoffId)).toBe("live_process_cwd");
    expect(result.targets.some((t) => t.path === rootA)).toBe(false);
    expect(existsSync(join(rootA, "node_modules"))).toBe(true);
    expect(existsSync(active.nodeModules)).toBe(true);
    expect(existsSync(live.nodeModules)).toBe(true);
  });

  test("worktrees without node_modules are reported and left alone", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const wt = makeWorktree(join(`${rootA}-worktrees`), { realNodeModules: false });

    const result = await runWorktreeStripNodeModules({
      apply: true,
      idleDays: 7,
      projectRegistryPath: registryPath,
      storageRoot,
      liveCwdProbe: NO_LIVE_CWDS,
    });

    expect(result.n_stripped).toBe(0);
    const wtSkip = result.skipped.find((s) => s.handoff_id === wt.handoffId);
    expect(wtSkip?.reason).toBe("no_node_modules");
    expect(existsSync(wt.path)).toBe(true);
  });
});
