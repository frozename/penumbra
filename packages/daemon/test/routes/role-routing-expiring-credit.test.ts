import { PreferExpiringCreditConfigSchema, TaskRouterConfigSchema } from "@penumbra/config";
import {
  type AaSnapshotStore,
  AgentPerformanceWriter,
  type AgentRoutingConfig,
  type AgentTaskType,
  createLogger,
  HandoffWriter,
  loadSqliteVec,
  migrate,
  type Services,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reserveCreditSlot } from "@src/routes/credit-slots.js";
import { resolveSingleRoute, type RouterDecisionSink } from "@src/routes/role-routing.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    /* already loaded */
  }
}

const NOW = "2026-12-20T12:00:00.000Z";
const CUTOFF = "2026-12-26T23:00:00.000Z";
const INCLUDED = "included-review-a";

let dir: string;
let statusPath: string;
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penumbra-expiring-credit-route-"));
  statusPath = join(dir, "included-credit-status.json");
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let perfSeq = 0;
function writePerf(agent: string, outcome: "merged" | "failed", taskType: AgentTaskType): void {
  perfSeq += 1;
  new AgentPerformanceWriter(db).upsert({
    performance_id: `perf-${String(perfSeq)}`,
    ts: "2026-12-20T11:00:00.000Z",
    handoff_id: `handoff-${String(perfSeq)}`,
    conversation_id: "conv",
    project_id: "proj",
    agent_name: agent,
    task_type: taskType,
    outcome,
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

// Unboosted, alpha (2 of 3) outranks the included seat (1 of 2); a 2x boost reverses that.
function seedHistory(taskType: AgentTaskType = "review_adversarial"): void {
  writePerf("alpha", "merged", taskType);
  writePerf("alpha", "merged", taskType);
  writePerf("alpha", "failed", taskType);
  writePerf(INCLUDED, "merged", taskType);
  writePerf(INCLUDED, "failed", taskType);
}

function writeStatus(
  pool: Record<string, unknown> = {},
  observedAt = "2026-12-20T11:59:30.000Z",
): void {
  writeFileSync(
    statusPath,
    JSON.stringify({
      schema_version: 1,
      observed_at: observedAt,
      pools: [
        {
          pool_id: "review-a",
          available: true,
          usable_nanos: "4000000000",
          held_nanos: "0",
          expires_at: "2026-12-27T00:00:00.000Z",
          admission_cutoff_at: CUTOFF,
          ...pool,
        },
      ],
    }),
  );
}

function missingAaSnapshotStore(): AaSnapshotStore {
  const missing = { state: "missing", stale: false, ageSeconds: null, source: "missing" } as const;
  return {
    read: () => Promise.resolve(missing),
    readSync: () => missing,
    write: () => Promise.resolve(missing),
    refresh: () => Promise.resolve(missing),
  };
}

interface Opts {
  policy?: "off" | "capable_roles";
  roles?: string[];
  includedProjects?: string[];
  now?: string;
  /** Puts the included seat and a sibling outside the pool in one capacity group. */
  capacityGroup?: number;
}

const SIBLING = "included-review-b";

function seedHandoff(id: string, toAgent: string, status: "approved" | "dispatched"): void {
  new HandoffWriter({ db }).createApproved({
    handoff_id: id,
    ts: "2026-12-20T11:58:00.000Z",
    project_id: null,
    conversation_id: `conv-${id}`,
    from: "user",
    to: toAgent,
    to_role: "reviewer",
    message: "review",
    triggered_by_event_id: null,
    resolved_by: "test",
    resolved_at: "2026-12-20T11:58:00.000Z",
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
    branch_base: null,
  });
  if (status === "dispatched") {
    db.query("UPDATE handoffs SET status = 'dispatched' WHERE handoff_id = ?").run(id);
  }
}

function services(opts: Opts = {}): Services {
  const roles = opts.roles ?? ["reviewer"];
  const included = {
    name: INCLUDED,
    roles,
    adapter: "stdio-acp",
    pricing_mode: "subscription" as const,
    subscription_provider: "llamactl",
    ...(opts.includedProjects === undefined ? {} : { allowed_project_ids: opts.includedProjects }),
  };
  const alpha = {
    name: "alpha",
    roles,
    adapter: "claude-acp",
    pricing_mode: "subscription" as const,
    subscription_provider: "anthropic",
  };
  const agentRouting: AgentRoutingConfig = {
    agents: [alpha, included],
    default_roles: {},
    role_exploration_policy: "ranked-first",
  };
  return {
    db,
    agentRouting,
    agentRegistry: ["alpha", INCLUDED],
    agentchatConfig: {
      agents: [
        { ...alpha, options: {} },
        {
          ...included,
          options: { fsReadTextFile: false, fsWriteTextFile: false, terminal: false },
          ...(opts.capacityGroup === undefined
            ? {}
            : { capacity_group: { id: "included-a", max_in_flight: opts.capacityGroup } }),
        },
        ...(opts.capacityGroup === undefined
          ? []
          : [
              {
                name: SIBLING,
                roles: ["included-agent"],
                adapter: "stdio-acp",
                pricing_mode: "subscription" as const,
                subscription_provider: "llamactl",
                options: {},
                capacity_group: { id: "included-a", max_in_flight: opts.capacityGroup },
              },
            ]),
      ],
      ...(opts.policy === undefined
        ? {}
        : {
            prefer_expiring_credit: PreferExpiringCreditConfigSchema.parse({
              mode: opts.policy,
              status_path: statusPath,
              pools: { "review-a": [INCLUDED] },
            }),
          }),
    },
    clock: () => new Date(opts.now ?? NOW),
    log: createLogger({ component: "test", level: "silent" }),
    aaSnapshotStore: missingAaSnapshotStore(),
  } as Services;
}

function review(svc: Services, hints?: Parameters<typeof resolveSingleRoute>[4]): string | null {
  return (
    resolveSingleRoute(svc, "reviewer", "review this", "review_adversarial", hints)?.agent ?? null
  );
}

describe("resolveSingleRoute with prefer_expiring_credit", () => {
  test("without the policy the higher-ranked seat keeps the route", () => {
    seedHistory();
    writeStatus();
    expect(review(services())).toBe("alpha");
    expect(review(services({ policy: "off" }))).toBe("alpha");
  });

  test("fresh status with unspent credit prefers the included seat", () => {
    seedHistory();
    writeStatus();
    expect(review(services({ policy: "capable_roles" }))).toBe(INCLUDED);
    expect(review(services({ policy: "capable_roles" }), {})).toBe(INCLUDED);
  });

  test("the preference ends by itself at the admission cutoff", () => {
    seedHistory();
    writeStatus({}, "2026-12-26T22:59:30.000Z");
    expect(review(services({ policy: "capable_roles", now: CUTOFF }))).toBe("alpha");
  });

  test("a held, unavailable or exhausted pool gets no preference", () => {
    seedHistory();
    for (const pool of [{ held_nanos: "1" }, { available: false }, { usable_nanos: "0" }]) {
      writeStatus(pool);
      expect(review(services({ policy: "capable_roles" }))).toBe("alpha");
    }
  });

  test("stale or missing status gets no preference", () => {
    seedHistory();
    expect(review(services({ policy: "capable_roles" }))).toBe("alpha");
    writeStatus({}, "2026-12-20T11:00:00.000Z");
    expect(review(services({ policy: "capable_roles" }))).toBe("alpha");
  });

  test("never widens a seat's project allowlist", () => {
    seedHistory();
    writeStatus();
    const svc = services({ policy: "capable_roles", includedProjects: ["other"] });
    expect(review(svc, { projectId: "proj" })).toBe("alpha");
    expect(review(svc, { projectId: "other" })).toBe(INCLUDED);
  });

  test("a local-only route gets no preference", () => {
    seedHistory();
    writeStatus();
    expect(review(services({ policy: "capable_roles" }), { localOnly: true })).toBe("alpha");
  });

  test("a tool-free seat is never preferred for executor work", () => {
    seedHistory("implement_substantial");
    writeStatus();
    const svc = services({ policy: "capable_roles", roles: ["executor"] });
    expect(
      resolveSingleRoute(svc, "executor", "implement this", "implement_substantial")?.agent,
    ).toBe("alpha");
  });

  test("work in flight on the pool's seat withholds the preference", () => {
    seedHistory();
    writeStatus();
    seedHandoff("h-running", INCLUDED, "dispatched");
    expect(review(services({ policy: "capable_roles" }))).toBe("alpha");
  });

  test("work already queued for the pool's seat withholds the preference", () => {
    seedHistory();
    writeStatus();
    seedHandoff("h-queued", INCLUDED, "approved");
    expect(review(services({ policy: "capable_roles" }))).toBe("alpha");
  });

  test("a full capacity group withholds the preference even when a seat outside the pool holds it", () => {
    seedHistory();
    writeStatus();
    seedHandoff("h-sibling", SIBLING, "dispatched");
    expect(review(services({ policy: "capable_roles", capacityGroup: 1 }))).toBe("alpha");
    expect(review(services({ policy: "capable_roles", capacityGroup: 2 }))).toBe(INCLUDED);
  });

  test("a start still writing its handoff withholds the preference until it releases", () => {
    seedHistory();
    writeStatus();
    const svc = services({ policy: "capable_roles" });
    const reservation = reserveCreditSlot(svc, INCLUDED);
    expect(review(svc)).toBe("alpha");
    reservation.release();
    expect(review(svc)).toBe(INCLUDED);
  });

  test("a start on a sibling seat counts against a shared capacity group", () => {
    seedHistory();
    writeStatus();
    const svc = services({ policy: "capable_roles", capacityGroup: 1 });
    const reservation = reserveCreditSlot(svc, SIBLING);
    expect(review(svc)).toBe("alpha");
    reservation.release();
    expect(review(svc)).toBe(INCLUDED);
  });

  test("a slot reservation that is never released lapses after five minutes", () => {
    seedHistory();
    writeStatus({}, "2026-12-20T12:04:30.000Z");
    let now = NOW;
    const svc = services({ policy: "capable_roles" });
    svc.clock = (): Date => new Date(now);
    reserveCreditSlot(svc, INCLUDED);
    now = "2026-12-20T12:04:59.000Z";
    expect(review(svc)).toBe("alpha");
    now = "2026-12-20T12:05:00.000Z";
    expect(review(svc)).toBe(INCLUDED);
  });

  test("slot reservations are not kept while the policy is off", () => {
    seedHistory();
    writeStatus();
    reserveCreditSlot(services({ policy: "off" }), INCLUDED);
    expect(review(services({ policy: "capable_roles" }))).toBe(INCLUDED);
  });

  test("finished work on the pool's seat does not withhold the preference", () => {
    seedHistory();
    writeStatus();
    seedHandoff("h-done", INCLUDED, "approved");
    db.query("UPDATE handoffs SET status = 'completed' WHERE handoff_id = 'h-done'").run();
    expect(review(services({ policy: "capable_roles", capacityGroup: 1 }))).toBe(INCLUDED);
  });

  test("auto mode records a withheld preference on the routing decision", () => {
    seedHistory();
    writeStatus();
    seedHandoff("h-queued", INCLUDED, "approved");
    const svc = services({ policy: "capable_roles" });
    svc.taskRouterConfig = TaskRouterConfigSchema.parse({ mode: "auto" });
    svc.modelAliasMap = {};
    const sink: RouterDecisionSink = { decision: null };

    expect(review(svc, { decisionSink: sink })).toBe("alpha");
    expect(sink.decision?.factors).toContainEqual({
      name: `${INCLUDED}.expiring_credit_withheld`,
      rawValue: "pool review-a: 1 handoff in flight or queued on the pool's seats",
      source: "harness",
    });
    expect(sink.decision?.factors.some((factor) => factor.name.endsWith(".expiring_credit"))).toBe(
      false,
    );
  });

  test("a caller-withheld route gets no preference and records why", () => {
    seedHistory();
    writeStatus();
    const svc = services({ policy: "capable_roles" });
    svc.taskRouterConfig = TaskRouterConfigSchema.parse({ mode: "auto" });
    svc.modelAliasMap = {};
    const sink: RouterDecisionSink = { decision: null };

    expect(
      review(svc, { decisionSink: sink, expiringCreditWithheld: "parent handoff was declined" }),
    ).toBe("alpha");
    expect(sink.decision?.factors).toContainEqual({
      name: `${INCLUDED}.expiring_credit_withheld`,
      rawValue: "pool review-a: parent handoff was declined",
      source: "harness",
    });
    expect(review(services({ policy: "capable_roles" }))).toBe(INCLUDED);
  });

  test("auto mode records expiring_credit on the routing decision", () => {
    seedHistory();
    writeStatus();
    const svc = services({ policy: "capable_roles" });
    svc.taskRouterConfig = TaskRouterConfigSchema.parse({ mode: "auto" });
    svc.modelAliasMap = {};
    const sink: RouterDecisionSink = { decision: null };

    expect(review(svc, { decisionSink: sink })).toBe(INCLUDED);
    expect(sink.decision?.selected?.agent).toBe(INCLUDED);
    expect(sink.decision?.factors).toContainEqual({
      name: `${INCLUDED}.expiring_credit`,
      rawValue: 2,
      contribution: 1,
      source: "harness",
    });
    expect(sink.decision?.explanation.at(-1)).toBe(
      `Selected seat ${INCLUDED}: expiring_credit pool review-a boost 2 until ${CUTOFF}.`,
    );
  });

  test("auto mode records credit_status_unknown and routes unboosted on stale status", () => {
    seedHistory();
    writeStatus({}, "2026-12-20T11:00:00.000Z");
    const svc = services({ policy: "capable_roles" });
    svc.taskRouterConfig = TaskRouterConfigSchema.parse({ mode: "auto" });
    svc.modelAliasMap = {};
    const sink: RouterDecisionSink = { decision: null };

    expect(review(svc, { decisionSink: sink })).toBe("alpha");
    expect(sink.decision?.factors).toContainEqual({
      name: "credit_status_unknown",
      rawValue: "stale: review-a",
      source: "harness",
    });
    expect(sink.decision?.factors.some((factor) => factor.name.endsWith(".expiring_credit"))).toBe(
      false,
    );
  });

  test("auto mode records no credit_status_unknown on a route no pool seat could take", () => {
    seedHistory("implement_substantial");
    writeStatus({}, "2026-12-20T11:00:00.000Z");
    const svc = services({ policy: "capable_roles", roles: ["executor"] });
    svc.taskRouterConfig = TaskRouterConfigSchema.parse({ mode: "auto" });
    svc.modelAliasMap = {};
    const sink: RouterDecisionSink = { decision: null };

    resolveSingleRoute(svc, "executor", "implement this", "implement_substantial", {
      decisionSink: sink,
    });
    expect(sink.decision).not.toBeNull();
    expect(sink.decision?.factors.some((factor) => factor.name === "credit_status_unknown")).toBe(
      false,
    );
  });
});
