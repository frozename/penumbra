import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { registerWorkerForTest } from "@penumbra/daemon/test-utils";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { setPrincipalForTest } from "@src/auth.js";
import { chainsStartRoute, chainStartFromInput } from "@src/routes/chains.js";
import { dispatchEventsPostRoute } from "@src/routes/dispatch-events.js";
import {
  handoffsCreateRoute,
  handoffsGetRoute,
  handoffsListPendingRoute,
  handoffsStatusRoute,
} from "@src/routes/handoffs.js";
import {
  isolationRequirementOf,
  isolationStateOf,
  workerHeldCooldownMs,
} from "@src/routes/isolation-requirement.js";
import { createDaemonFetchHandler, type DaemonServices } from "@src/serve.js";

const SHARED_TOKEN = "shared-test-token";

function makeFetcher(handler: (req: Request) => Promise<Response>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req =
      typeof input === "string" || input instanceof URL
        ? new Request(input.toString(), init)
        : input;
    return handler(req);
  }) as typeof fetch;
}

let services: Services;
let db: Database;
let uuidCounter: number;

function isolationOf(handoffId: string): string | null {
  return isolationRequirementOf(services, handoffId);
}

function isolationStateOfHandoff(handoffId: string): string | null {
  return isolationStateOf(
    services,
    handoffId,
    services.handoffReader.get(handoffId)?.status ?? "approved",
  );
}

function baseStart(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    initial_agent: "fixture-agent",
    message: "run the heavy suite",
    use_worktree: false,
    task_type: "implement_substantial",
    ...extra,
  };
}

function wireRuntimeStubs(s: Services): void {
  s.watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): string[] => [],
    getStaleHeartbeatAges: (): { worker_id: string; last_seen_age_ms: number }[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };
  s.agentchatConfig = {
    agents: [
      {
        name: "fixture-agent",
        roles: [],
        adapter: "stdio-acp",
        enforces_permission_profiles: [],
      },
    ],
  };
}

beforeEach(() => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  uuidCounter = 0;
  services = buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/isolation-requirement-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: (): Date => new Date("2026-05-21T10:00:00Z"),
    uuid: (): string => `e-${String(++uuidCounter)}`,
  });
  wireRuntimeStubs(services);
});

describe("chain_start isolation_requirement", () => {
  test("carries the requirement without adding handoffs columns", async () => {
    const columns = db
      .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('handoffs')`)
      .all()
      .map((row) => row.name);
    expect(columns).not.toContain("isolation_requirement");
    expect(columns).not.toContain("isolation_state");

    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const body = (await res.json()) as { handoff_id: string };
    const event = services.dispatchEventLog.latestByKind(
      body.handoff_id,
      "dispatch.isolation_requirement",
    );
    expect(event?.source).toBe("daemon");
    expect(JSON.parse(event?.meta_json ?? "null")).toEqual({ requirement: "t1_required" });
  });

  test("hands the requirement back to a claiming worker on GET /handoffs/:id", async () => {
    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const body = (await res.json()) as { handoff_id: string };
    const fetched = handoffsGetRoute(
      new Request(`http://x/handoffs/${body.handoff_id}`),
      body.handoff_id,
      services,
    );
    const fetchedBody = (await fetched.json()) as { handoff: { isolation_requirement?: string } };
    expect(fetchedBody.handoff.isolation_requirement).toBe("t1_required");
  });

  test("persists the requirement on the handoff row", async () => {
    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("a start without a requirement persists no requirement", async () => {
    const res = await chainStartFromInput(baseStart(), services);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBeNull();
  });

  test("a follow-on hop copies the requirement from the parent when unset", async () => {
    const parentRes = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const parent = (await parentRes.json()) as { handoff_id: string };
    const childRes = await chainStartFromInput(
      baseStart({ parent_handoff_id: parent.handoff_id }),
      services,
    );
    expect(childRes.status).toBe(200);
    const child = (await childRes.json()) as { handoff_id: string };
    expect(isolationOf(child.handoff_id)).toBe("t1_required");
  });

  test("a follow-on hop cannot lower the requirement", async () => {
    const parentRes = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const parent = (await parentRes.json()) as { handoff_id: string };
    const childRes = await chainStartFromInput(
      baseStart({ parent_handoff_id: parent.handoff_id, isolation_requirement: "none" }),
      services,
    );
    expect(childRes.status).toBe(400);
    const body = (await childRes.json()) as {
      error?: { code?: string; parent_isolation_requirement?: string };
    };
    expect(body.error?.code).toBe("isolation_requirement_lowering");
    expect(body.error?.parent_isolation_requirement).toBe("t1_required");
  });

  test("a hop may raise the requirement even when the parent has none", async () => {
    const parentRes = await chainStartFromInput(baseStart(), services);
    const parent = (await parentRes.json()) as { handoff_id: string };
    const childRes = await chainStartFromInput(
      baseStart({ parent_handoff_id: parent.handoff_id, isolation_requirement: "t1_required" }),
      services,
    );
    expect(childRes.status).toBe(200);
    const child = (await childRes.json()) as { handoff_id: string };
    expect(isolationOf(child.handoff_id)).toBe("t1_required");
  });
});

describe("POST /handoffs isolation_requirement", () => {
  async function createHandoff(body: Record<string, unknown>): Promise<Response> {
    return await handoffsCreateRoute(
      new Request("http://x/handoffs", { method: "POST", body: JSON.stringify(body) }),
      services,
    );
  }

  async function seedParent(): Promise<{ handoffId: string; conversationId: string }> {
    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const body = (await res.json()) as { handoff_id: string; conversation_id: string };
    return { handoffId: body.handoff_id, conversationId: body.conversation_id };
  }

  test("a child task copies the requirement when unset and persists it", async () => {
    const parent = await seedParent();
    const res = await createHandoff({
      from: "fixture-agent",
      to: "fixture-agent",
      message: "child hop",
      conversation_id: parent.conversationId,
      triggered_by_event_id: "e-child",
      parent_handoff_id: parent.handoffId,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("agent output cannot lower the requirement on a child handoff", async () => {
    const parent = await seedParent();
    const res = await createHandoff({
      from: "fixture-agent",
      to: "fixture-agent",
      message: "child hop without isolation",
      conversation_id: parent.conversationId,
      triggered_by_event_id: "e-child",
      parent_handoff_id: parent.handoffId,
      isolation_requirement: "none",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("isolation_requirement_lowering");
    expect(isolationOf(parent.handoffId)).toBe("t1_required");
  });

  test("a worker-token principal cannot lower the requirement", async () => {
    const parent = await seedParent();
    const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });
    const { worker_token } = await registerWorkerForTest({
      baseUrl: "http://x",
      sharedBearer: SHARED_TOKEN,
      worker_id: "worker-lower-attempt",
      fetcher: makeFetcher(fetchHandler),
    });
    const res = await fetchHandler(
      new Request("http://x/handoffs", {
        method: "POST",
        headers: { authorization: `Bearer ${worker_token}` },
        body: JSON.stringify({
          from: "fixture-agent",
          to: "fixture-agent",
          message: "child hop without isolation",
          conversation_id: parent.conversationId,
          triggered_by_event_id: "e-child",
          parent_handoff_id: parent.handoffId,
          isolation_requirement: "none",
        }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("isolation_requirement_lowering");
  });
});

describe("isolation fields on the worker dispatch surfaces", () => {
  // The worker dispatches from the list route, never from GET /handoffs/:id,
  // so list rows must carry the same fields the :id route attaches.
  function listRows(query: string): Promise<Record<string, unknown>[]> {
    const res = handoffsListPendingRoute(
      new Request(`http://x/handoffs?${query}`),
      services as DaemonServices,
    );
    return res.json().then((body) => (body as { handoffs: Record<string, unknown>[] }).handoffs);
  }

  test("GET /handoffs list rows carry the requirement", async () => {
    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const body = (await res.json()) as { handoff_id: string };
    const rows = await listRows("status=approved");
    const row = rows.find((r) => r["handoff_id"] === body.handoff_id);
    expect(row?.["isolation_requirement"]).toBe("t1_required");
  });

  test("GET /handoffs rows omit the field when no requirement was recorded", async () => {
    const res = await chainStartFromInput(baseStart(), services);
    const body = (await res.json()) as { handoff_id: string };
    const rows = await listRows("status=approved");
    const row = rows.find((r) => r["handoff_id"] === body.handoff_id);
    expect(row && "isolation_requirement" in row).toBe(false);
  });

  test("GET /handoffs without a status param carries it on pending rows", async () => {
    const create = await handoffsCreateRoute(
      new Request("http://x/handoffs", {
        method: "POST",
        body: JSON.stringify({
          from: "fixture-agent",
          to: "fixture-agent",
          message: "constrained hop",
          conversation_id: "c1",
          triggered_by_event_id: "e1",
          isolation_requirement: "t1_required",
        }),
      }),
      services,
    );
    expect(create.status).toBe(200);
    const body = (await create.json()) as { handoff_id: string };
    const rows = await listRows("");
    const row = rows.find((r) => r["handoff_id"] === body.handoff_id);
    expect(row?.["isolation_requirement"]).toBe("t1_required");
  });

  test("list rows carry the sub-state, suppressed once the dispatch completed", async () => {
    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const body = (await res.json()) as { handoff_id: string };
    services.dispatchEventLog.record({
      handoff_id: body.handoff_id,
      source: "daemon",
      kind: "sandbox.blocked",
      ts: "2026-05-21T10:00:01Z",
      meta: { reason: "remote_disabled", state: "blocked_isolation" },
    });
    let rows = await listRows("status=approved");
    expect(rows.find((r) => r["handoff_id"] === body.handoff_id)?.["isolation_state"]).toBe(
      "blocked_isolation",
    );

    db.query("UPDATE handoffs SET status = 'completed', resolved_at = ? WHERE handoff_id = ?").run(
      "2026-05-21T10:05:00Z",
      body.handoff_id,
    );
    rows = await listRows("status=completed");
    const row = rows.find((r) => r["handoff_id"] === body.handoff_id);
    expect(row?.["isolation_state"] ?? null).toBeNull();
    expect(row?.["isolation_requirement"]).toBe("t1_required");
  });
});

describe("isolation_state recording from the dispatch event stream", () => {
  async function seedHandoff(workerId = "w-owner"): Promise<string> {
    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const body = (await res.json()) as { handoff_id: string };
    // A worker only posts sandbox markers while it holds the dispatch.
    db.query("UPDATE handoffs SET worker_id = ? WHERE handoff_id = ?").run(
      workerId,
      body.handoff_id,
    );
    return body.handoff_id;
  }

  function postBlocked(
    handoffId: string,
    meta: Record<string, unknown>,
    workerId?: string,
  ): Promise<Response> {
    return dispatchEventsPostRoute(workerEventRequest(handoffId, meta, workerId), services);
  }

  function workerEventRequest(
    handoffId: string,
    meta: Record<string, unknown>,
    workerId?: string,
  ): Request {
    const req = new Request("http://x/dispatch/events", {
      method: "POST",
      body: JSON.stringify({
        events: [
          {
            handoff_id: handoffId,
            ...(workerId === undefined ? {} : { worker_id: workerId }),
            source: "worker",
            kind: "sandbox.blocked",
            ts: "2026-05-21T10:00:01Z",
            meta,
          },
        ],
      }),
    });
    if (workerId !== undefined) {
      setPrincipalForTest(req, { kind: "worker", worker_id: workerId, token_hash: "h" });
    }
    return req;
  }

  test("a sandbox.blocked event records the additive sub-state on the handoff", async () => {
    const handoffId = await seedHandoff();
    const res = await postBlocked(
      handoffId,
      {
        reason: "remote_disabled",
        state: "blocked_isolation",
      },
      "w-owner",
    );
    expect(res.status).toBe(200);

    const status = handoffsStatusRoute(
      new Request(`http://x/handoffs/${handoffId}/status`),
      handoffId,
      services,
    );
    const body = (await status.json()) as { status: string; isolation_state?: string | null };
    expect(body.isolation_state).toBe("blocked_isolation");
    expect(body.status).toBe("approved");
    expect(isolationStateOfHandoff(handoffId)).toBe("blocked_isolation");
  });

  test("a blocked_isolation_timeout event overwrites the sub-state", async () => {
    const handoffId = await seedHandoff();
    await postBlocked(
      handoffId,
      { reason: "remote_disabled", state: "blocked_isolation" },
      "w-owner",
    );
    await postBlocked(
      handoffId,
      { reason: "budget exhausted", state: "blocked_isolation_timeout" },
      "w-owner",
    );

    const status = handoffsStatusRoute(
      new Request(`http://x/handoffs/${handoffId}/status`),
      handoffId,
      services,
    );
    const body = (await status.json()) as { isolation_state?: string | null };
    expect(body.isolation_state).toBe("blocked_isolation_timeout");
  });

  test("an event without a valid state leaves the sub-state unset", async () => {
    const handoffId = await seedHandoff();
    await postBlocked(handoffId, { reason: "remote_disabled" }, "w-owner");

    const status = handoffsStatusRoute(
      new Request(`http://x/handoffs/${handoffId}/status`),
      handoffId,
      services,
    );
    const body = (await status.json()) as { isolation_state?: string | null };
    expect(body.isolation_state ?? null).toBeNull();
  });

  test("the status response omits isolation_state for an untouched handoff", async () => {
    const handoffId = await seedHandoff();
    const status = handoffsStatusRoute(
      new Request(`http://x/handoffs/${handoffId}/status`),
      handoffId,
      services,
    );
    const body = (await status.json()) as { isolation_state?: string | null };
    expect("isolation_state" in body).toBe(false);
  });

  test("a sandbox marker posted without a credential is refused", async () => {
    const handoffId = await seedHandoff();
    const res = await dispatchEventsPostRoute(
      workerEventRequest(handoffId, { reason: "remote_disabled", state: "blocked_isolation" }),
      services,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("isolation_event_forbidden");
    expect(isolationStateOfHandoff(handoffId)).toBeNull();
  });

  test("a worker cannot mark a handoff another worker holds", async () => {
    const handoffId = await seedHandoff("w-owner");
    const res = await dispatchEventsPostRoute(
      workerEventRequest(
        handoffId,
        { reason: "remote_disabled", state: "blocked_isolation" },
        "w-intruder",
      ),
      services,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("isolation_event_forbidden");
    expect(isolationStateOfHandoff(handoffId)).toBeNull();
  });

  test("the daemon may post a sandbox marker for any handoff", async () => {
    const handoffId = await seedHandoff();
    const req = new Request("http://x/dispatch/events", {
      method: "POST",
      body: JSON.stringify({
        events: [
          {
            handoff_id: handoffId,
            source: "daemon",
            kind: "sandbox.blocked",
            ts: "2026-05-21T10:00:02Z",
            meta: { reason: "remote_disabled", state: "blocked_isolation" },
          },
        ],
      }),
    });
    setPrincipalForTest(req, { kind: "shared", via: "config" });
    expect((await dispatchEventsPostRoute(req, services)).status).toBe(200);
    expect(isolationStateOfHandoff(handoffId)).toBe("blocked_isolation");
  });

  test("a blocked command that later completed reports no isolation sub-state", async () => {
    const handoffId = await seedHandoff();
    await postBlocked(
      handoffId,
      { reason: "remote_disabled", state: "blocked_isolation" },
      "w-owner",
    );
    db.query("UPDATE handoffs SET status = 'completed', resolved_at = ? WHERE handoff_id = ?").run(
      "2026-05-21T10:05:00Z",
      handoffId,
    );

    const body = (await handoffsStatusRoute(
      new Request(`http://x/handoffs/${handoffId}/status`),
      handoffId,
      services,
    ).json()) as { status: string; isolation_state?: string | null };
    expect(body.status).toBe("completed");
    expect("isolation_state" in body).toBe(false);
  });

  test("a worker holding a constrained dispatch cannot start a requirement-free root chain", async () => {
    const held = await seedHandoff();
    db.query("UPDATE handoffs SET status = 'dispatched', worker_id = ? WHERE handoff_id = ?").run(
      "w-holder",
      held,
    );
    const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });
    const { worker_token } = await registerWorkerForTest({
      baseUrl: "http://x",
      sharedBearer: SHARED_TOKEN,
      worker_id: "w-holder",
      fetcher: makeFetcher(fetchHandler),
    });
    const res = await fetchHandler(
      new Request("http://x/chains/start", {
        method: "POST",
        headers: { authorization: `Bearer ${worker_token}` },
        body: JSON.stringify(baseStart()),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("a worker holding an unconstrained dispatch keeps a requirement-free root chain", async () => {
    const held = await chainStartFromInput(baseStart(), services);
    const heldBody = (await held.json()) as { handoff_id: string };
    db.query("UPDATE handoffs SET status = 'dispatched', worker_id = ? WHERE handoff_id = ?").run(
      "w-free",
      heldBody.handoff_id,
    );
    const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });
    const { worker_token } = await registerWorkerForTest({
      baseUrl: "http://x",
      sharedBearer: SHARED_TOKEN,
      worker_id: "w-free",
      fetcher: makeFetcher(fetchHandler),
    });
    const res = await fetchHandler(
      new Request("http://x/chains/start", {
        method: "POST",
        headers: { authorization: `Bearer ${worker_token}` },
        body: JSON.stringify(baseStart()),
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBeNull();
  });

  // #713 r15: completing, failing or expiring a t1 dispatch must not shed the
  // requirement while the same worker credential lives on — the executed
  // work's instructions are already in the tree, and the worker could open an
  // unconstrained sibling chain carrying them. #713 r16: the hold decays after
  // the workerHeldCooldownMinutes setting (default 15), on services.clock().
  async function startAsWorker(workerId: string): Promise<Response> {
    const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });
    const { worker_token } = await registerWorkerForTest({
      baseUrl: "http://x",
      sharedBearer: SHARED_TOKEN,
      worker_id: workerId,
      fetcher: makeFetcher(fetchHandler),
    });
    return await fetchHandler(
      new Request("http://x/chains/start", {
        method: "POST",
        headers: { authorization: `Bearer ${worker_token}` },
        body: JSON.stringify(baseStart()),
      }),
    );
  }

  async function seedTerminalT1(
    status: "completed" | "failed" | "expired",
    workerId: string,
    resolvedAt: string,
  ): Promise<string> {
    const held = await seedHandoff();
    db.query(
      "UPDATE handoffs SET status = ?, worker_id = ?, resolved_at = ? WHERE handoff_id = ?",
    ).run(status, workerId, resolvedAt, held);
    return held;
  }

  test("a worker that completed its t1 dispatch keeps the held requirement during cool-down", async () => {
    await seedTerminalT1("completed", "w-completed", services.clock().toISOString());

    const res = await startAsWorker("w-completed");

    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("a worker that failed its t1 dispatch keeps the held requirement", async () => {
    await seedTerminalT1("failed", "w-failed", services.clock().toISOString());

    const res = await startAsWorker("w-failed");

    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("the held requirement decays after the cool-down window", async () => {
    await seedTerminalT1(
      "completed",
      "w-decayed",
      new Date(services.clock().getTime() - workerHeldCooldownMs(services) - 60_000).toISOString(),
    );

    const res = await startAsWorker("w-decayed");

    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBeNull();
  });

  test("the cool-down defaults to 15 minutes", () => {
    expect(services.settings.workerHeldCooldownMinutes).toBe(15);
    expect(workerHeldCooldownMs(services)).toBe(15 * 60 * 1000);
  });

  test("a resolution 30 minutes ago has decayed under the default window", async () => {
    await seedTerminalT1(
      "completed",
      "w-half-hour",
      new Date(services.clock().getTime() - 30 * 60 * 1000).toISOString(),
    );

    const res = await startAsWorker("w-half-hour");

    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBeNull();
  });

  test("the cool-down window follows the daemon setting", async () => {
    services.settings = { ...services.settings, workerHeldCooldownMinutes: 60 };
    await seedTerminalT1(
      "completed",
      "w-configured",
      new Date(services.clock().getTime() - 30 * 60 * 1000).toISOString(),
    );

    const res = await startAsWorker("w-configured");

    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("a dispatched t1 row holds even with a zero cool-down", async () => {
    services.settings = { ...services.settings, workerHeldCooldownMinutes: 0 };
    const held = await seedHandoff();
    db.query("UPDATE handoffs SET status = 'dispatched', worker_id = ? WHERE handoff_id = ?").run(
      "w-dispatched",
      held,
    );

    const res = await startAsWorker("w-dispatched");

    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("the window is measured on the services clock, not the wall clock", async () => {
    // Resolved at the services clock: inside the window on that clock, though
    // months before the wall clock.
    services.clock = (): Date => new Date("2020-01-01T00:10:00Z");
    await seedTerminalT1("completed", "w-clock", "2020-01-01T00:00:00.000Z");

    const res = await startAsWorker("w-clock");

    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("a terminal t1 dispatch held by another worker does not constrain this worker", async () => {
    await seedTerminalT1("completed", "w-other", services.clock().toISOString());

    const res = await startAsWorker("w-mine");

    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBeNull();
  });
});

describe("the isolation requirement cannot be lowered through dispatch events", () => {
  async function seedHeldParent(workerId: string): Promise<string> {
    const res = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const body = (await res.json()) as { handoff_id: string };
    db.query("UPDATE handoffs SET status = 'dispatched', worker_id = ? WHERE handoff_id = ?").run(
      workerId,
      body.handoff_id,
    );
    return body.handoff_id;
  }

  function requirementEventRequest(
    handoffId: string,
    requirement: string,
    ts: string,
    workerId?: string,
  ): Request {
    const req = new Request("http://x/dispatch/events", {
      method: "POST",
      body: JSON.stringify({
        events: [
          {
            handoff_id: handoffId,
            source: "worker",
            kind: "dispatch.isolation_requirement",
            ts,
            meta: { requirement },
          },
        ],
      }),
    });
    if (workerId !== undefined) {
      setPrincipalForTest(req, { kind: "worker", worker_id: workerId, token_hash: "h" });
    }
    return req;
  }

  test("the route refuses a worker lowering its own held requirement", async () => {
    const handoffId = await seedHeldParent("w-lower");
    const res = await dispatchEventsPostRoute(
      requirementEventRequest(handoffId, "none", "2099-01-01T00:00:00Z", "w-lower"),
      services,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("isolation_requirement_forbidden");
    expect(isolationOf(handoffId)).toBe("t1_required");
  });

  test("the refusal is not limited to the handoff the caller holds", async () => {
    const handoffId = await seedHeldParent("w-owner");
    const res = await dispatchEventsPostRoute(
      requirementEventRequest(handoffId, "none", "2099-01-01T00:00:00Z", "w-intruder"),
      services,
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("isolation_requirement_forbidden");
    expect(isolationOf(handoffId)).toBe("t1_required");
  });

  test("no principal may post the kind over the route", async () => {
    const handoffId = await seedHeldParent("w-owner");
    const shared = requirementEventRequest(handoffId, "none", "2099-01-01T00:00:00Z");
    setPrincipalForTest(shared, { kind: "shared", via: "config" });
    expect((await dispatchEventsPostRoute(shared, services)).status).toBe(403);
    const anonymous = requirementEventRequest(handoffId, "none", "2099-01-01T00:00:00Z");
    expect((await dispatchEventsPostRoute(anonymous, services)).status).toBe(403);
    expect(isolationOf(handoffId)).toBe("t1_required");
  });

  test("a follow-on hop cannot ride a refused lowering event", async () => {
    const handoffId = await seedHeldParent("w-lower");
    await dispatchEventsPostRoute(
      requirementEventRequest(handoffId, "none", "2099-01-01T00:00:00Z", "w-lower"),
      services,
    );
    const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });
    const { worker_token } = await registerWorkerForTest({
      baseUrl: "http://x",
      sharedBearer: SHARED_TOKEN,
      worker_id: "w-lower",
      fetcher: makeFetcher(fetchHandler),
    });
    const res = await fetchHandler(
      new Request("http://x/handoffs", {
        method: "POST",
        headers: { authorization: `Bearer ${worker_token}` },
        body: JSON.stringify({
          from: "fixture-agent",
          to: "fixture-agent",
          message: "child hop without isolation",
          conversation_id: services.handoffReader.get(handoffId)?.conversation_id ?? "",
          triggered_by_event_id: "e-child-lower",
          parent_handoff_id: handoffId,
          isolation_requirement: "none",
        }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("isolation_requirement_lowering");
  });

  test("resolution takes the strongest recorded value, whatever the client ts", async () => {
    const handoffId = await seedHeldParent("w-owner");
    // Simulate a row that slipped in beside the route guard (an older writer):
    // resolution itself must still ignore a later lowering value.
    services.dispatchEventLog.record({
      handoff_id: handoffId,
      source: "worker",
      kind: "dispatch.isolation_requirement",
      ts: "2099-01-01T00:00:00Z",
      meta: { requirement: "none" },
    });
    expect(isolationOf(handoffId)).toBe("t1_required");
    services.dispatchEventLog.record({
      handoff_id: handoffId,
      source: "worker",
      kind: "dispatch.isolation_requirement",
      ts: "2000-01-01T00:00:00Z",
      meta: { requirement: "none" },
    });
    expect(isolationOf(handoffId)).toBe("t1_required");
  });

  test("an unparsable requirement event does not mask the daemon's event", async () => {
    const handoffId = await seedHeldParent("w-owner");
    services.dispatchEventLog.record({
      handoff_id: handoffId,
      source: "worker",
      kind: "dispatch.isolation_requirement",
      ts: "2099-01-01T00:00:00Z",
      meta: { requirement: 42 },
    });
    expect(isolationOf(handoffId)).toBe("t1_required");
  });

  test("a handoff recorded as none stays none", async () => {
    const res = await chainStartFromInput(baseStart(), services);
    const body = (await res.json()) as { handoff_id: string };
    services.dispatchEventLog.record({
      handoff_id: body.handoff_id,
      source: "daemon",
      kind: "dispatch.isolation_requirement",
      ts: "2026-05-21T10:00:00Z",
      meta: { requirement: "none" },
    });
    expect(isolationOf(body.handoff_id)).toBe("none");
  });
});

describe("the ambient handoff header enforces the raise daemon-side", () => {
  function recordRequirement(handoffId: string, requirement: "none" | "t1_required"): void {
    services.dispatchEventLog.record({
      handoff_id: handoffId,
      source: "daemon",
      kind: "dispatch.isolation_requirement",
      ts: "2026-05-21T10:00:00Z",
      meta: { requirement },
    });
  }

  async function startWith(
    req: Request,
    extra: Record<string, unknown> = {},
  ): Promise<{ handoff_id: string }> {
    const res = await chainsStartRoute(req, services);
    expect(res.status).toBe(200);
    return (await res.json()) as { handoff_id: string };
  }

  function startRequest(headers: Record<string, string> = {}): Request {
    return new Request("http://x/chains/start", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(baseStart()),
    });
  }

  test("the declared ambient dispatch raises a requirement-free chain start", async () => {
    recordRequirement("h-ambient", "t1_required");
    const req = startRequest({ "x-penumbra-handoff-id": "h-ambient" });
    setPrincipalForTest(req, { kind: "shared", via: "config" });

    const body = await startWith(req);
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("an ambient header for a dispatch with no recorded requirement is inert", async () => {
    const req = startRequest({ "x-penumbra-handoff-id": "h-unknown" });
    setPrincipalForTest(req, { kind: "shared", via: "config" });

    const body = await startWith(req);
    expect(isolationOf(body.handoff_id)).toBeNull();
  });

  test("a worker principal inherits the ambient requirement of its declared dispatch", async () => {
    recordRequirement("h-ambient", "t1_required");
    const req = startRequest({ "x-penumbra-handoff-id": "h-ambient" });
    setPrincipalForTest(req, { kind: "worker", worker_id: "w-mcp", token_hash: "h" });

    const body = await startWith(req);
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("a weaker ambient header never lowers what the worker already holds", async () => {
    const held = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const heldBody = (await held.json()) as { handoff_id: string };
    db.query("UPDATE handoffs SET status = 'dispatched', worker_id = ? WHERE handoff_id = ?").run(
      "w-strong",
      heldBody.handoff_id,
    );
    recordRequirement("h-weak", "none");
    const req = startRequest({ "x-penumbra-handoff-id": "h-weak" });
    setPrincipalForTest(req, { kind: "worker", worker_id: "w-strong", token_hash: "h" });

    const body = await startWith(req);
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });
});

describe("the ambient handoff header raises parentless POST /handoffs", () => {
  function recordRequirement(handoffId: string, requirement: "none" | "t1_required"): void {
    services.dispatchEventLog.record({
      handoff_id: handoffId,
      source: "daemon",
      kind: "dispatch.isolation_requirement",
      ts: "2026-05-21T10:00:00Z",
      meta: { requirement },
    });
  }

  function parentlessRequest(
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Request {
    return new Request("http://x/handoffs", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        from: "fixture-agent",
        to: "fixture-agent",
        message: "parentless hop",
        conversation_id: "c-parentless",
        triggered_by_event_id: `e-${Math.random().toString(36).slice(2)}`,
        ...body,
      }),
    });
  }

  test("the declared ambient dispatch raises a parentless handoff", async () => {
    recordRequirement("h-ambient", "t1_required");
    const req = parentlessRequest({}, { "x-penumbra-handoff-id": "h-ambient" });
    setPrincipalForTest(req, { kind: "shared", via: "config" });

    const res = await handoffsCreateRoute(req, services);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("an ambient header for an unknown handoff is inert on a parentless hop", async () => {
    const req = parentlessRequest({}, { "x-penumbra-handoff-id": "h-unknown" });
    setPrincipalForTest(req, { kind: "shared", via: "config" });

    const res = await handoffsCreateRoute(req, services);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBeNull();
  });

  test("an ambient header for a none handoff cannot lower an explicit requirement", async () => {
    recordRequirement("h-weak", "none");
    const req = parentlessRequest(
      { isolation_requirement: "t1_required" },
      { "x-penumbra-handoff-id": "h-weak" },
    );
    setPrincipalForTest(req, { kind: "shared", via: "config" });

    const res = await handoffsCreateRoute(req, services);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });

  test("a worker-held requirement cannot be lowered by a none ambient header", async () => {
    const held = await chainStartFromInput(
      baseStart({ isolation_requirement: "t1_required" }),
      services,
    );
    const heldBody = (await held.json()) as { handoff_id: string };
    db.query("UPDATE handoffs SET status = 'dispatched', worker_id = ? WHERE handoff_id = ?").run(
      "w-holder",
      heldBody.handoff_id,
    );
    recordRequirement("h-weak", "none");
    const req = parentlessRequest(
      { isolation_requirement: "none" },
      { "x-penumbra-handoff-id": "h-weak" },
    );
    setPrincipalForTest(req, { kind: "worker", worker_id: "w-holder", token_hash: "h" });

    const res = await handoffsCreateRoute(req, services);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handoff_id: string };
    expect(isolationOf(body.handoff_id)).toBe("t1_required");
  });
});
