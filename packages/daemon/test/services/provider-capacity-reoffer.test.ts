import {
  buildServices,
  type HandoffRow,
  loadSqliteVec,
  migrate,
  type Services,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { expect, mock, test } from "bun:test";

import {
  createProviderCapacityReoffer,
  type ReofferOutcome,
  type ReofferServices,
  type ReofferSummary,
} from "@src/services/provider-capacity-reoffer.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

function tempServices(): Services {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/provider-capacity-reoffer-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-05-21T10:00:00Z"),
    uuid: (() => {
      let n = 0;
      return () => `e-${String(++n)}`;
    })(),
  });
}

function configureProviderCap(services: Services, max_in_flight: number): void {
  services.agentchatConfig = {
    agents: [
      {
        name: "claude-a",
        roles: [],
        adapter: "stdio-acp",
        pricing_mode: "subscription",
        subscription_provider: "anthropic",
      },
      {
        name: "claude-b",
        roles: [],
        adapter: "stdio-acp",
        pricing_mode: "subscription",
        subscription_provider: "anthropic",
      },
    ],
  };
  services.providerQuotas = [{ provider: "anthropic", max_in_flight }];
}

function seedApprovedHandoff(
  services: Services,
  handoff_id: string,
  opts: { to?: string; tsOffsetMs?: number } = {},
): void {
  const ts = new Date(
    Date.parse("2026-05-21T10:00:00.000Z") + (opts.tsOffsetMs ?? 0),
  ).toISOString();
  services.handoffWriter.createApproved({
    handoff_id,
    ts,
    project_id: null,
    conversation_id: `conv-${handoff_id}`,
    from: "planner",
    to: opts.to ?? "claude-a",
    to_role: null,
    message: "go",
    triggered_by_event_id: null,
    resolved_by: "machine-test",
    resolved_at: "2026-05-21T10:00:00.000Z",
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
    dispatch_kind: null,
    workflow_run_id: null,
  });
}

function setup(): { services: Services; emitted: HandoffRow[]; log: Services["log"] } {
  const services = tempServices();
  configureProviderCap(services, 1);
  const log = { info: mock(), warn: mock(), debug: mock(), error: mock() };
  services.log = log as unknown as Services["log"];
  const emitted: HandoffRow[] = [];
  services.handoffEvents.subscribe((row) => emitted.push(row));
  return { services, emitted, log: services.log };
}

function claimReofferRows(services: Services, handoff_id: string): { meta_json: string | null }[] {
  return services.db
    .query<
      { meta_json: string | null },
      [string]
    >("SELECT meta_json FROM dispatch_events WHERE handoff_id=? AND kind='claim.reoffer'")
    .all(handoff_id);
}

function expectSummary(outcome: ReofferOutcome | undefined): ReofferSummary {
  expect(outcome).toBeDefined();
  if (outcome === undefined) throw new Error("expected a re-offer outcome");
  if ("skipped" in outcome) throw new Error(`expected summary, got ${outcome.skipped}`);
  return outcome;
}

test("onLeftDispatched returns skipped:no_cap and emits nothing when no provider-wide cap is configured", () => {
  const { services, emitted } = setup();
  services.providerQuotas = [];
  const reactor = createProviderCapacityReoffer({ services });

  expect(
    reactor.onLeftDispatched({
      kind: "left_dispatched",
      handoff_id: "h",
      to_agent: "claude-a",
      to_status: "completed",
      ts: "2026-05-21T10:00:00.000Z",
    }),
  ).toEqual({ skipped: "no_cap", provider: null, cause: "left_dispatched" });
  expect(emitted).toEqual([]);
  const stub = { providerQuotas: undefined } as unknown as ReofferServices;
  expect(createProviderCapacityReoffer({ services: stub }).sweep()).toEqual([]);
});

test("a completed dispatch re-offers the oldest waiting row for the same provider over handoffEvents", () => {
  const { services, emitted, log } = setup();
  seedApprovedHandoff(services, "running", { to: "claude-a" });
  seedApprovedHandoff(services, "waiting", { to: "claude-b", tsOffsetMs: 1 });
  expect(services.handoffWriter.claimDispatch("running", "W-A")).toBe(true);
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services });
  reactor.start();

  expect(services.handoffWriter.markCompleted("running", { expected_worker_id: "W-A" })).toBe(true);

  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.handoff_id).toBe("waiting");
  expect(emitted[0]?.status).toBe("approved");
  const rows = claimReofferRows(services, "waiting");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]?.meta_json ?? "{}")).toMatchObject({
    cause: "left_dispatched",
    freed_by: "running",
    to_status: "completed",
  });
  expect(log.info).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "anthropic",
      cause: "left_dispatched",
      freed_by: "running",
      to_status: "completed",
      max_in_flight: 1,
      in_flight_count: 0,
      free: 1,
      waiting: 1,
      reoffered: ["waiting"],
    }),
    "provider capacity re-offer",
  );
});

test("onLeftDispatched returns skipped:still_at_cap, emits nothing, and still logs the info line while the provider is at cap", () => {
  const { services, emitted, log } = setup();
  configureProviderCap(services, 2);
  seedApprovedHandoff(services, "running-a", { to: "claude-a" });
  seedApprovedHandoff(services, "running-b", { to: "claude-b" });
  expect(services.handoffWriter.claimDispatch("running-a", "W-A")).toBe(true);
  expect(services.handoffWriter.claimDispatch("running-b", "W-B")).toBe(true);
  emitted.length = 0;
  configureProviderCap(services, 1);
  const reactor = createProviderCapacityReoffer({ services });

  const outcome = reactor.onLeftDispatched({
    kind: "left_dispatched",
    handoff_id: "x",
    to_agent: "claude-a",
    to_status: "completed",
    ts: "2026-05-21T10:00:00.000Z",
  });

  expect(outcome).toMatchObject({ skipped: "still_at_cap", provider: "anthropic" });
  expect(emitted).toEqual([]);
  expect(log.info).toHaveBeenCalledWith(
    expect.objectContaining({ reoffered: [] }),
    "provider capacity re-offer",
  );
});

test("onLeftDispatched returns skipped:nothing_waiting and still logs the info heartbeat", () => {
  const { services, emitted, log } = setup();
  const reactor = createProviderCapacityReoffer({ services });

  const outcome = reactor.onLeftDispatched({
    kind: "left_dispatched",
    handoff_id: "running",
    to_agent: "claude-a",
    to_status: "completed",
    ts: "2026-05-21T10:00:00.000Z",
  });

  expect(outcome).toMatchObject({ skipped: "nothing_waiting", provider: "anthropic" });
  expect(emitted).toEqual([]);
  expect(log.info).toHaveBeenCalledWith(
    expect.objectContaining({ waiting: 0, reoffered: [] }),
    "provider capacity re-offer",
  );
});

test("re-offer limit is min(free + 1, maxRowsPerReoffer), oldest first", () => {
  const { services, emitted } = setup();
  seedApprovedHandoff(services, "w0", { to: "claude-a" });
  seedApprovedHandoff(services, "w1", { to: "claude-b", tsOffsetMs: 1 });
  seedApprovedHandoff(services, "w2", { to: "claude-a", tsOffsetMs: 2 });
  emitted.length = 0;

  const summary = expectSummary(createProviderCapacityReoffer({ services }).sweep()[0]);
  expect(summary.reoffered).toEqual(["w0", "w1"]);
  expect(emitted.map((row) => row.handoff_id)).toEqual(["w0", "w1"]);

  emitted.length = 0;
  const limited = expectSummary(
    createProviderCapacityReoffer({ services, maxRowsPerReoffer: 1 }).sweep()[0],
  );
  expect(limited.reoffered).toEqual(["w0"]);
  expect(emitted.map((row) => row.handoff_id)).toEqual(["w0"]);
});

test("sweep() re-offers waiting rows for every capped provider and ignores uncapped ones", () => {
  const { services, emitted } = setup();
  const agents = services.agentchatConfig?.agents;
  if (!agents) throw new Error("missing test agents");
  agents.push({
    name: "gemini",
    roles: [],
    adapter: "stdio-acp",
    pricing_mode: "subscription",
    subscription_provider: "google",
  });
  seedApprovedHandoff(services, "anthropic-waiting", { to: "claude-b" });
  seedApprovedHandoff(services, "google-waiting", { to: "gemini", tsOffsetMs: 1 });
  emitted.length = 0;

  const outcomes = createProviderCapacityReoffer({ services, maxRowsPerReoffer: 1 }).sweep();

  expect(outcomes).toHaveLength(1);
  const summary = expectSummary(outcomes[0]);
  expect(summary).toMatchObject({
    provider: "anthropic",
    cause: "sweep",
    freed_by: null,
    reoffered: ["anthropic-waiting"],
  });
  expect(emitted.map((row) => row.handoff_id)).toEqual(["anthropic-waiting"]);
  expect(
    JSON.parse(claimReofferRows(services, "anthropic-waiting")[0]?.meta_json ?? "{}"),
  ).toMatchObject({
    cause: "sweep",
  });
});

test("a throwing handoffEvents.emit cannot break the writer transition", () => {
  const { services, log } = setup();
  seedApprovedHandoff(services, "running", { to: "claude-a" });
  seedApprovedHandoff(services, "waiting", { to: "claude-b", tsOffsetMs: 1 });
  expect(services.handoffWriter.claimDispatch("running", "W-A")).toBe(true);
  services.handoffEvents.emit = (): never => {
    throw new Error("boom");
  };
  const reactor = createProviderCapacityReoffer({ services });
  reactor.start();

  expect(services.handoffWriter.markCompleted("running", { expected_worker_id: "W-A" })).toBe(true);
  expect(services.handoffReader.get("running")?.status).toBe("completed");
  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "anthropic", cause: "left_dispatched" }),
    "provider capacity re-offer failed",
  );
  expect(
    reactor.onLeftDispatched({
      kind: "left_dispatched",
      handoff_id: "running",
      to_agent: "claude-a",
      to_status: "completed",
      ts: "2026-05-21T10:00:00.000Z",
    }),
  ).toMatchObject({ skipped: "error", provider: "anthropic" });
});

test("starvation tripwire warns after N consecutive sweeps re-offering the same handoff", () => {
  const { services, log } = setup();
  seedApprovedHandoff(services, "waiting", { to: "claude-b" });
  const reactor = createProviderCapacityReoffer({ services, starvationSweeps: 2 });

  reactor.sweep();
  reactor.sweep();

  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({
      provider: "anthropic",
      handoff_id: "waiting",
      consecutive_sweeps: 2,
    }),
    "provider capacity re-offer: handoff re-offered repeatedly without a claim",
  );
  const warnCount = mock(log.warn).mock.calls.length;
  expect(services.handoffWriter.claimDispatch("waiting", "W-B")).toBe(true);
  reactor.sweep();
  expect(mock(log.warn).mock.calls.length).toBe(warnCount);
});

test("stop() unsubscribes: transitions after stop emit nothing", () => {
  const { services, emitted } = setup();
  seedApprovedHandoff(services, "running", { to: "claude-a" });
  seedApprovedHandoff(services, "waiting", { to: "claude-b", tsOffsetMs: 1 });
  expect(services.handoffWriter.claimDispatch("running", "W-A")).toBe(true);
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services });
  reactor.start();
  reactor.stop();

  expect(services.handoffWriter.markCompleted("running", { expected_worker_id: "W-A" })).toBe(true);

  expect(emitted).toEqual([]);
});

test("tick() resolves and performs one sweep", async () => {
  const { services, emitted } = setup();
  seedApprovedHandoff(services, "waiting", { to: "claude-b" });
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services, maxRowsPerReoffer: 1 });

  await reactor.tick();

  expect(emitted).toHaveLength(1);
  expect(emitted[0]?.handoff_id).toBe("waiting");
});

test("sweep() warns when a capped provider resolves to no seats", () => {
  const { services, emitted, log } = setup();
  services.providerQuotas = [{ provider: "ghost", max_in_flight: 2 }];

  const outcomes = createProviderCapacityReoffer({ services }).sweep();

  expect(outcomes).toEqual([{ skipped: "no_cap", provider: "ghost", cause: "sweep" }]);
  expect(log.warn).toHaveBeenCalledTimes(1);
  expect(log.warn).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "ghost", max_in_flight: 2 }),
    "provider capacity re-offer: capped provider has no seats",
  );
  expect(emitted).toEqual([]);
});

// #257: drops the provider cap and puts max_in_flight: 1 on claude-a itself.
function configureSeatCapOnly(services: Services): void {
  services.providerQuotas = [];
  const seat = services.agentchatConfig?.agents?.find((agent) => agent.name === "claude-a");
  if (!seat) throw new Error("missing test seat claude-a");
  seat.max_in_flight = 1;
}

test("a completed dispatch re-offers the oldest waiting row for the same capped seat (#257)", () => {
  const { services, emitted, log } = setup();
  configureSeatCapOnly(services);
  seedApprovedHandoff(services, "seat-running", { to: "claude-a" });
  seedApprovedHandoff(services, "seat-waiting", { to: "claude-a", tsOffsetMs: 1 });
  seedApprovedHandoff(services, "uncapped-waiting", { to: "claude-b", tsOffsetMs: 2 });
  expect(services.handoffWriter.claimDispatch("seat-running", "W-A")).toBe(true);
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services });
  reactor.start();

  expect(services.handoffWriter.markCompleted("seat-running", { expected_worker_id: "W-A" })).toBe(
    true,
  );

  expect(emitted.map((row) => row.handoff_id)).toEqual(["seat-waiting"]);
  const rows = claimReofferRows(services, "seat-waiting");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]?.meta_json ?? "{}")).toMatchObject({
    cause: "left_dispatched",
    freed_by: "seat-running",
    to_status: "completed",
    seat: "claude-a",
  });
  expect(log.info).toHaveBeenCalledWith(
    expect.objectContaining({
      seat: "claude-a",
      cause: "left_dispatched",
      max_in_flight: 1,
      in_flight_count: 0,
      free: 1,
      waiting: 1,
      reoffered: ["seat-waiting"],
    }),
    "provider capacity re-offer",
  );
});

test("sweep() re-offers waiting rows for capped seats and skips seats still at cap (#257)", () => {
  const { services, emitted } = setup();
  configureSeatCapOnly(services);
  seedApprovedHandoff(services, "seat-waiting", { to: "claude-a" });
  seedApprovedHandoff(services, "uncapped-waiting", { to: "claude-b", tsOffsetMs: 1 });
  emitted.length = 0;

  const outcomes = createProviderCapacityReoffer({ services }).sweep();

  expect(outcomes).toHaveLength(1);
  expect(outcomes[0]).toMatchObject({
    seat: "claude-a",
    cause: "sweep",
    reoffered: ["seat-waiting"],
  });
  expect(emitted.map((row) => row.handoff_id)).toEqual(["seat-waiting"]);
  expect(
    JSON.parse(claimReofferRows(services, "seat-waiting")[0]?.meta_json ?? "{}"),
  ).toMatchObject({ cause: "sweep", seat: "claude-a" });

  // claude-a still holds one dispatched row → the next sweep reports still_at_cap.
  expect(services.handoffWriter.claimDispatch("seat-waiting", "W-A")).toBe(true);
  const atCap = createProviderCapacityReoffer({ services }).sweep();
  expect(atCap).toHaveLength(1);
  expect(atCap[0]).toMatchObject({ skipped: "still_at_cap", seat: "claude-a" });
});

test("onLeftDispatched does not re-emit a row the provider pass already re-offered for the same seat (#257)", () => {
  const { services, emitted } = setup();
  const seat = services.agentchatConfig?.agents?.find((agent) => agent.name === "claude-a");
  if (!seat) throw new Error("missing test seat claude-a");
  seat.max_in_flight = 1;
  seedApprovedHandoff(services, "running", { to: "claude-a" });
  seedApprovedHandoff(services, "seat-waiting", { to: "claude-a", tsOffsetMs: 1 });
  expect(services.handoffWriter.claimDispatch("running", "W-A")).toBe(true);
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services });
  reactor.start();

  // Provider cap is 1 and the seat cap is 1 — one completion frees both views of
  // the same slot, but the waiting row must be emitted exactly once.
  expect(services.handoffWriter.markCompleted("running", { expected_worker_id: "W-A" })).toBe(true);

  expect(emitted.map((row) => row.handoff_id)).toEqual(["seat-waiting"]);
  expect(claimReofferRows(services, "seat-waiting")).toHaveLength(1);
});

function configureCapacityGroupCapOnly(services: Services, maxInFlight = 1): void {
  services.providerQuotas = [];
  services.agentchatConfig = {
    agents: [
      {
        name: "group-a",
        roles: [],
        adapter: "stdio-acp",
        pricing_mode: "subscription",
        subscription_provider: "anthropic",
        capacity_group: { id: "local-g", max_in_flight: maxInFlight },
      },
      {
        name: "group-b",
        roles: [],
        adapter: "stdio-acp",
        pricing_mode: "subscription",
        subscription_provider: "anthropic",
        capacity_group: { id: "local-g", max_in_flight: maxInFlight },
      },
      {
        name: "ungrouped",
        roles: [],
        adapter: "stdio-acp",
        pricing_mode: "subscription",
        subscription_provider: "anthropic",
      },
    ],
  };
}

test("a completed dispatch on one capacity-group member re-offers the oldest waiting row on another member", () => {
  const { services, emitted, log } = setup();
  configureCapacityGroupCapOnly(services);
  seedApprovedHandoff(services, "group-running", { to: "group-a" });
  seedApprovedHandoff(services, "group-waiting", { to: "group-b", tsOffsetMs: 1 });
  seedApprovedHandoff(services, "ungrouped-waiting", { to: "ungrouped", tsOffsetMs: 2 });
  expect(services.handoffWriter.claimDispatch("group-running", "W-A")).toBe(true);
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services });
  reactor.start();

  expect(services.handoffWriter.markCompleted("group-running", { expected_worker_id: "W-A" })).toBe(
    true,
  );

  expect(emitted.map((row) => row.handoff_id)).toEqual(["group-waiting"]);
  const rows = claimReofferRows(services, "group-waiting");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]?.meta_json ?? "{}")).toMatchObject({
    capacity_group: "local-g",
    cause: "left_dispatched",
    freed_by: "group-running",
    to_status: "completed",
  });
  expect(log.info).toHaveBeenCalledWith(
    expect.objectContaining({
      capacity_group: "local-g",
      provider: null,
      cause: "left_dispatched",
      max_in_flight: 1,
      in_flight_count: 0,
      free: 1,
      waiting: 1,
      reoffered: ["group-waiting"],
    }),
    "provider capacity re-offer",
  );
});

test("sweep() re-offers waiting rows for capped capacity groups and leaves ungrouped rows alone", () => {
  const { services, emitted } = setup();
  configureCapacityGroupCapOnly(services);
  seedApprovedHandoff(services, "group-waiting", { to: "group-b" });
  seedApprovedHandoff(services, "ungrouped-waiting", { to: "ungrouped", tsOffsetMs: 1 });
  emitted.length = 0;

  const outcomes = createProviderCapacityReoffer({ services }).sweep();

  expect(outcomes).toHaveLength(1);
  const summary = expectSummary(outcomes[0]);
  expect(summary).toMatchObject({
    capacity_group: "local-g",
    provider: null,
    cause: "sweep",
    freed_by: null,
    reoffered: ["group-waiting"],
  });
  expect(emitted.map((row) => row.handoff_id)).toEqual(["group-waiting"]);
  expect(
    JSON.parse(claimReofferRows(services, "group-waiting")[0]?.meta_json ?? "{}"),
  ).toMatchObject({ cause: "sweep", capacity_group: "local-g" });
});

test("capacity-group skip outcomes carry capacity_group and ungrouped seats keep no-cap behavior", () => {
  const { services, emitted } = setup();
  configureCapacityGroupCapOnly(services);
  seedApprovedHandoff(services, "group-running", { to: "group-a" });
  seedApprovedHandoff(services, "group-waiting", { to: "group-b", tsOffsetMs: 1 });
  expect(services.handoffWriter.claimDispatch("group-running", "W-A")).toBe(true);
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services });

  const capped = reactor.onLeftDispatched({
    kind: "left_dispatched",
    handoff_id: "group-running",
    to_agent: "group-a",
    to_status: "completed",
    ts: "2026-05-21T10:00:00.000Z",
  });
  expect(capped).toEqual({
    skipped: "still_at_cap",
    provider: null,
    capacity_group: "local-g",
    cause: "left_dispatched",
  });

  const ungrouped = reactor.onLeftDispatched({
    kind: "left_dispatched",
    handoff_id: "ungrouped-running",
    to_agent: "ungrouped",
    to_status: "completed",
    ts: "2026-05-21T10:00:00.000Z",
  });
  expect(ungrouped).toEqual({ skipped: "no_cap", provider: null, cause: "left_dispatched" });
  expect(emitted).toEqual([]);
});

test("onLeftDispatched does not re-emit a row the provider pass already re-offered for the same capacity group", () => {
  const { services, emitted } = setup();
  for (const name of ["claude-a", "claude-b"]) {
    const seat = services.agentchatConfig?.agents?.find((agent) => agent.name === name);
    if (!seat) throw new Error(`missing test seat ${name}`);
    seat.capacity_group = { id: "local-g", max_in_flight: 1 };
  }
  seedApprovedHandoff(services, "running", { to: "claude-a" });
  seedApprovedHandoff(services, "waiting", { to: "claude-b", tsOffsetMs: 1 });
  expect(services.handoffWriter.claimDispatch("running", "W-A")).toBe(true);
  emitted.length = 0;
  const reactor = createProviderCapacityReoffer({ services });
  reactor.start();

  expect(services.handoffWriter.markCompleted("running", { expected_worker_id: "W-A" })).toBe(true);

  expect(emitted.map((row) => row.handoff_id)).toEqual(["waiting"]);
  expect(claimReofferRows(services, "waiting")).toHaveLength(1);
});
