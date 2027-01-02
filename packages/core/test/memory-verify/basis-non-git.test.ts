import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildServices, loadSqliteVec, migrate } from "@src/index.js";
import { validateBasis } from "@src/memory-verify/basis.js";
import { ProjectRegistry } from "@src/projects/registry.js";
import type { ResolvedProjectEntry } from "@src/projects/schema.js";
import { TestEmbedder } from "@src/testing/index.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// In memory; registry-kind.test.ts covers the same kinds loaded from YAML.
function mixedRegistry(): ProjectRegistry {
  const entries: ResolvedProjectEntry[] = [
    { project_id: "app", root_path: "/srv/app-not-real" },
    { project_id: "docs", kind: "directory", root_path: "/srv/docs-not-real" },
    { project_id: "notes", kind: "scratch" } as unknown as ResolvedProjectEntry,
  ];
  return new ProjectRegistry(new Map(entries.map((e) => [e.project_id, e])));
}

function servicesWith(db: Database): ReturnType<typeof buildServices> {
  const root = mkdtempSync(join(tmpdir(), "memory-basis-nongit-"));
  dirs.push(root);
  return buildServices({
    env: {},
    input: {},
    storageRoot: join(root, "storage"),
    reviewsDir: join(root, "reviews"),
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    mainRepoDir: root,
    worktreeRootDir: join(root, "worktrees"),
    projectRegistry: mixedRegistry(),
  });
}

function seedReviewer(db: Database, handoffId: string, projectId: string): void {
  db.run(
    `INSERT INTO handoffs(handoff_id, ts, conversation_id, project_id, from_agent, to_agent, message, status, chain_task_type)
     VALUES (?, '2026-05-17T12:00:00.000Z', ?, ?, 'impl', 'reviewer', 'prompt', 'dispatched', 'review_adversarial')`,
    [handoffId, `c-${handoffId}`, projectId],
  );
}

function freshDb(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return db;
}

test("a dispatch_land basis for a non-git project is refused with zero git calls", async () => {
  const db = freshDb();
  const services = servicesWith(db);
  const calls: string[] = [];
  const gitCatFile = (repoDir: string, commit: string): boolean => {
    calls.push(`${repoDir}:${commit}`);
    return true;
  };
  for (const projectId of ["docs", "notes"]) {
    seedReviewer(db, `h-${projectId}`, projectId);
    const result = await validateBasis(
      services,
      { kind: "dispatch_land", merge_commit: "abcdef0", reviewer_handoff: `h-${projectId}` },
      { gitCatFile },
    );
    expect(result).toEqual({
      ok: false,
      status: 400,
      reason: "dispatch_land basis is not available for a non-git project",
    });
  }
  expect(calls).toEqual([]);
});

test("a dispatch_land basis for a git project still checks the commit", async () => {
  const db = freshDb();
  const services = servicesWith(db);
  const calls: string[] = [];
  seedReviewer(db, "h-app", "app");
  const result = await validateBasis(
    services,
    { kind: "dispatch_land", merge_commit: "abcdef0", reviewer_handoff: "h-app" },
    {
      gitCatFile: (repoDir, commit) => {
        calls.push(`${repoDir}:${commit}`);
        return true;
      },
    },
  );
  expect(result).toEqual({ ok: true });
  expect(calls).toEqual([`${services.worktreeManager.mainRepoDir}:abcdef0`]);
});
