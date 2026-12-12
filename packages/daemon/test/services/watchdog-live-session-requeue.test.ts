import {
  buildServices,
  loadSqliteVec,
  migrate,
  type Services,
  WorkerTokenStore,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { setPrincipalForTest } from "@src/auth.js";
import {
  handoffsApproveRoute,
  handoffsClaimRoute,
  handoffsCreateRoute,
  handoffsFailRoute,
} from "@src/routes/handoffs.js";
import { OrphanHandoffRecoveryService } from "@src/services/orphan-handoff-recovery.js";
import { WatchdogService } from "@src/services/watchdog.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // ignore
}

// Regression for the 2026-12-06 false requeues: an overloaded host stalled
// worker heartbeats past the stale threshold while the dispatches' ACP
// sessions kept emitting agent.heartbeat events, and the watchdog requeued
// live work that then failed on re-claim with worktree_path_exists.

const STALE_MS = 1000;

interface WatchdogInternals {
  lastHeartbeats: Map<string, number>;
  lastTickAt: number | null;
}

function internals(watchdog: WatchdogService): WatchdogInternals {
  return watchdog as unknown as WatchdogInternals;
}

function setup(timeoutMs = STALE_MS): {
  services: Services;
  watchdog: WatchdogService;
  recovery: OrphanHandoffRecoveryService;
} {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/watchdog-live-session-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date(),
    uuid: (() => {
      let n = 0;
      return (): string => `e-${String(++n)}`;
    })(),
  });
  const watchdog = new WatchdogService(services, timeoutMs);
  services.watchdog = watchdog;
  const recovery = new OrphanHandoffRecoveryService(services, { staleMs: timeoutMs });
  services.orphanHandoffRecovery = recovery;
  return { services, watchdog, recovery };
}

async function startedDispatch(services: Services, workerId: string): Promise<string> {
  const created = (await (
    await handoffsCreateRoute(
      new Request("http://x", {
        method: "POST",
        body: JSON.stringify({
          from: "a",
          to: "b",
          message: "m",
          conversation_id: `c-${workerId}`,
          triggered_by_event_id: "e",
          max_dispatch_attempts: 3,
        }),
      }),
      services,
    )
  ).json()) as { handoff_id: string };
  await handoffsApproveRoute(
    new Request("http://x", { method: "POST", body: "{}" }),
    created.handoff_id,
    services,
  );
  services.handoffWriter.claimDispatch(created.handoff_id, workerId);
  const longAgo = new Date(Date.now() - 600_000).toISOString();
  services.db
    .query<
      never,
      [string, string]
    >("UPDATE handoffs SET last_dispatch_started_at=? WHERE handoff_id=?")
    .run(longAgo, created.handoff_id);
  services.dispatchEventLog.record({
    handoff_id: created.handoff_id,
    worker_id: workerId,
    source: "worker",
    kind: "dispatch.start",
    ts: longAgo,
  });
  return created.handoff_id;
}

function recordSessionHeartbeat(
  services: Services,
  handoffId: string,
  workerId: string,
  ageMs: number,
): void {
  services.dispatchEventLog.record({
    handoff_id: handoffId,
    worker_id: workerId,
    source: "worker",
    kind: "agent.heartbeat",
    ts: new Date(Date.now() - ageMs).toISOString(),
  });
}

// Requeue the way OrphanHandoffRecoveryService does: CAS plus the
// worker.recovery.requeued event naming the worker that lost the attempt.
function requeueFrom(
  services: Services,
  handoffId: string,
  workerId: string,
  opts?: { knownDead?: boolean },
): void {
  expect(services.handoffWriter.requeueOrphanedDispatch(handoffId, workerId)).toBe(true);
  services.dispatchEventLog.record({
    handoff_id: handoffId,
    source: "daemon",
    kind: "worker.recovery.requeued",
    ts: new Date().toISOString(),
    meta: {
      from_worker_id: workerId,
      handoff_id: handoffId,
      ...(opts?.knownDead === true ? { worker_known_dead: true } : {}),
    },
  });
}

async function claimAs(
  services: Services,
  handoffId: string,
  workerId: string,
): Promise<{ status: string; prior_attempt_dead?: boolean }> {
  const req = new Request("http://x", {
    method: "POST",
    body: JSON.stringify({ worker_id: workerId }),
  });
  setPrincipalForTest(req, { kind: "worker", worker_id: workerId, token_hash: `h-${workerId}` });
  const res = await handoffsClaimRoute(req, handoffId, services as never);
  expect(res.status).toBe(200);
  return (await res.json()) as { status: string; prior_attempt_dead?: boolean };
}

function eventKinds(services: Services, handoffId: string): string[] {
  return services.dispatchEventLog.listByHandoff(handoffId).map((e) => e.kind);
}

test("a watchdog eviction does not turn a started dispatch into a never-heartbeat deep-stale orphan on the next sweep", async () => {
  const { services, watchdog, recovery } = setup();
  const workerId = "overloaded-worker";
  const handoffId = await startedDispatch(services, workerId);
  // Just past the base threshold, well under the 3x post-start threshold.
  internals(watchdog).lastHeartbeats.set(workerId, Date.now() - STALE_MS - 200);

  await watchdog.tick();
  expect(services.handoffReader.get(handoffId)?.status).toBe("dispatched");

  // The periodic orphan sweep fires right after the watchdog tick.
  const result = recovery.runOnce();
  expect(result.requeued).toBe(0);
  const row = services.handoffReader.get(handoffId);
  expect(row?.status).toBe("dispatched");
  expect(row?.worker_id).toBe(workerId);
});

test("an evicted worker that never comes back is still recovered once it is deeply stale", async () => {
  const { services, watchdog, recovery } = setup();
  const workerId = "dead-worker";
  const handoffId = await startedDispatch(services, workerId);
  internals(watchdog).lastHeartbeats.set(workerId, Date.now() - STALE_MS - 200);
  await watchdog.tick();

  // Simulate the eviction aging past 3x the stale threshold.
  const evicted = (watchdog as unknown as { evictedLastSeen: Map<string, number> }).evictedLastSeen;
  evicted.set(workerId, Date.now() - STALE_MS * 4);

  expect(recovery.runOnce().requeued).toBe(1);
  expect(services.handoffReader.get(handoffId)?.status).toBe("approved");
});

test("the watchdog does not requeue a stale worker's handoff whose session is still emitting events", async () => {
  const { services, watchdog } = setup();
  const workerId = "stalled-heartbeat-worker";
  const handoffId = await startedDispatch(services, workerId);
  // Worker heartbeat deeply stale (> 3x), but the ACP session heartbeated recently.
  internals(watchdog).lastHeartbeats.set(workerId, Date.now() - STALE_MS * 5);
  recordSessionHeartbeat(services, handoffId, workerId, 100);

  await watchdog.tick();

  const row = services.handoffReader.get(handoffId);
  expect(row?.status).toBe("dispatched");
  expect(row?.worker_id).toBe(workerId);
  const kinds = eventKinds(services, handoffId);
  expect(kinds).toContain("watchdog.requeue_skipped_live");
  expect(kinds).not.toContain("worker.recovery.requeued");
});

test("the watchdog requeues when both the worker heartbeat and the session activity are stale", async () => {
  const { services, watchdog } = setup();
  const workerId = "really-dead-worker";
  const handoffId = await startedDispatch(services, workerId);
  internals(watchdog).lastHeartbeats.set(workerId, Date.now() - STALE_MS * 5);
  recordSessionHeartbeat(services, handoffId, workerId, STALE_MS * 4);

  await watchdog.tick();

  expect(services.handoffReader.get(handoffId)?.status).toBe("approved");
  const kinds = eventKinds(services, handoffId);
  expect(kinds).toContain("worker.recovery.requeued");
  expect(kinds).not.toContain("watchdog.requeue_skipped_live");
});

test("a worker known dead is requeued even while its last session events are recent", async () => {
  const { services, recovery } = setup();
  const workerId = "exited-worker";
  const handoffId = await startedDispatch(services, workerId);
  recordSessionHeartbeat(services, handoffId, workerId, 100);

  expect(recovery.recoverForWorker(workerId, { workerKnownDead: true }).requeued).toBe(1);
  expect(services.handoffReader.get(handoffId)?.status).toBe("approved");
});

test("a daemon event-loop stall is not charged to the workers' heartbeats", async () => {
  const { services, watchdog } = setup(90_000);
  const workerId = "healthy-worker";
  await watchdog.tick();

  // The daemon froze for 100 s: no heartbeat could be received meanwhile.
  internals(watchdog).lastTickAt = Date.now() - 100_000;
  internals(watchdog).lastHeartbeats.set(workerId, Date.now() - 95_000);
  await watchdog.tick();

  expect(watchdog.hasWorker(workerId)).toBe(true);
  const tick = services.dispatchEventLog
    .listByHandoff("")
    .filter((e) => e.kind === "watchdog.tick")
    .at(-1);
  const meta = JSON.parse(tick?.meta_json ?? "{}") as {
    stale_count?: number;
    daemon_stall_ms?: number;
  };
  expect(meta.stale_count).toBe(0);
  expect(meta.daemon_stall_ms ?? 0).toBeGreaterThan(0);
});

test("a re-claim that hits worktree_in_use_by_prior_attempt hands the dispatch back to the still-live prior attempt", async () => {
  const { services } = setup();
  const prior = "prior-worker";
  const reclaimer = "reclaim-worker";
  const handoffId = await startedDispatch(services, prior);
  requeueFrom(services, handoffId, prior);
  services.handoffWriter.claimDispatch(handoffId, reclaimer);
  // The prior attempt's session is still alive.
  recordSessionHeartbeat(services, handoffId, prior, 100);

  const res = await handoffsFailRoute(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({
        reason: `worktree creation failed for ${handoffId}: worktree_in_use_by_prior_attempt: /wt/${handoffId} (git operation in progress (index.lock))`,
        worker_id: reclaimer,
      }),
    }),
    handoffId,
    services,
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as { status: string }).status).toBe("dispatched");
  const row = services.handoffReader.get(handoffId);
  expect(row?.status).toBe("dispatched");
  expect(row?.worker_id).toBe(prior);
  expect(eventKinds(services, handoffId)).toContain("watchdog.readopted_live_prior_attempt");
});

test("a re-claim that hits worktree_in_use_by_prior_attempt fails normally once the prior attempt is stale", async () => {
  const { services } = setup();
  const prior = "prior-worker";
  const reclaimer = "reclaim-worker";
  const handoffId = await startedDispatch(services, prior);
  requeueFrom(services, handoffId, prior);
  services.handoffWriter.claimDispatch(handoffId, reclaimer);

  const res = await handoffsFailRoute(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({
        reason: `worktree creation failed for ${handoffId}: worktree_in_use_by_prior_attempt: /wt/${handoffId} (x)`,
        worker_id: reclaimer,
      }),
    }),
    handoffId,
    services,
  );
  expect(((await res.json()) as { status: string }).status).toBe("failed");
  expect(services.handoffReader.get(handoffId)?.status).toBe("failed");
});

test("a re-claim of a falsely requeued handoff whose session is still live is told the prior attempt is not dead", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "prior-worker");
  requeueFrom(services, handoffId, "prior-worker");
  recordSessionHeartbeat(services, handoffId, "prior-worker", 100);

  const claim = await claimAs(services, handoffId, "reclaim-worker");
  expect(claim.status).toBe("dispatched");
  expect(claim.prior_attempt_dead).toBe(false);
});

test("a stale-heartbeat requeue without proof the worker died is not evidence the prior attempt is dead", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "prior-worker");
  requeueFrom(services, handoffId, "prior-worker");

  const claim = await claimAs(services, handoffId, "reclaim-worker");
  expect(claim.prior_attempt_dead).toBe(false);
});

test("a re-claim after the prior worker died and its session went quiet may adopt the worktree", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "prior-worker");
  // Older than the routes' default 90 s stale threshold.
  recordSessionHeartbeat(services, handoffId, "prior-worker", 600_000);
  requeueFrom(services, handoffId, "prior-worker", { knownDead: true });

  const claim = await claimAs(services, handoffId, "reclaim-worker");
  expect(claim.prior_attempt_dead).toBe(true);
});

test("a known-dead requeue whose session still reports is not evidence the prior attempt is dead", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "prior-worker");
  requeueFrom(services, handoffId, "prior-worker", { knownDead: true });
  recordSessionHeartbeat(services, handoffId, "prior-worker", 100);

  const claim = await claimAs(services, handoffId, "reclaim-worker");
  expect(claim.prior_attempt_dead).toBe(false);
});

test("the recovery's requeue event records that the worker was known dead", async () => {
  const { services, recovery } = setup();
  const handoffId = await startedDispatch(services, "exited-worker");
  recovery.recoverForWorker("exited-worker", { workerKnownDead: true });
  const requeued = services.dispatchEventLog
    .listByHandoff(handoffId)
    .find((e) => e.kind === "worker.recovery.requeued");
  const meta = JSON.parse(requeued?.meta_json ?? "{}") as { worker_known_dead?: boolean };
  expect(meta.worker_known_dead).toBe(true);
});

test("a live prior attempt gets the dispatch back on the worker that held it, not the latest reporter", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "first-worker");
  requeueFrom(services, handoffId, "first-worker");
  services.handoffWriter.claimDispatch(handoffId, "prior-worker");
  requeueFrom(services, handoffId, "prior-worker");
  services.handoffWriter.claimDispatch(handoffId, "reclaim-worker");
  // Both earlier attempts reported recently; the first-worker most recently.
  recordSessionHeartbeat(services, handoffId, "prior-worker", 300);
  recordSessionHeartbeat(services, handoffId, "first-worker", 50);

  const res = await handoffsFailRoute(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({
        reason: `worktree creation failed for ${handoffId}: worktree_in_use_by_prior_attempt: /wt/${handoffId} (prior attempt not proven dead)`,
        worker_id: "reclaim-worker",
      }),
    }),
    handoffId,
    services,
  );
  expect(((await res.json()) as { status: string }).status).toBe("dispatched");
  expect(services.handoffReader.get(handoffId)?.worker_id).toBe("prior-worker");
});

test("the orphan sweep's staleness read credits a daemon stall before the watchdog tick does", async () => {
  const { services, watchdog } = setup(90_000);
  const workerId = "healthy-worker";
  await watchdog.tick();
  internals(watchdog).lastTickAt = Date.now() - 100_000;
  internals(watchdog).lastHeartbeats.set(workerId, Date.now() - 95_000);

  // recoverAll reads getStaleWorkers on its own interval, before the tick.
  expect(watchdog.getStaleWorkers(90_000)).toEqual([]);

  await watchdog.tick();
  const tick = services.dispatchEventLog
    .listByHandoff("")
    .filter((e) => e.kind === "watchdog.tick")
    .at(-1);
  const meta = JSON.parse(tick?.meta_json ?? "{}") as { daemon_stall_ms?: number };
  expect(meta.daemon_stall_ms ?? 0).toBeGreaterThan(0);
});

function failWithWorktreeInUse(
  services: Services,
  handoffId: string,
  workerId: string,
): Promise<Response> {
  return handoffsFailRoute(
    new Request("http://x", {
      method: "POST",
      body: JSON.stringify({
        reason: `worktree creation failed for ${handoffId}: worktree_in_use_by_prior_attempt: /wt/${handoffId} (prior attempt not proven dead)`,
        worker_id: workerId,
      }),
    }),
    handoffId,
    services,
  );
}

test("a seat that restarted under the same worker id may adopt its own prior attempt's worktree", async () => {
  const { services } = setup();
  const workerId = "restarted-worker";
  const handoffId = await startedDispatch(services, workerId);
  // The crashed process reported shortly before it died and was requeued.
  recordSessionHeartbeat(services, handoffId, workerId, 100);
  requeueFrom(services, handoffId, workerId);
  // The seat's new process registers again after the requeue.
  new WorkerTokenStore(services.db).issue({ worker_id: workerId }, Date.now() + 5);

  const claim = await claimAs(services, handoffId, workerId);
  expect(claim.status).toBe("dispatched");
  expect(claim.prior_attempt_dead).toBe(true);
});

test("a re-claim by the prior attempt's own worker is never handed back to that worker", async () => {
  const { services } = setup();
  const workerId = "same-worker";
  const handoffId = await startedDispatch(services, workerId);
  requeueFrom(services, handoffId, workerId);
  services.handoffWriter.claimDispatch(handoffId, workerId);
  recordSessionHeartbeat(services, handoffId, workerId, 100);

  const res = await failWithWorktreeInUse(services, handoffId, workerId);
  expect(((await res.json()) as { status: string }).status).not.toBe("dispatched");
  expect(services.handoffReader.get(handoffId)?.status).not.toBe("dispatched");
  expect(eventKinds(services, handoffId)).not.toContain("watchdog.readopted_live_prior_attempt");
});

test("events a known-dead worker sent before its requeue are not liveness", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "crashed-worker");
  // Pre-crash events, still inside the stale window.
  recordSessionHeartbeat(services, handoffId, "crashed-worker", 100);
  requeueFrom(services, handoffId, "crashed-worker", { knownDead: true });

  const claim = await claimAs(services, handoffId, "reclaim-worker");
  expect(claim.prior_attempt_dead).toBe(true);
});

test("a known-dead prior worker's pre-crash events do not bounce the dispatch back to it", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "crashed-worker");
  recordSessionHeartbeat(services, handoffId, "crashed-worker", 100);
  requeueFrom(services, handoffId, "crashed-worker", { knownDead: true });
  services.handoffWriter.claimDispatch(handoffId, "reclaim-worker");

  const res = await failWithWorktreeInUse(services, handoffId, "reclaim-worker");
  expect(((await res.json()) as { status: string }).status).toBe("failed");
  expect(services.handoffReader.get(handoffId)?.worker_id).not.toBe("crashed-worker");
});

test("pre-requeue events of a stale-heartbeat requeue do not hand the dispatch back", async () => {
  const { services } = setup();
  const handoffId = await startedDispatch(services, "prior-worker");
  recordSessionHeartbeat(services, handoffId, "prior-worker", 100);
  requeueFrom(services, handoffId, "prior-worker");
  services.handoffWriter.claimDispatch(handoffId, "reclaim-worker");

  const res = await failWithWorktreeInUse(services, handoffId, "reclaim-worker");
  expect(((await res.json()) as { status: string }).status).toBe("failed");
});
