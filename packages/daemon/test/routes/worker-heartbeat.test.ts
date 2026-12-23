import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { ensureShadowPairsTable, readShadowPairs } from "@penumbra/core/db/shadow-pairs";
import { TestEmbedder } from "@penumbra/core/testing";
import { registerWorkerForTest } from "@penumbra/daemon/test-utils";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { workerHeartbeatRoute } from "@src/routes/worker-heartbeat.js";
import { runShadowPairsRetention } from "@src/routes/worker-shadow-pairs.js";
import { createDaemonFetchHandler } from "@src/serve.js";
import { WatchdogService } from "@src/services/watchdog.js";
import { createHandoffSweeperWorker } from "@src/workers/handoff-sweeper.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

interface ErrorBody {
  error: { code: string };
}

function migratedStore(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return db;
}

function tempServices(db = migratedStore()): Services {
  return buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/heartbeat-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-04-26T00:00:00Z"),
    uuid: (() => {
      let n = 0;
      return (): string => {
        n += 1;
        return `e-${String(n)}`;
      };
    })(),
  });
}

function makeFetcher(handler: (req: Request) => Promise<Response>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    handler(new Request(input as string, init))) as typeof fetch;
}

// WatchdogService keeps lastHeartbeats private; tests need to inspect it without
// loosening production typing, so expose a single documented view.
function watchdogHeartbeats(watchdog: WatchdogService): Map<string, number> {
  return (watchdog as unknown as { lastHeartbeats: Map<string, number> }).lastHeartbeats;
}

test("POST /worker/heartbeat returns 200 and records heartbeat", async () => {
  const services = tempServices();
  const watchdog = new WatchdogService(services);
  services.watchdog = watchdog;
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });

  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "test-worker-1",
    fetcher: makeFetcher(fetchHandler),
  });

  const res = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "test-worker-1" }),
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });

  const map = watchdogHeartbeats(watchdog);
  expect(map.has("test-worker-1")).toBe(true);
  expect(
    services.dispatchEventLog
      .listByHandoff("")
      .some((event) => event.kind === "heartbeat.received" && event.worker_id === "test-worker-1"),
  ).toBe(true);
});

test("POST /worker/heartbeat returns 400 invalid_json on missing body", async () => {
  const services = tempServices();
  const req = new Request("http://x/worker/heartbeat", {
    method: "POST",
  });
  const res = await workerHeartbeatRoute(req, services);
  expect(res.status).toBe(400);
  const body = (await res.json()) as ErrorBody;
  expect(body.error.code).toBe("invalid_json");
});

test("POST /worker/heartbeat returns 400 validation_error on missing worker_id", async () => {
  const services = tempServices();
  const req = new Request("http://x/worker/heartbeat", {
    method: "POST",
    body: JSON.stringify({ wrong_field: "test" }),
  });
  const res = await workerHeartbeatRoute(req, services);
  expect(res.status).toBe(400);
  const body = (await res.json()) as ErrorBody;
  expect(body.error.code).toBe("validation_error");
});

test("POST /worker/heartbeat is idempotent for same worker", async () => {
  const services = tempServices();
  const watchdog = new WatchdogService(services);
  services.watchdog = watchdog;
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });

  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "test-worker-2",
    fetcher: makeFetcher(fetchHandler),
  });

  // First heartbeat
  await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "test-worker-2" }),
    }),
  );

  const map = watchdogHeartbeats(watchdog);
  const time1 = map.get("test-worker-2");

  await new Promise((resolve) => setTimeout(resolve, 5));

  await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "test-worker-2" }),
    }),
  );

  expect(map.size).toBe(1);
  const time2 = map.get("test-worker-2");
  expect(time2).toBeGreaterThanOrEqual(time1!);
});

test("POST /worker/heartbeat auth boundary", async () => {
  const services = tempServices();
  const watchdog = new WatchdogService(services);
  services.watchdog = watchdog;
  const token = "secret-token";

  const fetchHandler = createDaemonFetchHandler({ services, token });

  // 1. Without authz token -> 401
  const res401 = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      body: JSON.stringify({ worker_id: "w1" }),
    }),
  );
  expect(res401.status).toBe(401);

  // 2. Shared bearer -> 403 worker_token_required (no longer accepted for heartbeat)
  const res403 = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ worker_id: "w1" }),
    }),
  );
  expect(res403.status).toBe(403);
  expect(((await res403.json()) as ErrorBody).error.code).toBe("worker_token_required");

  // 3. Worker bearer + matching worker_id -> 200
  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "w1",
    fetcher: makeFetcher(fetchHandler),
  });

  const res200 = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "w1" }),
    }),
  );
  expect(res200.status).toBe(200);
  expect(await res200.json()).toEqual({ ok: true });

  const map = watchdogHeartbeats(watchdog);
  expect(map.has("w1")).toBe(true);
});

// --- Phase 4.1 principal enforcement tests ---

test("POST /worker/heartbeat with shared bearer returns 403 worker_token_required", async () => {
  const services = tempServices();
  const watchdog = new WatchdogService(services);
  services.watchdog = watchdog;
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });

  const res = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ worker_id: "W-A" }),
    }),
  );
  expect(res.status).toBe(403);
  const body = (await res.json()) as ErrorBody;
  expect(body.error.code).toBe("worker_token_required");
});

test("POST /worker/heartbeat with worker token + mismatched body worker_id returns 403 worker_id_mismatch", async () => {
  const services = tempServices();
  const watchdog = new WatchdogService(services);
  services.watchdog = watchdog;
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });

  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "W-A",
    fetcher: makeFetcher(fetchHandler),
  });

  const res = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "W-B" }),
    }),
  );
  expect(res.status).toBe(403);
  const body = (await res.json()) as ErrorBody;
  expect(body.error.code).toBe("worker_id_mismatch");
});

test("POST /worker/heartbeat with worker token + matching body worker_id returns 200 and updates last_seen_at", async () => {
  const services = tempServices();
  const watchdog = new WatchdogService(services);
  services.watchdog = watchdog;
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });

  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "W-A",
    fetcher: makeFetcher(fetchHandler),
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  const t1 = Date.now();

  const res = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "W-A" }),
    }),
  );
  expect(res.status).toBe(200);

  const token_hash = createHash("sha256").update(worker_token).digest("hex");
  const row = services.db
    .query<
      { last_seen_at: number },
      [string]
    >("SELECT last_seen_at FROM worker_tokens WHERE token_hash = ?")
    .get(token_hash);
  expect(row).not.toBeNull();
  expect(row!.last_seen_at).toBeGreaterThanOrEqual(t1);
});

test("POST /worker/heartbeat without Authorization header returns 401 (not 403)", async () => {
  const services = tempServices();
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });

  const res = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      body: JSON.stringify({ worker_id: "W-A" }),
    }),
  );
  expect(res.status).toBe(401);
  const body = (await res.json()) as ErrorBody;
  expect(body.error.code).toBe("unauthorized");
});

function seedApprovedHandoff(services: Services, handoff_id: string): void {
  services.handoffWriter.createApproved({
    handoff_id,
    ts: "2026-04-26T00:00:00.000Z",
    project_id: null,
    conversation_id: `conv-${handoff_id}`,
    from: "planner",
    to: "worker",
    to_role: null,
    message: "go",
    triggered_by_event_id: null,
    resolved_by: "machine-test",
    resolved_at: "2026-04-26T00:00:00.000Z",
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
  });
}

test("POST /worker/heartbeat re-sends cancel for the worker's dispatched handoffs that still carry a cancel request", async () => {
  const services = tempServices();
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });
  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "W-A",
    fetcher: makeFetcher(fetchHandler),
  });
  for (const [handoff_id, worker_id] of [
    ["h-hb-cancel", "W-A"],
    ["h-hb-live", "W-A"],
    ["h-hb-other", "W-B"],
  ] as const) {
    seedApprovedHandoff(services, handoff_id);
    expect(services.handoffWriter.claimDispatch(handoff_id, worker_id)).toBe(true);
  }
  services.handoffWriter.requestCancellation("conv-h-hb-cancel", "2026-04-26T00:00:01.000Z");
  services.handoffWriter.requestCancellation("conv-h-hb-other", "2026-04-26T00:00:01.000Z");
  const emitted: unknown[] = [];
  services.workerControl.subscribe((event) => emitted.push(event));

  const res = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "W-A" }),
    }),
  );

  expect(res.status).toBe(200);
  expect(emitted).toEqual([
    { type: "cancel", conversation_id: "conv-h-hb-cancel", handoff_id: "h-hb-cancel" },
  ]);
});

test("POST /worker/heartbeat re-sends cancel for a sweeper-expired open dispatch until worker dispatch.end", async () => {
  const services = tempServices();
  services.clock = (): Date => new Date("2026-04-26T01:00:00.000Z");
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });
  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "W-A",
    fetcher: makeFetcher(fetchHandler),
  });
  seedApprovedHandoff(services, "h-hb-expired-cancel");
  expect(services.handoffWriter.claimDispatch("h-hb-expired-cancel", "W-A")).toBe(true);
  services.dispatchEventLog.record({
    handoff_id: "h-hb-expired-cancel",
    worker_id: "W-A",
    source: "worker",
    kind: "dispatch.start",
    ts: "2026-04-26T00:00:01.000Z",
  });

  const sweeper = createHandoffSweeperWorker({
    services,
    isWorkerHeartbeatFresh: () => false,
  });
  await sweeper.tick();
  const expired = services.handoffReader.get("h-hb-expired-cancel");
  expect(expired?.status).toBe("expired");
  expect(expired?.cancel_requested_at).not.toBeNull();

  const heartbeat = (): Promise<Response> =>
    fetchHandler(
      new Request("http://x/worker/heartbeat", {
        method: "POST",
        headers: { authorization: `Bearer ${worker_token}` },
        body: JSON.stringify({ worker_id: "W-A" }),
      }),
    );
  const emitted: unknown[] = [];
  services.workerControl.subscribe((event) => emitted.push(event));

  expect((await heartbeat()).status).toBe(200);
  expect(emitted).toEqual([
    {
      type: "cancel",
      conversation_id: "conv-h-hb-expired-cancel",
      handoff_id: "h-hb-expired-cancel",
    },
  ]);

  services.dispatchEventLog.record({
    handoff_id: "h-hb-expired-cancel",
    worker_id: "W-A",
    source: "worker",
    kind: "dispatch.end",
    ts: "2026-04-26T01:00:01.000Z",
  });
  expect((await heartbeat()).status).toBe(200);
  expect(emitted).toHaveLength(1);
});

test("POST /worker/heartbeat does not re-send cancel to a token incarnation issued after the claim", async () => {
  const services = tempServices();
  services.clock = (): Date => new Date("2026-04-26T01:00:00.000Z");
  const token = "secret-token";
  const fetchHandler = createDaemonFetchHandler({ services, token });
  seedApprovedHandoff(services, "h-hb-postclaim-cancel");
  expect(services.handoffWriter.claimDispatch("h-hb-postclaim-cancel", "W-A")).toBe(true);
  services.dispatchEventLog.record({
    handoff_id: "h-hb-postclaim-cancel",
    worker_id: "W-A",
    source: "worker",
    kind: "dispatch.start",
    ts: "2026-04-26T00:00:01.000Z",
  });

  const sweeper = createHandoffSweeperWorker({
    services,
    isWorkerHeartbeatFresh: () => false,
  });
  await sweeper.tick();
  expect(services.handoffReader.get("h-hb-postclaim-cancel")?.status).toBe("expired");

  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "W-A",
    fetcher: makeFetcher(fetchHandler),
  });
  const claim = services.handoffReader.get("h-hb-postclaim-cancel");
  const claimMs = Date.parse(claim?.last_dispatch_started_at ?? "");
  expect(Number.isFinite(claimMs)).toBe(true);
  const tokenHash = createHash("sha256").update(worker_token).digest("hex");
  services.db.run(`UPDATE worker_tokens SET issued_at=? WHERE token_hash=?`, [
    claimMs + 1_000,
    tokenHash,
  ]);

  const emitted: unknown[] = [];
  services.workerControl.subscribe((event) => emitted.push(event));
  const res = await fetchHandler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "W-A" }),
    }),
  );

  expect(res.status).toBe(200);
  expect(emitted).toEqual([]);
});

test("shadow telemetry stays gated and dedupes only authenticated worker writes", async () => {
  const services = tempServices();
  const token = "shadow-test-token";
  const handler = createDaemonFetchHandler({ services, token });
  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "shadow-worker",
    fetcher: makeFetcher(handler),
  });
  const send = (data: Record<string, unknown>, bearer = worker_token): Promise<Response> =>
    handler(
      new Request("http://x/worker/heartbeat", {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ worker_id: "shadow-worker", ...data }),
      }),
    );
  const side = {
    rc: null,
    outcome: "not_run",
    skipReason: "input_changed",
    failureSet: [],
    resultCounts: {},
  };
  const pair = {
    pairId: "stable-pair-id",
    createdAt: "2026-04-25T00:00:00.000Z",
    tag: "test-gate",
    class: "test",
    repo: "stable-project",
    testhost: { ...side, skipReason: undefined, rc: 0, outcome: "pass" },
    sandbox: side,
  };
  // A fresh schema-50 store already has shadow_pairs; drop it to start from a
  // store that has not been through the 49 to 50 cutover.
  services.db.run("DROP TABLE shadow_pairs");
  expect(await (await send({ shadow_probe: true })).json()).toEqual({ available: false });
  expect((await send({ shadow_pair: pair })).status).toBe(503);
  ensureShadowPairsTable(services.db);
  expect(await (await send({ shadow_probe: true })).json()).toEqual({ available: true });
  expect((await send({ shadow_pair: pair }, token)).status).toBe(403);
  expect((await send({ worker_id: "other-worker", shadow_pair: pair })).status).toBe(403);
  expect(readShadowPairs(services.db)).toHaveLength(0);
  expect(await (await send({ shadow_pair: pair })).json()).toEqual({ stored: true });
  expect(await (await send({ shadow_pair: pair })).json()).toEqual({ stored: true });
  const rows = readShadowPairs(services.db);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    pairId: "stable-pair-id",
    repo: "stable-project",
    sandbox: { skipReason: "input_changed", deferReason: null },
  });
  runShadowPairsRetention(services, 30);
  expect(readShadowPairs(services.db)).toHaveLength(1);
  runShadowPairsRetention({ ...services, clock: () => new Date("2026-06-01T00:00:00Z") }, 30);
  expect(readShadowPairs(services.db)).toHaveLength(0);
  services.db.close();
});

test("the gated 49 to 50 cutover turns shadow pair ingestion on", async () => {
  const db = migratedStore();
  db.run("DROP TABLE shadow_pairs");
  db.run("UPDATE db_meta SET value = '49' WHERE key = 'schema_version'");
  const sha = "d".repeat(40);
  migrate(db, {
    embeddingDim: 384,
    migrationGate: { env: { PENUMBRA_ALLOW_MIGRATE: sha }, resolveBuildCommit: () => sha },
  });
  const services = tempServices(db);
  const token = "shadow-cutover-token";
  const handler = createDaemonFetchHandler({ services, token });
  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id: "cutover-worker",
    fetcher: makeFetcher(handler),
  });
  const probe = await handler(
    new Request("http://x/worker/heartbeat", {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: "cutover-worker", shadow_probe: true }),
    }),
  );
  expect(await probe.json()).toEqual({ available: true });
  services.db.close();
});

test("#258: authenticated admission samples appear in metrics until replaced or evicted", async () => {
  const services = tempServices();
  const watchdog = new WatchdogService(services);
  services.watchdog = watchdog;
  const token = "fixture";
  const handler = createDaemonFetchHandler({ services, token });
  const worker_id = "w258";
  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: token,
    worker_id,
    fetcher: makeFetcher(handler),
  });
  const sample = {
    floor_gib: 20,
    available_gib: 5,
    explicit: false,
    sampled_at_ms: 123,
    last_wait: { outcome: "timeout", waited_ms: 900000 },
  };
  const beat = (admission?: unknown): Promise<Response> =>
    handler(
      new Request("http://x/worker/heartbeat", {
        method: "POST",
        headers: { authorization: `Bearer ${worker_token}` },
        body: JSON.stringify({ worker_id, admission }),
      }),
    );
  const metrics = async (): Promise<unknown> =>
    await (
      await handler(
        new Request("http://x/metrics", { headers: { authorization: `Bearer ${token}` } }),
      )
    ).json();
  expect((await beat(sample)).status).toBe(200);
  expect(await metrics()).toMatchObject({ worker_admission: [{ worker_id, ...sample }] });
  expect((await beat({ ...sample, floor_gib: -1 })).status).toBe(400);
  expect((await beat()).status).toBe(200);
  expect(await metrics()).toMatchObject({ worker_admission: [] });
  await beat(sample);
  watchdogHeartbeats(watchdog).set(worker_id, 0);
  await watchdog.tick();
  expect(await metrics()).toMatchObject({ worker_admission: [] });
});
