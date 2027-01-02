import {
  DispatchEventLog,
  HandoffReader,
  loadSqliteVec,
  migrate,
  type ProjectEntry,
  ProjectRegistry,
  type Services,
  type WorktreeHandle,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type BranchLandStatus, runWorktreeGcTick } from "@src/sweepers/worktree-gc.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded in this process
}

const NOW = new Date("2026-05-19T10:00:00.000Z");
const RESOLVED_AT = new Date(NOW.getTime() - 3 * 60 * 60_000).toISOString();

// In memory; registry-kind.test.ts covers the same kinds loaded from YAML.
function mixedRegistry(): ProjectRegistry {
  const entries: ProjectEntry[] = [
    { project_id: "app", root_path: "/srv/app-not-real" },
    { project_id: "docs", kind: "directory", root_path: "/srv/docs-not-real" },
    { project_id: "notes", kind: "scratch" } as unknown as ProjectEntry,
  ];
  return new ProjectRegistry(new Map(entries.map((e) => [e.project_id, e])));
}

function setupDb(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  for (const projectId of ["app", "docs", "notes"]) {
    db.run(
      `INSERT INTO handoffs (
         handoff_id, ts, project_id, conversation_id, from_agent, to_agent,
         message, status, resolved_at, use_worktree, chain_task_type
       ) VALUES (?, '2026-05-01T00:00:00.000Z', ?, ?, 'maestro', 'worker',
                 'do work', 'completed', ?, 1, 'implement_small')`,
      [`h-${projectId}`, projectId, `c-${projectId}`, RESOLVED_AT],
    );
  }
  return db;
}

function handle(handoffId: string, projectId: string): WorktreeHandle {
  return {
    handoffId,
    path: `/srv/worktrees/${handoffId}`,
    branchName: `agent/${handoffId}`,
    storageRoot: `/srv/worktrees/${handoffId}/.test-storage`,
    createdAt: "2026-05-01T00:00:00.000Z",
    status: "created",
    worktreeMode: "symlink_mirror",
    projectId,
  };
}

test("worktree GC skips non-git handoffs without probing git or tearing down", async () => {
  const db = setupDb();
  const teardowns: string[] = [];
  const probes: string[] = [];
  const services = {
    db,
    dispatchEventLog: new DispatchEventLog(db),
    handoffReader: new HandoffReader({ db }),
    projectRegistry: mixedRegistry(),
    worktreeManager: {
      listWorktrees: () => [handle("h-app", "app"), handle("h-docs", "docs")],
      discoverOrphanWorktrees: () =>
        Promise.resolve([{ handoffId: "h-notes", path: "/srv/worktrees/h-notes" }]),
      teardownWorktree: (id: string) => {
        teardowns.push(id);
        return Promise.resolve({ worktreeRemoved: true, branchDeleted: true });
      },
      mainRepoDir: "/srv/main-repo-not-real",
    },
    scratchWorktrees: {
      sweepOrphans: () => Promise.resolve({ reaped: [], kept: [], deferred: [] }),
    },
  } as unknown as Services;

  const result = await runWorktreeGcTick(
    {
      services,
      gracePeriodMs: 2 * 60 * 60_000,
      branchLandedCheck: (branch): Promise<BranchLandStatus> => {
        probes.push(branch);
        return Promise.resolve("landed");
      },
    },
    () => NOW,
  );

  expect(result.non_git_skipped.slice().sort()).toEqual(["h-docs", "h-notes"]);
  expect(result.removed).toEqual(["h-app"]);
  expect(probes).toEqual(["agent/h-app"]);
  expect(teardowns).toEqual(["h-app"]);
});
