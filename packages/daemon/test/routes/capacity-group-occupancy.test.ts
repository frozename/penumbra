import { TaskRouterConfigSchema } from "@penumbra/config";
import {
  type AaSnapshotStore,
  AgentPerformanceWriter,
  type AgentRoutingConfig,
  createLogger,
  loadSqliteVec,
  migrate,
  readRoutingDecisions,
  type Services,
  writeRoutingDecision,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  agenticCapacityGroupHolds,
  annotateCapacityGroupOccupancy,
  CAPACITY_GROUP_BUSY,
} from "@src/routes/capacity-group-occupancy.js";
import { resolveSingleRoute, type RouterDecisionSink } from "@src/routes/role-routing.js";
import { resolveCapacityGroupDecision } from "@src/services/provider-concurrency.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    /* already loaded */
  }
}

const NOW = "2026-05-01T12:00:00Z";
const GROUP = { id: "included-fixture", max_in_flight: 1 };

function freshDb(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return db;
}

function writePerf(db: Database, agent: string): void {
  new AgentPerformanceWriter(db).upsert({
    performance_id: `perf-${agent}`,
    ts: NOW,
    handoff_id: `perf-handoff-${agent}`,
    conversation_id: "conv",
    project_id: "proj",
    agent_name: agent,
    task_type: "review_adversarial",
    outcome: "merged",
    rounds: 1,
    smoke_pass: "y",
    reviewer_findings: 0,
    maestro_score: null,
    cost_usd: null,
    tokens_used: 100,
    latency_ms: 10_000,
    source: "manual_seed",
    notes: null,
    metadata_json: "{}",
  });
}

function writeDispatched(db: Database, handoffId: string, toAgent: string): void {
  db.prepare(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status)
     VALUES (?, ?, 'conv', 'caller', ?, 'ongoing', 'dispatched')`,
  ).run(handoffId, NOW, toAgent);
}

function missingAaSnapshotStore(): AaSnapshotStore {
  const missing = {
    state: "missing",
    stale: false,
    ageSeconds: null,
    source: "missing",
  } as const;
  return {
    read: () => Promise.resolve(missing),
    readSync: () => missing,
    write: () => Promise.resolve(missing),
    refresh: () => Promise.resolve(missing),
  };
}

// The agentic seat lives on its own role; a text-only reviewer seat shares
// the provider's single capacity group; a third reviewer is ungrouped.
function services(db: Database, agenticPolicy = true): Services {
  const routing: AgentRoutingConfig = {
    agents: [
      {
        name: "included-fixture-agent",
        roles: ["included-agent"],
        pricing_mode: "subscription",
        subscription_provider: "fixture",
      },
      {
        name: "included-fixture-review",
        roles: ["reviewer"],
        pricing_mode: "subscription",
        subscription_provider: "fixture",
      },
      {
        name: "other-review",
        roles: ["reviewer"],
        pricing_mode: "subscription",
        subscription_provider: "other",
      },
    ],
    default_roles: {},
    role_exploration_policy: "ranked-first",
  };
  return {
    db,
    agentRouting: routing,
    agentRegistry: routing.agents.map((agent) => agent.name),
    agentchatConfig: {
      agents: [
        {
          name: "included-fixture-agent",
          adapter: "stdio-acp",
          roles: ["included-agent"],
          max_in_flight: 1,
          capacity_group: GROUP,
          ...(agenticPolicy ? { read_policy: "deny_sensitive" as const } : {}),
        },
        {
          name: "included-fixture-review",
          adapter: "stdio-acp",
          roles: ["reviewer"],
          capacity_group: GROUP,
        },
        { name: "other-review", adapter: "stdio-acp", roles: ["reviewer"] },
      ],
    },
    taskRouterConfig: TaskRouterConfigSchema.parse({ mode: "shadow" }),
    modelAliasMap: {},
    clock: () => new Date(NOW),
    log: createLogger({ component: "test", level: "silent" }),
    aaSnapshotStore: missingAaSnapshotStore(),
  } as unknown as Services;
}

describe("agentic capacity-group occupancy in routing output", () => {
  test("names the agentic holder on the routing_decisions row and on the sharing seat's entry", () => {
    const db = freshDb();
    writePerf(db, "included-fixture-review");
    writePerf(db, "other-review");
    writeDispatched(db, "h-agentic-1", "included-fixture-agent");
    const svc = services(db);

    const sink: RouterDecisionSink = { decision: null };
    const route = resolveSingleRoute(svc, "reviewer", "review this", "review_adversarial", {
      decisionSink: sink,
    });
    // Visibility only: the shadow route is whatever legacy routing picked.
    expect(route).not.toBeNull();
    const decision = sink.decision;
    expect(decision).not.toBeNull();

    const reason =
      "capacity_group_busy: group included-fixture slot 1/1 held by agentic seat included-fixture-agent (handoff h-agentic-1)";
    // The seat sharing the group was ranked first: the decision says it will
    // queue behind the agentic holder.
    expect(decision!.selected?.agent).toBe("included-fixture-review");
    expect(decision!.explanation.join("\n")).toContain(`will queue: ${reason}`);
    // Every other entry in the held group carries the same explicit reason.
    const holderEntry = decision!.alternatives.find((alt) =>
      alt.routeId.endsWith(":included-fixture-agent"),
    );
    expect(holderEntry?.reasons).toContain(reason);
    const ungrouped = decision!.alternatives.find((alt) => alt.routeId.endsWith(":other-review"));
    for (const r of ungrouped?.reasons ?? []) expect(r).not.toContain(CAPACITY_GROUP_BUSY);

    writeRoutingDecision(db, decision!, {
      decisionId: "d-1",
      ts: NOW,
      handoffId: "h-next",
      mode: "shadow",
      applied: false,
      role: "reviewer",
    });
    const [row] = readRoutingDecisions(db, { handoffId: "h-next" });
    expect(row?.factors).toContainEqual({
      name: CAPACITY_GROUP_BUSY,
      rawValue:
        "included-fixture held by agentic seat included-fixture-agent (handoff h-agentic-1)",
      source: "harness",
    });
  });

  test("a full group held only by a non-agentic seat, or a free group, is not reported", () => {
    const nonAgentic = freshDb();
    writeDispatched(nonAgentic, "h-plain", "included-fixture-agent");
    expect(agenticCapacityGroupHolds(services(nonAgentic, false))).toEqual([]);

    const free = freshDb();
    expect(agenticCapacityGroupHolds(services(free))).toEqual([]);
  });

  test("a cancelled agentic dispatch still in its cancel grace is reported, matching the claim gate", () => {
    const db = freshDb();
    // The cancel or timeout already marked the handoff failed, but the worker
    // has not posted dispatch.end: the agentic process is still settling.
    db.prepare(
      `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, worker_id)
       VALUES ('h-grace', ?, 'conv', 'caller', 'included-fixture-agent', 'cancelled', 'failed', 'w-1')`,
    ).run(NOW);
    db.prepare(
      `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts, meta_json)
       VALUES ('h-grace', 'w-1', 'worker', 'dispatch.start', ?, NULL)`,
    ).run(NOW);
    const svc = services(db);
    const claim = resolveCapacityGroupDecision(svc, { to_agent: "included-fixture-review" });
    expect(claim?.in_flight_count).toBe(1);
    expect(agenticCapacityGroupHolds(svc)).toEqual([
      {
        group: "included-fixture",
        max_in_flight: 1,
        in_flight: 1,
        seatNames: ["included-fixture-agent", "included-fixture-review"],
        holders: [{ seat: "included-fixture-agent", handoff_id: "h-grace" }],
      },
    ]);

    // Once the worker posts dispatch.end the slot is free for both.
    db.prepare(
      `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts, meta_json)
       VALUES ('h-grace', 'w-1', 'worker', 'dispatch.end', ?, NULL)`,
    ).run(NOW);
    expect(
      resolveCapacityGroupDecision(svc, { to_agent: "included-fixture-review" })?.in_flight_count,
    ).toBe(0);
    expect(agenticCapacityGroupHolds(svc)).toEqual([]);
  });

  test("a redirected handoff occupies to_agent's group, the column the claim gate counts", () => {
    // to_agent in the group, redirected outside it: the claim gate counts the
    // slot, and the agentic to_agent is named as the holder.
    const held = freshDb();
    held
      .prepare(
        `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, redirected_to)
         VALUES ('h-redirect', ?, 'conv', 'caller', 'included-fixture-agent', 'ongoing', 'dispatched', 'other-review')`,
      )
      .run(NOW);
    const heldSvc = services(held);
    expect(
      resolveCapacityGroupDecision(heldSvc, { to_agent: "included-fixture-review" })
        ?.in_flight_count,
    ).toBe(1);
    expect(agenticCapacityGroupHolds(heldSvc)).toEqual([
      {
        group: "included-fixture",
        max_in_flight: 1,
        in_flight: 1,
        seatNames: ["included-fixture-agent", "included-fixture-review"],
        holders: [{ seat: "included-fixture-agent", handoff_id: "h-redirect" }],
      },
    ]);

    // to_agent outside the group, redirected into it: the claim gate counts
    // nothing in the group, so routing reports nothing either.
    const free = freshDb();
    free
      .prepare(
        `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, redirected_to)
         VALUES ('h-redirect', ?, 'conv', 'caller', 'other-review', 'ongoing', 'dispatched', 'included-fixture-agent')`,
      )
      .run(NOW);
    const freeSvc = services(free);
    expect(
      resolveCapacityGroupDecision(freeSvc, { to_agent: "included-fixture-review" })
        ?.in_flight_count,
    ).toBe(0);
    expect(agenticCapacityGroupHolds(freeSvc)).toEqual([]);
  });

  test("annotation leaves selection and exclusion flags untouched", () => {
    const decision = {
      selected: {
        agent: "included-fixture-review",
        provider: "fixture",
        routeId: "fixture:included-fixture-review",
      },
      taskProfile: { taskType: "code_review", confidence: 0.5 },
      score: 1,
      confidence: 0.5,
      alternatives: [{ routeId: "other:other-review", excluded: false, reasons: ["scored"] }],
      factors: [],
      fallbackChain: [],
      dataFreshness: {},
      explanation: [],
      routerSchemaVersion: "test",
    } as unknown as Parameters<typeof annotateCapacityGroupOccupancy>[0];
    const hold = {
      group: "included-fixture",
      max_in_flight: 1,
      in_flight: 1,
      seatNames: ["included-fixture-agent", "included-fixture-review"],
      holders: [{ seat: "included-fixture-agent", handoff_id: "h-1" }],
    };
    const annotated = annotateCapacityGroupOccupancy(decision, [hold]);
    expect(annotated.selected).toEqual(decision.selected);
    expect(annotated.alternatives).toEqual(decision.alternatives);
    expect(annotated.explanation[0]).toContain("will queue");
    expect(annotated.factors.map((factor) => factor.name)).toEqual([CAPACITY_GROUP_BUSY]);
    expect(annotateCapacityGroupOccupancy(decision, [])).toBe(decision);
  });
});
