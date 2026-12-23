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
// unconstrained once retention runs past the window, so the requirement kind
// survives regardless of age. Draft stamps carry the same kind under a
// "draft:"-prefixed handoff_id — the namespace lives on the id, never on the
// kind — so this seeds the real production shape for both.
const STAMP_KIND = "dispatch.isolation_requirement";
const STAMP_DRAFT_HANDOFF_ID = "draft:cccccccc-1111-4222-8333-444444444444";

serviceTest("dispatch-events retention never prunes isolation requirement stamps", async () => {
  const d = makeTempDaemon();
  d.services.supervisor.stopAll();
  try {
    const oldTs = new Date(d.services.clock().getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();
    for (const handoffId of ["h-stamped", STAMP_DRAFT_HANDOFF_ID]) {
      d.services.db.run(
        `INSERT INTO dispatch_events(handoff_id, worker_id, source, kind, ts, meta_json)
         VALUES (?, NULL, 'daemon', ?, ?, '{"requirement":"t1_required"}')`,
        [handoffId, STAMP_KIND, oldTs],
      );
    }
    insertDispatchEvent(d, "h-stale-telemetry", oldTs);

    const worker = createDispatchEventsRetentionWorker({ services: d.services, retentionDays: 14 });
    await worker.tick();

    const remaining = d.services.db
      .query<{ handoff_id: string }, []>(`SELECT handoff_id FROM dispatch_events`)
      .all()
      .map((row) => row.handoff_id);
    expect(remaining.sort()).toEqual(["draft:cccccccc-1111-4222-8333-444444444444", "h-stamped"]);
  } finally {
    d.stop();
  }
});

// #756: a follow-up turn's plan lives only in its dispatch.continuation event.
// The worker reads it off the handoff, and an Idempotency-Key replay whose
// stored response was lost rebuilds `continuation` from it for as long as the
// key exists, so the plan survives regardless of age. Only the daemon writes
// the kind, once per follow-up handoff, so the exemption cannot grow the table
// faster than handoffs.
serviceTest("dispatch-events retention never prunes a follow-up turn's continuation", async () => {
  const d = makeTempDaemon();
  d.services.supervisor.stopAll();
  try {
    const oldTs = new Date(d.services.clock().getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();
    d.services.db.run(
      `INSERT INTO dispatch_events(handoff_id, worker_id, source, kind, ts, meta_json)
       VALUES ('h-turn', NULL, 'daemon', 'dispatch.continuation', ?, '{"planned":"resume"}')`,
      [oldTs],
    );
    insertDispatchEvent(d, "h-stale-telemetry", oldTs);

    const worker = createDispatchEventsRetentionWorker({ services: d.services, retentionDays: 1 });
    await worker.tick();

    const remaining = d.services.db
      .query<
        { handoff_id: string; kind: string },
        []
      >(`SELECT handoff_id, kind FROM dispatch_events`)
      .all();
    expect(remaining).toEqual([{ handoff_id: "h-turn", kind: "dispatch.continuation" }]);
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
