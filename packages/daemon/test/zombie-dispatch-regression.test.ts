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

import { createWorkerHeartbeatFreshProbe } from "@src/serve.js";
import { countProviderInFlight } from "@src/services/provider-concurrency.js";
import { WatchdogService } from "@src/services/watchdog.js";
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

function makeRegressionServices(
  db: Database,
  clock: () => Date,
  handoffId: string,
  dispatchStart: Date,
  teardownCalls: string[],
): Services {
  return {
    db,
    handoffWriter: new HandoffWriter({ db }),
    handoffReader: new HandoffReader({ db }),
    dispatchEventLog: new DispatchEventLog(db),
    workerControl: new WorkerControlBus(),
    clock,
    log: { info: noop, warn: noop, error: noop, debug: noop },
    worktreeManager: {
      listWorktrees: () => [
        {
          handoffId,
          path: `/tmp/worktrees/${handoffId}`,
          branchName: `agent/${handoffId}`,
          storageRoot: `/tmp/worktrees/${handoffId}/.storage`,
          createdAt: dispatchStart.toISOString(),
          status: "created",
          worktreeMode: "symlink_mirror",
        },
      ],
      discoverOrphanWorktrees: () => Promise.resolve([]),
      teardownWorktree: (id: string) => {
        teardownCalls.push(id);
        return Promise.resolve({ worktreeRemoved: true, branchDeleted: true });
      },
      mainRepoDir: "/tmp/main-repo",
    },
    scratchWorktrees: {
      sweepOrphans: () => Promise.resolve({ reaped: [], kept: [], deferred: [] }),
    },
  } as unknown as Services;
}

function insertOpenDispatchedHandoff(
  db: Database,
  handoffId: string,
  workerId: string,
  dispatchStart: Date,
): void {
  db.run(
    `INSERT INTO handoffs (
       handoff_id, ts, project_id, conversation_id, from_agent, to_agent,
       to_role, message, status, use_worktree, chain_task_type, worker_id,
       last_dispatch_started_at
     ) VALUES (?, ?, NULL, ?, 'maestro', 'seat-a',
               NULL, 'implement small fix', 'dispatched', 1, NULL, ?, ?)`,
    [
      handoffId,
      dispatchStart.toISOString(),
      `c-${handoffId}`,
      workerId,
      dispatchStart.toISOString(),
    ],
  );
  db.run(
    `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts, meta_json)
     VALUES (?, ?, 'worker', 'dispatch.start', ?, NULL)`,
    [handoffId, workerId, dispatchStart.toISOString()],
  );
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

test("force-expired open dispatch with a fresh pre-claim token stays counted and GC-protected", async () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });

  const dispatchStart = new Date("2026-05-19T05:00:00.000Z");
  const sweepTime = new Date("2026-05-19T05:31:00.000Z");
  const gcNow = new Date("2026-05-19T10:00:00.000Z");
  let clockNow = sweepTime;
  const teardownCalls: string[] = [];
  const services = makeRegressionServices(
    db,
    (): Date => clockNow,
    "h-expired-live",
    dispatchStart,
    teardownCalls,
  );
  insertOpenDispatchedHandoff(db, "h-expired-live", "W-live", dispatchStart);
  db.run(
    `INSERT INTO worker_tokens (token_hash, worker_id, issued_at, last_seen_at, revoked_at, metadata_json)
     VALUES ('token-W-live-expired', 'W-live', ?, ?, NULL, NULL)`,
    [dispatchStart.getTime() - 500, gcNow.getTime() - 10_000],
  );

  const sweeper = createHandoffSweeperWorker({
    services,
    isWorkerHeartbeatFresh: () => false,
  });
  await sweeper.tick();
  expect(services.handoffReader.get("h-expired-live")?.status).toBe("expired");

  clockNow = gcNow;
  expect(countProviderInFlight(services, ["seat-a"])).toBe(1);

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
});

test("boot-time sweeper probe uses a fresh worker token when the watchdog is empty", async () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });

  const dispatchStart = new Date("2026-05-19T05:00:00.000Z");
  const sweepTime = new Date("2026-05-19T05:31:00.000Z");
  const teardownCalls: string[] = [];
  const services = makeRegressionServices(
    db,
    (): Date => sweepTime,
    "h-boot-live",
    dispatchStart,
    teardownCalls,
  );
  insertOpenDispatchedHandoff(db, "h-boot-live", "W-boot-live", dispatchStart);
  db.run(
    `INSERT INTO worker_tokens (token_hash, worker_id, issued_at, last_seen_at, revoked_at, metadata_json)
     VALUES ('token-W-boot-live', 'W-boot-live', ?, ?, NULL, NULL)`,
    [dispatchStart.getTime() - 500, sweepTime.getTime() - 10_000],
  );

  const watchdog = new WatchdogService(services);
  const sweeper = createHandoffSweeperWorker({
    services,
    isWorkerHeartbeatFresh: createWorkerHeartbeatFreshProbe(services, watchdog),
  });
  await sweeper.tick();

  expect(services.handoffReader.get("h-boot-live")?.status).toBe("dispatched");
});
