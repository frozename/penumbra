import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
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
  storageRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-r2-"));
  const db = new Database(join(storageRoot, "db.sqlite"));
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.close();
  fixtureRoot = mkdtempSync(join(tmpdir(), "penumbra-strip-r2-fx-"));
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

// Strip verifies that the .git gitfile resolves to an existing
// <repo>/.git/worktrees/<name> gitdir; fixtures stub that layout (strip
// never runs git).
function writeGitfile(wtPath: string): void {
  const name = wtPath.slice(wtPath.lastIndexOf("/") + 1);
  const gitdir = join(stubRepo, ".git", "worktrees", name);
  mkdirSync(gitdir, { recursive: true });
  writeFileSync(join(wtPath, ".git"), `gitdir: ${gitdir}\n`);
}

// An idle UUID worktree with a real node_modules directory: the default
// strip target in these fixtures.
function makeIdleWorktree(base: string, handoffId = randomUUID()): string {
  const wtPath = join(base, handoffId);
  mkdirSync(wtPath, { recursive: true });
  writeGitfile(wtPath);
  mkdirSync(join(wtPath, "src"), { recursive: true });
  writeFileSync(join(wtPath, "src", "index.ts"), "export const x = 1;\n");
  const oldTime = new Date(Date.now() - 10 * DAY_MS);
  utimesSync(join(wtPath, "src"), oldTime, oldTime);
  utimesSync(join(wtPath, "src", "index.ts"), oldTime, oldTime);
  mkdirSync(join(wtPath, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(wtPath, "node_modules", "pkg", "index.js"), "module.exports = {};\n");
  return wtPath;
}

describe("D8: symlink-target protection covers controller worktrees and nested workspaces", () => {
  test("a nested workspace node_modules symlink in another worktree protects the target", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = `${rootA}-worktrees`;
    const targetWt = makeIdleWorktree(base);
    const targetReal = realpathSync(join(targetWt, "node_modules"));

    // A sibling worktree whose workspace node_modules symlinks at the target.
    const siblingId = randomUUID();
    const siblingWt = join(base, siblingId);
    mkdirSync(siblingWt, { recursive: true });
    writeGitfile(siblingWt);
    writeFileSync(
      join(siblingWt, "package.json"),
      JSON.stringify({ name: "sibling", workspaces: ["packages/*"] }),
    );
    mkdirSync(join(siblingWt, "packages", "x"), { recursive: true });
    symlinkSync(targetReal, join(siblingWt, "packages", "x", "node_modules"), "dir");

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
        (s) =>
          s.handoff_id === targetWt.slice(targetWt.lastIndexOf("/") + 1) &&
          s.reason === "symlink_target_of_other_worktree",
      ),
    ).toBe(true);
    expect(existsSync(join(targetWt, "node_modules", "pkg", "index.js"))).toBe(true);
  });

  test("a controller worktree (non-UUID name) symlink protects the target", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = `${rootA}-worktrees`;
    const targetWt = makeIdleWorktree(base);
    const targetReal = realpathSync(join(targetWt, "node_modules"));

    // Controller worktrees carry non-UUID names in the real tree; their
    // node_modules symlinks must still protect any target they point at.
    const ctrlDir = join(`${rootA}-controller-worktrees`, "ctrl-job");
    mkdirSync(ctrlDir, { recursive: true });
    writeGitfile(ctrlDir);
    symlinkSync(targetReal, join(ctrlDir, "node_modules"), "dir");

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
        (s) => s.reason === "symlink_target_of_other_worktree" && s.path === targetWt,
      ),
    ).toBe(true);
    expect(existsSync(join(targetWt, "node_modules", "pkg", "index.js"))).toBe(true);
  });

  test("an unreadable subdirectory makes a worktree not idle", async () => {
    const rootA = join(fixtureRoot, "projA");
    const registryPath = writeRegistry({ pa: rootA });
    const base = `${rootA}-worktrees`;
    const wtPath = makeIdleWorktree(base);
    const vault = join(wtPath, "vault");
    mkdirSync(vault, { recursive: true });
    writeFileSync(join(vault, "secret.txt"), "hidden\n");
    chmodSync(vault, 0o000);

    try {
      const result = await runWorktreeStripNodeModules({
        apply: true,
        idleDays: 7,
        projectRegistryPath: registryPath,
        storageRoot,
        liveCwdProbe: NO_LIVE_CWDS,
      });

      expect(result.n_stripped).toBe(0);
      expect(
        result.skipped.some((s) => s.path === wtPath && s.reason === "unverifiable_activity"),
      ).toBe(true);
      expect(existsSync(join(wtPath, "node_modules", "pkg", "index.js"))).toBe(true);
    } finally {
      chmodSync(vault, 0o700);
    }
  });
});
