import type { ArtifactManifestV1 } from "@penumbra/api-contract";

import {
  DispatchEventLog,
  HandoffReader,
  HandoffWriter,
  loadSqliteVec,
  migrate,
  type Services,
  type WorktreeHandle,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  artifactManifestGcHooks,
  pruneStoredManifests,
  readStoredManifest,
  writeStoredManifest,
} from "@src/services/artifact-manifest/store.js";
import { runWorktreeGcTick } from "@src/sweepers/worktree-gc.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

const NOW = new Date("2026-05-19T10:00:00.000Z");
const HOUR = 60 * 60_000;
const HANDOFF = "h-manifest";

let dir: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "worktree-gc-manifest-"));
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.run(
    `INSERT INTO handoffs (handoff_id, ts, project_id, conversation_id, from_agent, to_agent,
       to_role, message, status, resolved_at, use_worktree, chain_task_type)
     VALUES (?, '2026-05-01T00:00:00.000Z', NULL, 'c-1', 'maestro', 'worker', NULL, 'work',
       'completed', ?, 1, 'implement_small')`,
    [HANDOFF, new Date(NOW.getTime() - 3 * HOUR).toISOString()],
  );
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function manifest(handoffId: string, emittedAt: Date): ArtifactManifestV1 {
  return {
    schema: "penumbra.artifact-manifest/v1",
    handoff_id: handoffId,
    attribution: null,
    workspace_ref: { kind: "git", id: `agent/${handoffId}`, head_rev: null },
    attempt_outcome: "completed",
    emitted_at: emittedAt.toISOString(),
    manifest_digest: `sha256:${"0".repeat(64)}`,
    entries: [],
    truncated: false,
    excluded: [],
  };
}

function store(handoffId: string, emittedAt: Date, workspaceRoot = join(dir, "ws")): void {
  writeStoredManifest(dir, {
    manifest: manifest(handoffId, emittedAt),
    workspace_root: workspaceRoot,
  });
}

function services(teardowns: string[]): Services {
  const handle: WorktreeHandle = {
    handoffId: HANDOFF,
    path: join(dir, "ws"),
    branchName: `agent/${HANDOFF}`,
    storageRoot: join(dir, "ws/.test-storage"),
    createdAt: "2026-05-01T00:00:00.000Z",
    status: "created",
    worktreeMode: "symlink_mirror",
  };
  return {
    db,
    dispatchEventLog: new DispatchEventLog(db),
    handoffWriter: new HandoffWriter({ db }),
    handoffReader: new HandoffReader({ db }),
    worktreeManager: {
      listWorktrees: () => [handle],
      discoverOrphanWorktrees: () => Promise.resolve([]),
      teardownWorktree: (id: string) => {
        teardowns.push(id);
        return Promise.resolve({ worktreeRemoved: true, branchDeleted: true });
      },
      mainRepoDir: join(dir, "main"),
    },
    scratchWorktrees: {
      sweepOrphans: () => Promise.resolve({ reaped: [], kept: [], deferred: [] }),
    },
  } as unknown as Services;
}

async function tick(
  withHooks: boolean,
): Promise<{ removed: string[]; deferred: string[]; teardowns: string[] }> {
  const teardowns: string[] = [];
  const result = await runWorktreeGcTick(
    {
      services: services(teardowns),
      gracePeriodMs: 2 * HOUR,
      branchLandedCheck: () => Promise.resolve("landed"),
      ...(withHooks ? { artifactManifests: artifactManifestGcHooks(dir) } : {}),
    },
    () => NOW,
  );
  return { removed: result.removed, deferred: result.deferred, teardowns };
}

describe("worktree GC and artifact manifests", () => {
  test("keeps a terminal worktree whose manifest is younger than 24 h", async () => {
    store(HANDOFF, new Date(NOW.getTime() - HOUR));
    expect(await tick(true)).toEqual({ removed: [], deferred: [HANDOFF], teardowns: [] });
  });

  test("removes it once the manifest is 24 h old", async () => {
    store(HANDOFF, new Date(NOW.getTime() - 24 * HOUR));
    expect(await tick(true)).toEqual({ removed: [HANDOFF], deferred: [], teardowns: [HANDOFF] });
  });

  test("with the flag off the GC removes it on main's schedule", async () => {
    store(HANDOFF, new Date(NOW.getTime() - HOUR));
    expect(await tick(false)).toEqual({ removed: [HANDOFF], deferred: [], teardowns: [HANDOFF] });
  });
});

describe("pruneStoredManifests", () => {
  test("drops only records past retention whose workspace is gone", () => {
    const live = join(dir, "live-ws");
    mkdirSync(live);
    store("old-gone", new Date(NOW.getTime() - 25 * HOUR), join(dir, "missing"));
    store("old-live", new Date(NOW.getTime() - 25 * HOUR), live);
    store("young-gone", new Date(NOW.getTime() - HOUR), join(dir, "missing"));
    expect(pruneStoredManifests(dir, NOW.getTime())).toEqual(["old-gone"]);
    expect(readStoredManifest(dir, "old-gone")).toBeNull();
    expect(readStoredManifest(dir, "old-live")).not.toBeNull();
    expect(readStoredManifest(dir, "young-gone")).not.toBeNull();
    expect(existsSync(join(dir, "artifact-manifests"))).toBe(true);
  });
});
