import {
  DispatchEventLog,
  HandoffReader,
  HandoffWriter,
  loadSqliteVec,
  migrate,
  type Services,
  WorkerControlBus,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { countProviderInFlight } from "@src/services/provider-concurrency.js";
import { runWorktreeGcTick } from "@src/sweepers/worktree-gc.js";
import { createHandoffSweeperWorker } from "@src/workers/handoff-sweeper.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded
}

function noop(): void {
  return undefined;
}

test("busy stdio-acp session quiet for 30min is not expired, GC'd, or omitted from capacity", async () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });

  const dispatchStart = new Date("2026-05-19T05:00:00.000Z");
  const sweepTime = new Date("2026-05-19T05:31:00.000Z");
  const gcNow = new Date("2026-05-19T10:00:00.000Z");
  let clockNow = sweepTime;
  const teardownCalls: string[] = [];

  const services = {
    db,
    handoffWriter: new HandoffWriter({ db }),
    handoffReader: new HandoffReader({ db }),
    dispatchEventLog: new DispatchEventLog(db),
    workerControl: new WorkerControlBus(),
    clock: (): Date => clockNow,
    log: { info: noop, warn: noop, error: noop, debug: noop },
    worktreeManager: {
      listWorktrees: () => [
        {
          handoffId: "h-incident",
          path: "/tmp/worktrees/h-incident",
          branchName: "agent/h-incident",
          storageRoot: "/tmp/worktrees/h-incident/.storage",
          createdAt: dispatchStart.toISOString(),
          status: "created",
          worktreeMode: "symlink_mirror",
        },
      ],
      discoverOrphanWorktrees: () => Promise.resolve([]),
      teardownWorktree: (handoffId: string) => {
        teardownCalls.push(handoffId);
        return Promise.resolve({ worktreeRemoved: true, branchDeleted: true });
      },
      mainRepoDir: "/tmp/main-repo",
    },
    scratchWorktrees: {
      sweepOrphans: () => Promise.resolve({ reaped: [], kept: [], deferred: [] }),
    },
  } as unknown as Services;

  db.run(
    `INSERT INTO handoffs (
       handoff_id, ts, project_id, conversation_id, from_agent, to_agent,
       to_role, message, status, use_worktree, chain_task_type, worker_id,
       last_dispatch_started_at
     ) VALUES ('h-incident', ?, NULL, 'c-incident', 'maestro', 'seat-a',
               NULL, 'implement small fix', 'dispatched', 1, 'implement_small', 'W-live', ?)`,
    [dispatchStart.toISOString(), dispatchStart.toISOString()],
  );
  services.dispatchEventLog.record({
    handoff_id: "h-incident",
    worker_id: "W-live",
    source: "worker",
    kind: "dispatch.start",
    ts: dispatchStart.toISOString(),
  });
  db.run(
    `INSERT INTO worker_tokens (token_hash, worker_id, issued_at, last_seen_at, revoked_at, metadata_json)
     VALUES ('token-W-live', 'W-live', ?, ?, NULL, NULL)`,
    [dispatchStart.getTime() - 1_000, gcNow.getTime() - 10_000],
  );

  const sweeper = createHandoffSweeperWorker({
    services,
    isWorkerHeartbeatFresh: (workerId) => workerId === "W-live",
  });
  await sweeper.tick();

  expect(services.handoffReader.get("h-incident")?.status).toBe("dispatched");

  const gc = await runWorktreeGcTick(
    {
      services,
      gracePeriodMs: 2 * 60 * 60_000,
      branchLandedCheck: () => Promise.resolve("landed"),
    },
    () => gcNow,
  );
  expect(gc.removed).toEqual([]);
  expect(teardownCalls).toEqual([]);

  clockNow = gcNow;
  expect(countProviderInFlight(services, ["seat-a"])).toBe(1);
});
