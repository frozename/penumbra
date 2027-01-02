import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { migrate } from "@src/db/migrations.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { TestEmbedder } from "@src/embedder/test-embedder.js";
import { ProjectRegistry } from "@src/projects/registry.js";
import type { ResolvedProjectEntry } from "@src/projects/schema.js";
import { buildServices } from "@src/services.js";
import { type WorktreeCommandRunner, WorktreeManager } from "@src/worktree/manager.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded in this process
}

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

// In memory; registry-kind.test.ts covers the same kinds loaded from YAML.
function mixedRegistry(): ProjectRegistry {
  const entries: ResolvedProjectEntry[] = [
    { project_id: "app", root_path: "/srv/app-not-real" },
    { project_id: "docs", kind: "directory", root_path: "/srv/docs-not-real" },
    { project_id: "notes", kind: "scratch" } as unknown as ResolvedProjectEntry,
  ];
  return new ProjectRegistry(new Map(entries.map((e) => [e.project_id, e])));
}

type RootProbe = {
  repoRootFor(project_id?: string): string;
};

function servicesManager(mainRepoDir: string, rootDir: string): WorktreeManager {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return buildServices({
    env: {},
    input: {},
    storageRoot: path.join(rootDir, "storage"),
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    mainRepoDir,
    worktreeRootDir: rootDir,
    projectRegistry: mixedRegistry(),
  }).worktreeManager;
}

describe("WorktreeManager root resolution for non-git projects (services wiring)", () => {
  test("repoRootFor refuses a non-git id and never answers the main repo or cwd", () => {
    const mainRepoDir = tempDir("penumbra-nongit-main-");
    const manager = servicesManager(mainRepoDir, tempDir("penumbra-nongit-root-"));
    const probe = manager as unknown as RootProbe;
    for (const id of ["docs", "notes"]) {
      expect(() => probe.repoRootFor(id)).toThrow(/project_kind_unsupported/);
      expect(manager.projectRootFor(id)).toBeUndefined();
    }
    expect(probe.repoRootFor("app")).toBe("/srv/app-not-real");
    expect(probe.repoRootFor(undefined)).toBe(mainRepoDir);
  });

  test("repoRootForProject refuses a non-git id instead of falling back", () => {
    const manager = servicesManager(
      tempDir("penumbra-nongit-main-"),
      tempDir("penumbra-nongit-root-"),
    );
    expect(() => manager.repoRootForProject("docs")).toThrow(/project_kind_unsupported/);
    expect(manager.repoRootForProject("app")).toBe("/srv/app-not-real");
  });

  test("getWorktree answers null for a non-git id even when the default base holds that handoff", () => {
    const rootDir = tempDir("penumbra-nongit-root-");
    const manager = servicesManager(tempDir("penumbra-nongit-main-"), rootDir);
    fs.mkdirSync(path.join(rootDir, "h-nongit", ".git"), { recursive: true });
    expect(manager.getWorktree("h-nongit", "docs")).toBeNull();
    expect(manager.getWorktree("h-nongit", "notes")).toBeNull();
  });
});

describe("WorktreeManager git calls for non-git projects", () => {
  function spyManager(): { manager: WorktreeManager; calls: string[][]; rootDir: string } {
    const calls: string[][] = [];
    const runner: WorktreeCommandRunner = (
      _cmd,
      args,
    ): Promise<{ stdout: string; stderr: string }> => {
      calls.push(args);
      return Promise.resolve({ stdout: "", stderr: "" });
    };
    const registry = mixedRegistry();
    const rootDir = tempDir("penumbra-nongit-root-");
    const manager = new WorktreeManager({
      rootDir,
      mainRepoDir: tempDir("penumbra-nongit-main-"),
      resolveProjectRoot: (id): string | undefined => {
        const entry = registry.get(id);
        return entry?.kind === undefined ? entry?.root_path : undefined;
      },
      isNonGitProject: (id): boolean => registry.get(id)?.kind !== undefined,
      requireKnownProjectId: (): boolean => true,
      runner,
    });
    return { manager, calls, rootDir };
  }

  test("createWorktree refuses a non-git id with zero git calls", async () => {
    const { manager, calls } = spyManager();
    for (const id of ["docs", "notes"]) {
      let message = "";
      try {
        await manager.createWorktree(`h-${id}`, { project_id: id });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("project_kind_unsupported");
    }
    expect(calls).toEqual([]);
  });

  test("stageMergedBase refuses a non-git id with zero git calls", async () => {
    const { manager, calls } = spyManager();
    let message = "";
    try {
      await manager.stageMergedBase("h-docs", ["a", "b"], { project_id: "docs" });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("project_kind_unsupported");
    expect(calls).toEqual([]);
  });

  test("teardownWorktree refuses a non-git handle with zero git calls", async () => {
    const { manager, calls, rootDir } = spyManager();
    const wtPath = path.join(rootDir, "h-docs");
    fs.mkdirSync(wtPath, { recursive: true });
    const attempts: (() => Promise<unknown>)[] = [
      (): Promise<unknown> => manager.teardownWorktree("h-docs", false, "docs"),
      (): Promise<unknown> => manager.teardownWorktree("h-docs", true, "docs", true, wtPath, false),
    ];
    for (const attempt of attempts) {
      let message = "";
      try {
        await attempt();
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("project_kind_unsupported");
    }
    expect(calls).toEqual([]);
    expect(fs.existsSync(wtPath)).toBe(true);
  });
});
