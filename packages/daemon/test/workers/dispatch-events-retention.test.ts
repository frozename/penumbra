import { expect } from "bun:test";

import { createDispatchEventsRetentionWorker } from "@src/workers/dispatch-events-retention.js";

import { makeTempDaemon } from "../helpers.js";
import { serviceTest } from "../helpers/service-gates.js";

function insertDispatchEvent(
  d: ReturnType<typeof makeTempDaemon>,
  handoffId: string,
  ts: string,
): void {
  d.services.db.run(
    `INSERT INTO dispatch_events(handoff_id, worker_id, source, kind, ts, meta_json)
     VALUES(?, 'w1', 'worker', 'agent.heartbeat', ?, NULL)`,
    [handoffId, ts],
  );
}

function count(d: ReturnType<typeof makeTempDaemon>): number {
  return d.services.db.query<{ c: number }, []>("SELECT COUNT(*) c FROM dispatch_events").get()!.c;
}

serviceTest("dispatch-events retention prunes rows older than the horizon", async () => {
  const d = makeTempDaemon();
  d.services.supervisor.stopAll();
  try {
    const oldTs = new Date(d.services.clock().getTime() - 20 * 24 * 60 * 60 * 1000).toISOString();
    insertDispatchEvent(d, "old", oldTs);

    const worker = createDispatchEventsRetentionWorker({ services: d.services, retentionDays: 14 });
    await worker.tick();

    expect(count(d)).toBe(0); // older than 14d → pruned
  } finally {
    d.stop();
  }
});

serviceTest("dispatch-events retention keeps rows within the horizon", async () => {
  const d = makeTempDaemon();
  d.services.supervisor.stopAll();
  try {
    const recentTs = new Date(d.services.clock().getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
    insertDispatchEvent(d, "recent", recentTs);

    const worker = createDispatchEventsRetentionWorker({ services: d.services, retentionDays: 14 });
    await worker.tick();

    expect(count(d)).toBe(1); // within 14d → kept
  } finally {
    d.stop();
  }
});

// #713 r12: the isolation stamps are durable security state, not telemetry.
// Pruning them would let a t1-stamped draft, task or handoff silently become
// unconstrained once retention runs past the window, so every requirement
// kind survives regardless of age.
const STAMP_KINDS = ["dispatch.isolation_requirement", "draft:dispatch.isolation_requirement"];

serviceTest("dispatch-events retention never prunes isolation requirement stamps", async () => {
  const d = makeTempDaemon();
  d.services.supervisor.stopAll();
  try {
    const oldTs = new Date(d.services.clock().getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();
    for (const kind of STAMP_KINDS) {
      d.services.db.run(
        `INSERT INTO dispatch_events(handoff_id, worker_id, source, kind, ts, meta_json)
         VALUES ('h-stamped', NULL, 'daemon', ?, ?, '{"requirement":"t1_required"}')`,
        [kind, oldTs],
      );
    }
    insertDispatchEvent(d, "h-stale-telemetry", oldTs);

    const worker = createDispatchEventsRetentionWorker({ services: d.services, retentionDays: 14 });
    await worker.tick();

    const remaining = d.services.db
      .query<{ kind: string }, []>(`SELECT kind FROM dispatch_events`)
      .all()
      .map((row) => row.kind);
    expect(remaining.sort()).toEqual([...STAMP_KINDS].sort());
  } finally {
    d.stop();
  }
});

// NOTE: the batched-loop behavior (multiple DELETE rounds when rows exceed
// batchSize) is identical to and covered by t0-retention.test.ts. A
// dispatch-events variant here is omitted because makeTempDaemon also registers
// a background dispatch-events-retention worker, which races an explicit
// batchSize'd worker on the same table and makes a strict final-count assertion
// nondeterministic (a test-harness artifact, not a production concern — prod runs
// exactly one such worker).
