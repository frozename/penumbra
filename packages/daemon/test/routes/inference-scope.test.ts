import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { setPrincipalForTest } from "@src/auth.js";
import { chainsStartRoute, chainStartFromInput } from "@src/routes/chains.js";
import { dispatchEventsPostRoute } from "@src/routes/dispatch-events.js";
import { handoffsCreateRoute, handoffsGetRoute } from "@src/routes/handoffs.js";
import { inferenceScopeOf, recordInferenceScope } from "@src/routes/inference-scope.js";
import { DISPATCH_EVENTS_NON_PRUNED_KINDS } from "@src/workers/dispatch-events-retention.js";

type SeatConfig = NonNullable<NonNullable<Services["agentchatConfig"]>["agents"]>[number];

// The cloud seats come first so that any routing which ignores the scope picks one.
const SEATS: SeatConfig[] = [
  {
    name: "cloud-exec",
    roles: ["executor"],
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    subscription_provider: "anthropic",
  },
  { name: "paid-exec", roles: ["executor"], adapter: "stdio-acp", api_provider: "openai" },
  { name: "local-exec", roles: ["executor"], adapter: "stdio-acp", api_provider: "local" },
  { name: "local-other", roles: ["executor"], adapter: "stdio-acp", api_provider: "local" },
  {
    name: "cloud-planner",
    roles: ["planner"],
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    subscription_provider: "anthropic",
  },
];

let services: Services;
let uuidCounter: number;

function configureSeats(s: Services, seats: SeatConfig[]): void {
  s.agentchatConfig = { agents: seats };
  s.agentRegistry = seats.map((seat) => seat.name);
  s.agentRouting = {
    agents: seats.map((seat) => ({
      name: seat.name,
      roles: seat.roles,
      ...(seat.adapter === undefined ? {} : { adapter: seat.adapter }),
      ...(seat.api_provider === undefined ? {} : { api_provider: seat.api_provider }),
      ...(seat.pricing_mode === undefined ? {} : { pricing_mode: seat.pricing_mode }),
      ...(seat.subscription_provider === undefined
        ? {}
        : { subscription_provider: seat.subscription_provider }),
    })),
    default_roles: {},
  };
}

beforeEach(() => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  uuidCounter = 0;
  services = buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/inference-scope-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: (): Date => new Date("2026-05-21T10:00:00Z"),
    uuid: (): string => `e-${String(++uuidCounter)}`,
  });
  services.watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): string[] => [],
    getStaleHeartbeatAges: (): { worker_id: string; last_seen_age_ms: number }[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };
  configureSeats(services, SEATS);
});

function start(extra: Record<string, unknown>): Promise<Response> {
  return chainStartFromInput(
    { message: "implement the change", use_worktree: false, ...extra },
    services,
  );
}

async function startedHandoff(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  return ((await res.json()) as { handoff_id: string }).handoff_id;
}

function toAgent(handoffId: string): string | undefined {
  return services.handoffReader.get(handoffId)?.to_agent;
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

function handoffCount(): number {
  return services.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM handoffs`).get()?.n ?? 0;
}

function hopRequest(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  return new Request("http://daemon.test/handoffs", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      from: "local-exec",
      message: "next hop",
      triggered_by_event_id: "evt-hop",
      ...body,
    }),
  });
}

describe("POST /chains/start inference_scope", () => {
  test("a local_only start records the scope as a creation-time daemon event", async () => {
    const id = await startedHandoff(
      await start({ initial_agent: "executor", inference_scope: "local_only" }),
    );
    const event = services.dispatchEventLog.latestByKind(id, "dispatch.inference_scope");
    expect(event?.source).toBe("daemon");
    expect(JSON.parse(event?.meta_json ?? "null")).toEqual({ scope: "local_only" });
    expect(inferenceScopeOf(services, id)).toBe("local_only");
  });

  test("an absent or unrestricted scope records nothing", async () => {
    const absent = await startedHandoff(await start({ initial_agent: "agent:cloud-exec" }));
    const unrestricted = await startedHandoff(
      await start({ initial_agent: "agent:cloud-exec", inference_scope: "unrestricted" }),
    );
    for (const id of [absent, unrestricted]) {
      expect(services.dispatchEventLog.latestByKind(id, "dispatch.inference_scope")).toBeNull();
      expect(inferenceScopeOf(services, id)).toBeNull();
    }
  });

  test("role routing of a local_only start considers only local seats", async () => {
    for (let i = 0; i < 4; i += 1) {
      const id = await startedHandoff(
        await start({ initial_agent: "executor", inference_scope: "local_only" }),
      );
      expect(["local-exec", "local-other"]).toContain(toAgent(id) ?? "");
    }
  });

  test("an exact seat that is not local is refused 422 inference_scope_refused", async () => {
    for (const initial_agent of ["agent:cloud-exec", "paid-exec", "@cloud-exec"]) {
      const res = await start({ initial_agent, inference_scope: "local_only" });
      expect(res.status).toBe(422);
      expect(await errorCode(res)).toBe("inference_scope_refused");
    }
    expect(handoffCount()).toBe(0);
  });

  test("an exact local seat is accepted", async () => {
    const id = await startedHandoff(
      await start({ initial_agent: "agent:local-other", inference_scope: "local_only" }),
    );
    expect(toAgent(id)).toBe("local-other");
  });

  test("a role with no local seat fails 503 no_local_seat and routes nowhere else", async () => {
    const res = await start({ initial_agent: "planner", inference_scope: "local_only" });
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("no_local_seat");
    expect(handoffCount()).toBe(0);
  });

  test("a child of a local_only parent inherits the scope and routes only to local seats", async () => {
    const parent = await startedHandoff(
      await start({ initial_agent: "executor", inference_scope: "local_only" }),
    );
    const child = await startedHandoff(
      await start({ initial_agent: "executor", parent_handoff_id: parent }),
    );
    expect(inferenceScopeOf(services, child)).toBe("local_only");
    expect(["local-exec", "local-other"]).toContain(toAgent(child) ?? "");
    const refused = await start({ initial_agent: "agent:cloud-exec", parent_handoff_id: parent });
    expect(refused.status).toBe(422);
    expect(await errorCode(refused)).toBe("inference_scope_refused");
  });

  test("a child cannot lower a local_only parent: 400 inference_scope_lowering", async () => {
    const parent = await startedHandoff(
      await start({ initial_agent: "executor", inference_scope: "local_only" }),
    );
    const res = await start({
      initial_agent: "executor",
      parent_handoff_id: parent,
      inference_scope: "unrestricted",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: { code: string; parent_handoff_id: string | null };
    };
    expect(body.error.code).toBe("inference_scope_lowering");
    expect(body.error.parent_handoff_id).toBe(parent);
  });

  test("a start into a conversation holding a local_only dispatch inherits the scope", async () => {
    const first = await startedHandoff(
      await start({
        initial_agent: "executor",
        inference_scope: "local_only",
        conversation_id: "conv-local",
      }),
    );
    expect(first).not.toBe("");
    const joined = await start({
      initial_agent: "agent:cloud-exec",
      conversation_id: "conv-local",
    });
    expect(joined.status).toBe(422);
    expect(await errorCode(joined)).toBe("inference_scope_refused");
    const local = await startedHandoff(
      await start({ initial_agent: "executor", conversation_id: "conv-local" }),
    );
    expect(inferenceScopeOf(services, local)).toBe("local_only");
  });

  test("a starter inside a local_only dispatch raises a root start to local_only", async () => {
    recordInferenceScope(services, "ambient-dispatch", "local_only", "2026-05-21T10:00:00Z");
    const req = new Request("http://daemon.test/chains/start", {
      method: "POST",
      headers: { "content-type": "application/json", "x-penumbra-handoff-id": "ambient-dispatch" },
      body: JSON.stringify({
        initial_agent: "agent:cloud-exec",
        message: "escape attempt",
        use_worktree: false,
      }),
    });
    setPrincipalForTest(req, { kind: "shared", via: "config" });
    const res = await chainsStartRoute(req, services);
    expect(res.status).toBe(422);
    expect(await errorCode(res)).toBe("inference_scope_refused");
  });

  test("a starter inside a local_only dispatch cannot lower its start: 400 inference_scope_lowering", async () => {
    recordInferenceScope(services, "ambient-dispatch", "local_only", "2026-05-21T10:00:00Z");
    const req = new Request("http://daemon.test/chains/start", {
      method: "POST",
      headers: { "content-type": "application/json", "x-penumbra-handoff-id": "ambient-dispatch" },
      body: JSON.stringify({
        initial_agent: "agent:cloud-exec",
        message: "escape attempt",
        use_worktree: false,
        inference_scope: "unrestricted",
      }),
    });
    setPrincipalForTest(req, { kind: "shared", via: "config" });
    const before = handoffCount();
    const res = await chainsStartRoute(req, services);
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: { code: string; parent_handoff_id: string | null };
    };
    expect(body.error.code).toBe("inference_scope_lowering");
    expect(body.error.parent_handoff_id).toBe("ambient-dispatch");
    expect(handoffCount()).toBe(before);
  });

  test("GET /handoffs/:id hands the scope to the claiming worker", async () => {
    const id = await startedHandoff(
      await start({ initial_agent: "executor", inference_scope: "local_only" }),
    );
    const res = handoffsGetRoute(new Request(`http://x/handoffs/${id}`), id, services);
    const body = (await res.json()) as { handoff: { inference_scope?: string } };
    expect(body.handoff.inference_scope).toBe("local_only");
    const plain = await startedHandoff(await start({ initial_agent: "agent:cloud-exec" }));
    const plainRes = handoffsGetRoute(new Request(`http://x/handoffs/${plain}`), plain, services);
    const plainBody = (await plainRes.json()) as { handoff: Record<string, unknown> };
    expect("inference_scope" in plainBody.handoff).toBe(false);
  });
});

describe("POST /handoffs (chain hop) inference_scope", () => {
  async function localParent(): Promise<string> {
    return await startedHandoff(
      await start({
        initial_agent: "executor",
        inference_scope: "local_only",
        conversation_id: "conv-hop",
      }),
    );
  }

  test("a hop of a local_only chain inherits the scope and role-routes only to local seats", async () => {
    const parent = await localParent();
    const res = await handoffsCreateRoute(
      hopRequest({
        to: "executor",
        to_role: "executor",
        conversation_id: "conv-hop",
        parent_handoff_id: parent,
      }),
      services,
    );
    expect(res.status).toBe(200);
    const hop = ((await res.json()) as { handoff_id: string }).handoff_id;
    expect(inferenceScopeOf(services, hop)).toBe("local_only");
    expect(["local-exec", "local-other"]).toContain(toAgent(hop) ?? "");
  });

  test("a hop to an exact non-local seat is refused 422 inference_scope_refused", async () => {
    const parent = await localParent();
    const res = await handoffsCreateRoute(
      hopRequest({ to: "cloud-exec", conversation_id: "conv-hop", parent_handoff_id: parent }),
      services,
    );
    expect(res.status).toBe(422);
    expect(await errorCode(res)).toBe("inference_scope_refused");
  });

  test("a hop to a role with no local seat fails 503 no_local_seat", async () => {
    const parent = await localParent();
    const res = await handoffsCreateRoute(
      hopRequest({
        to: "planner",
        to_role: "planner",
        conversation_id: "conv-hop",
        parent_handoff_id: parent,
      }),
      services,
    );
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("no_local_seat");
  });

  test("a hop body cannot lower the scope: 400 inference_scope_lowering", async () => {
    const parent = await localParent();
    const res = await handoffsCreateRoute(
      hopRequest({
        to: "local-exec",
        conversation_id: "conv-hop",
        parent_handoff_id: parent,
        inference_scope: "unrestricted",
      }),
      services,
    );
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("inference_scope_lowering");
  });
});

describe("the inference scope event is daemon-only and durable", () => {
  test("POST /dispatch-events refuses the kind from every principal", async () => {
    const req = new Request("http://daemon.test/dispatch-events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        events: [
          {
            handoff_id: "h-forged",
            worker_id: "w",
            source: "worker",
            kind: "dispatch.inference_scope",
            ts: "2026-05-21T10:00:00Z",
            meta: { scope: "unrestricted" },
          },
        ],
      }),
    });
    setPrincipalForTest(req, { kind: "shared", via: "config" });
    const res = await dispatchEventsPostRoute(req, services);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("inference_scope_forbidden");
  });

  test("retention never prunes the scope event", () => {
    expect(DISPATCH_EVENTS_NON_PRUNED_KINDS).toContain("dispatch.inference_scope");
  });

  test("the strictest recorded event wins over a later unrestricted one", () => {
    recordInferenceScope(services, "h-twice", "local_only", "2026-05-21T10:00:00Z");
    services.dispatchEventLog.record({
      handoff_id: "h-twice",
      source: "daemon",
      kind: "dispatch.inference_scope",
      ts: "2026-05-21T11:00:00Z",
      meta: { scope: "unrestricted" },
    });
    expect(inferenceScopeOf(services, "h-twice")).toBe("local_only");
  });

  test("the strictest recorded event wins over an earlier unrestricted one", () => {
    services.dispatchEventLog.record({
      handoff_id: "h-reversed",
      source: "daemon",
      kind: "dispatch.inference_scope",
      ts: "2026-05-21T09:00:00Z",
      meta: { scope: "unrestricted" },
    });
    recordInferenceScope(services, "h-reversed", "local_only", "2026-05-21T10:00:00Z");
    expect(inferenceScopeOf(services, "h-reversed")).toBe("local_only");
  });
});
