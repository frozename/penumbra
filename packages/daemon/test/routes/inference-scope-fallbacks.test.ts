import {
  AgentPerformanceWriter,
  buildServices,
  loadSqliteVec,
  migrate,
  type Services,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";

import { chainStartInternal } from "@src/routes/chains.js";
import { recordInferenceScope } from "@src/routes/inference-scope.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // Optional Homebrew SQLite is unavailable in some CI images.
  }
}

type SeatConfig = NonNullable<NonNullable<Services["agentchatConfig"]>["agents"]>[number];

const NOW = new Date("2026-05-08T01:00:00Z");

beforeAll(() => {
  delete process.env.PENUMBRA_DAEMON_REQUIRE_EXPLICIT_PROJECT_ID;
});
beforeEach(() => setSystemTime(NOW));
afterEach(() => setSystemTime());

const LOCAL_MAESTRO: SeatConfig = { name: "local-maestro", roles: [], api_provider: "local" };
// A local seat that can still be pressure-capped: its subscription window is
// what the cap reads, while api_provider makes its pricing_kind local.
const LOCAL_SUB: SeatConfig = {
  name: "local-sub",
  roles: [],
  api_provider: "local",
  pricing_mode: "subscription",
  subscription_provider: "localpool",
};
const LOCAL_SPARE: SeatConfig = { name: "local-spare", roles: [], api_provider: "local" };
const CLOUD: SeatConfig = {
  name: "cloud-coder",
  roles: [],
  pricing_mode: "subscription",
  subscription_provider: "google",
};

function servicesWith(seats: SeatConfig[], pressured = false): Services {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  let n = 0;
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/inference-scope-fallbacks-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date(NOW),
    uuid: () => `id-${String(++n)}`,
    agentRegistry: seats.map((seat) => seat.name),
    worktreeRootDir: "/tmp/penumbra-inference-scope-fallbacks-worktrees",
    mainRepoDir: "/tmp/penumbra-inference-scope-fallbacks-main",
    providerQuotas: pressured
      ? [{ provider: "localpool", pressure_caps: { five_hour: { warn: null, refuse: 95 } } }]
      : [],
  });
  services.watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): string[] => [],
    getStaleHeartbeatAges: (): { worker_id: string; last_seen_age_ms: number }[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };
  services.agentchatConfig = { agents: seats };
  return services;
}

function seedLocalOnlyParent(services: Services, handoffId: string): void {
  services.handoffWriter.createApproved({
    handoff_id: handoffId,
    ts: NOW.toISOString(),
    project_id: null,
    conversation_id: `conv-${handoffId}`,
    from: "user",
    to: LOCAL_MAESTRO.name,
    to_role: null,
    message: "parent dispatch",
    triggered_by_event_id: null,
    resolved_by: "test",
    resolved_at: NOW.toISOString(),
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
    branch_base: null,
  });
  recordInferenceScope(services, handoffId, "local_only", NOW.toISOString());
}

function recordClassifierDecline(services: Services, handoffId: string): void {
  services.dispatchEventLog.record({
    handoff_id: handoffId,
    worker_id: "worker-1",
    source: "worker",
    kind: "dispatch.end",
    ts: NOW.toISOString(),
    meta: { status: "error", classifier_declined: true, decline_reason: "provider_safety_refusal" },
  });
}

// The non-local seat ranks first, so a fallback that ignored the scope picks it.
function seedRanking(services: Services, agents: { name: string; latency_ms: number }[]): void {
  for (const agent of agents) {
    new AgentPerformanceWriter(services.db).upsert({
      performance_id: `perf-${agent.name}`,
      ts: "2026-05-07T00:00:00.000Z",
      handoff_id: `handoff-${agent.name}`,
      conversation_id: "conv-ranking",
      project_id: null,
      agent_name: agent.name,
      task_type: "implement_substantial",
      outcome: "merged",
      rounds: 1,
      smoke_pass: "y",
      reviewer_findings: null,
      maestro_score: 5,
      cost_usd: null,
      tokens_used: null,
      latency_ms: agent.latency_ms,
      source: "manual_seed",
      notes: null,
      metadata_json: "{}",
    });
  }
}

function capLocalPool(services: Services): void {
  services.t0Writer.write({
    event_id: "snap-localpool",
    ts: "2026-05-08T00:50:00Z",
    ingest_ts: "2026-05-08T00:50:00Z",
    source: "agentchat",
    source_detail: "inference-scope-test",
    project_id: null,
    user_id: "local-user",
    machine_id: services.machineId.get(),
    session_id: null,
    event_type: "rate-limit-snapshot",
    lane: "cli-subscription",
    provider: "localpool",
    model: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    latency_ms: null,
    request_id: null,
    payload_json: {
      window_label: "five_hour",
      used_pct: 99,
      resets_at: null,
      source_kind: "statusline",
    },
    payload_summary: null,
    origin: null,
  });
  services.subscriptionPressureCache.refresh();
}

function startChild(services: Services, initialAgent: string, parent: string): Promise<Response> {
  return chainStartInternal(
    {
      initial_agent: initialAgent,
      message: "spawn child",
      parent_handoff_id: parent,
      task_type: "implement_substantial",
    },
    services,
  );
}

async function routedTo(services: Services, res: Response): Promise<string | undefined> {
  expect(res.status).toBe(200);
  const { handoff_id } = (await res.json()) as { handoff_id: string };
  return services.handoffReader.get(handoff_id)?.to_agent;
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

test("a classifier-decline fallback of a local_only chain never selects a non-local seat", async () => {
  const services = servicesWith([LOCAL_MAESTRO, LOCAL_SUB, CLOUD, LOCAL_SPARE]);
  seedLocalOnlyParent(services, "h-declined");
  recordClassifierDecline(services, "h-declined");
  seedRanking(services, [
    { name: CLOUD.name, latency_ms: 800 },
    { name: LOCAL_SPARE.name, latency_ms: 1200 },
  ]);
  expect(await routedTo(services, await startChild(services, LOCAL_SUB.name, "h-declined"))).toBe(
    LOCAL_SPARE.name,
  );
});

test("a classifier-decline fallback of a local_only chain with no local candidate fails no_local_seat", async () => {
  const services = servicesWith([LOCAL_MAESTRO, LOCAL_SUB, CLOUD]);
  seedLocalOnlyParent(services, "h-declined");
  recordClassifierDecline(services, "h-declined");
  seedRanking(services, [{ name: CLOUD.name, latency_ms: 800 }]);
  const res = await startChild(services, LOCAL_SUB.name, "h-declined");
  expect(res.status).toBe(503);
  expect(await errorCode(res)).toBe("no_local_seat");
});

test("a sub-dispatch pressure fallback of a local_only chain never selects a non-local seat", async () => {
  const services = servicesWith([LOCAL_MAESTRO, LOCAL_SUB, CLOUD, LOCAL_SPARE], true);
  seedLocalOnlyParent(services, "h-parent");
  capLocalPool(services);
  seedRanking(services, [
    { name: CLOUD.name, latency_ms: 800 },
    { name: LOCAL_SPARE.name, latency_ms: 1200 },
  ]);
  expect(await routedTo(services, await startChild(services, LOCAL_SUB.name, "h-parent"))).toBe(
    LOCAL_SPARE.name,
  );
});

test("a sub-dispatch pressure fallback of a local_only chain with no local candidate fails no_local_seat", async () => {
  const services = servicesWith([LOCAL_MAESTRO, LOCAL_SUB, CLOUD], true);
  seedLocalOnlyParent(services, "h-parent");
  capLocalPool(services);
  seedRanking(services, [{ name: CLOUD.name, latency_ms: 800 }]);
  const res = await startChild(services, LOCAL_SUB.name, "h-parent");
  expect(res.status).toBe(503);
  expect(await errorCode(res)).toBe("no_local_seat");
});

function seedParent(services: Services, handoffId: string, toAgent: string): void {
  services.handoffWriter.createApproved({
    handoff_id: handoffId,
    ts: NOW.toISOString(),
    project_id: null,
    conversation_id: `conv-${handoffId}`,
    from: "user",
    to: toAgent,
    to_role: null,
    message: "parent dispatch",
    triggered_by_event_id: null,
    resolved_by: "test",
    resolved_at: NOW.toISOString(),
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
    branch_base: null,
  });
}

// The pressure gate looks the parent seat up in the full config: a local_only
// child of a non-local parent is gated exactly like the same child without the field.
test("a local_only child of a non-local parent still meets the sub-agent pressure cap", async () => {
  const services = servicesWith([CLOUD, LOCAL_SUB], true);
  seedParent(services, "h-cloud-parent", CLOUD.name);
  capLocalPool(services);
  const plain = await startChild(services, LOCAL_SUB.name, "h-cloud-parent");
  expect(plain.status).toBe(400);
  expect(await errorCode(plain)).toBe("subscription_pressure_capped");

  const scoped = await chainStartInternal(
    {
      initial_agent: LOCAL_SUB.name,
      message: "spawn child",
      parent_handoff_id: "h-cloud-parent",
      task_type: "implement_substantial",
      inference_scope: "local_only",
    },
    services,
  );
  expect(scoped.status).toBe(503);
  expect(await errorCode(scoped)).toBe("no_local_seat");
  const routed = services.db
    .query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM handoffs WHERE to_agent = ?`)
    .get(LOCAL_SUB.name);
  expect(routed?.n).toBe(0);
});
