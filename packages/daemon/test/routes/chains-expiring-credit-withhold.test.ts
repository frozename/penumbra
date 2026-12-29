import { PreferExpiringCreditConfigSchema, TaskRouterConfigSchema } from "@penumbra/config";
import {
  AgentPerformanceWriter,
  buildServices,
  loadSqliteVec,
  migrate,
  type Services,
  type Watchdog,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chainsStartRoute } from "@src/routes/chains.js";
import { handoffsCreateRoute } from "@src/routes/handoffs.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

beforeAll(() => {
  delete process.env.PENUMBRA_DAEMON_REQUIRE_EXPLICIT_PROJECT_ID;
});

const NOW = "2026-12-20T12:00:00.000Z";
const INCLUDED = "included-review-a";
const WITHHELD_REASON = "pool review-a: caller withheld: project policy";
const AMBIENT_HEADER = "x-penumbra-handoff-id";

const testWatchdog: Watchdog = {
  recordHeartbeat: () => undefined,
  hasActiveWorker: () => true,
  getStaleWorkers: () => [],
  getStaleHeartbeatAges: () => [],
  tick: () => Promise.resolve(),
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penumbra-chains-credit-withhold-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Unboosted, alpha (2 of 3) outranks the included seat (1 of 2); the credit boost reverses that.
function seed(db: Database): void {
  const writer = new AgentPerformanceWriter(db);
  const rows: [string, "merged" | "failed"][] = [
    ["alpha", "merged"],
    ["alpha", "merged"],
    ["alpha", "failed"],
    [INCLUDED, "merged"],
    [INCLUDED, "failed"],
  ];
  for (const [index, [agent, outcome]] of rows.entries()) {
    writer.upsert({
      performance_id: `perf-${String(index)}`,
      ts: "2026-12-20T11:00:00.000Z",
      handoff_id: `seed-${String(index)}`,
      conversation_id: "conv",
      project_id: "proj",
      agent_name: agent,
      task_type: "review_adversarial",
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
}

function services(policy: "off" | "capable_roles" = "capable_roles"): Services {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  seed(db);
  const statusPath = join(dir, "included-credit-status.json");
  writeFileSync(
    statusPath,
    JSON.stringify({
      schema_version: 1,
      observed_at: "2026-12-20T11:59:30.000Z",
      pools: [
        {
          pool_id: "review-a",
          available: true,
          usable_nanos: "4000000000",
          held_nanos: "0",
          expires_at: "2026-12-27T00:00:00.000Z",
          admission_cutoff_at: "2026-12-26T23:00:00.000Z",
        },
      ],
    }),
  );
  const svc = buildServices({
    env: {},
    input: {},
    storageRoot: dir,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date(NOW),
    uuid: (() => {
      let n = 0;
      return (): string => `id-${String(++n)}`;
    })(),
  });
  svc.watchdog = testWatchdog;
  const alpha = {
    name: "alpha",
    roles: ["reviewer"],
    adapter: "claude-acp",
    pricing_mode: "subscription" as const,
    subscription_provider: "anthropic",
  };
  const included = {
    name: INCLUDED,
    roles: ["reviewer"],
    adapter: "stdio-acp",
    pricing_mode: "subscription" as const,
    subscription_provider: "llamactl",
    allowed_project_ids: ["proj"],
  };
  svc.agentRegistry = ["alpha", INCLUDED];
  svc.agentRouting = {
    agents: [alpha, included],
    default_roles: {},
    role_exploration_policy: "ranked-first",
  };
  svc.agentchatConfig = {
    agents: [
      { ...alpha, options: {} },
      { ...included, options: { fsWriteTextFile: false } },
    ],
    prefer_expiring_credit: PreferExpiringCreditConfigSchema.parse({
      mode: policy,
      status_path: statusPath,
      pools: { "review-a": [INCLUDED] },
    }),
  };
  return svc;
}

interface Row {
  to_agent: string;
  expiring_credit: string | null;
  conversation_id: string;
}

function row(svc: Services, handoffId: string): Row | null {
  return svc.db
    .query<
      Row,
      [string]
    >("SELECT to_agent, expiring_credit, conversation_id FROM handoffs WHERE handoff_id = ?")
    .get(handoffId);
}

interface Started {
  status: number;
  handoffId: string | null;
  code: string | null;
  row: Row | null;
}

async function start(
  svc: Services,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Started> {
  const res = await chainsStartRoute(
    new Request("http://x/chains/start", {
      method: "POST",
      headers,
      body: JSON.stringify({
        initial_agent: "reviewer",
        message: "review this change",
        task_type: "review_adversarial",
        task_class: "TRIVIAL",
        project_id: "proj",
        ...extra,
      }),
    }),
    svc,
  );
  const body = (await res.json()) as { handoff_id?: string; error?: { code?: string } };
  const handoffId = body.handoff_id ?? null;
  return {
    status: res.status,
    handoffId,
    code: body.error?.code ?? null,
    row: handoffId === null ? null : row(svc, handoffId),
  };
}

// Frees the pool's seat so a later route is not withheld for work in flight.
function finish(svc: Services, handoffId: string | null): void {
  svc.db.query("UPDATE handoffs SET status = 'completed' WHERE handoff_id = ?").run(handoffId);
}

async function hop(
  svc: Services,
  parent: Started,
  headers: Record<string, string> = {},
): Promise<{ status: number; row: Row | null }> {
  const res = await handoffsCreateRoute(
    new Request("http://x/handoffs", {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: parent.row?.to_agent ?? "alpha",
        to: "reviewer",
        to_role: "reviewer",
        message: "second review pass",
        conversation_id: parent.row?.conversation_id,
        project_id: "proj",
        triggered_by_event_id: "evt-hop",
        parent_handoff_id: parent.handoffId,
      }),
    }),
    svc,
  );
  const body = (await res.json()) as { handoff_id?: string };
  return {
    status: res.status,
    row: body.handoff_id === undefined ? null : row(svc, body.handoff_id),
  };
}

function withheldFactors(svc: Services, handoffId: string | null): unknown[] {
  const decision = svc.db
    .query<
      { factors_json: string },
      [string]
    >("SELECT factors_json FROM routing_decisions WHERE handoff_id = ?")
    .get(handoffId ?? "");
  const factors = JSON.parse(decision?.factors_json ?? "[]") as { name: string }[];
  return factors.filter((factor) => factor.name.startsWith(INCLUDED));
}

describe("chain start with expiring_credit: withhold", () => {
  test("without the field the role route takes the boosted included seat, as today", async () => {
    const started = await start(services());
    expect(started.status).toBe(200);
    expect(started.row).toMatchObject({ to_agent: INCLUDED, expiring_credit: null });
  });

  test("with the field the route ranks as with the policy off and the row keeps the withhold", async () => {
    const off = await start(services("off"));
    const withheld = await start(services(), { expiring_credit: "withhold" });
    expect(withheld.status).toBe(200);
    expect(withheld.row?.to_agent).toBe(off.row?.to_agent ?? "");
    expect(withheld.row).toMatchObject({ to_agent: "alpha", expiring_credit: "withhold" });
  });

  test("the routing decision records the caller's reason", async () => {
    const svc = services();
    svc.taskRouterConfig = TaskRouterConfigSchema.parse({ mode: "auto" });
    svc.modelAliasMap = {};
    const withheld = await start(svc, { expiring_credit: "withhold" });
    expect(withheld.row?.to_agent).toBe("alpha");
    expect(withheldFactors(svc, withheld.handoffId)).toContainEqual({
      name: `${INCLUDED}.expiring_credit_withheld`,
      rawValue: WITHHELD_REASON,
      source: "harness",
    });
  });

  test("any other value is refused", async () => {
    for (const value of ["prefer", "boost", true, null, ""]) {
      const refused = await start(services(), { expiring_credit: value });
      expect(refused.status).toBe(400);
      expect(refused.handoffId).toBeNull();
    }
  });
});

describe("later hops keep the withhold", () => {
  test("a child start under a withheld parent is withheld without asking", async () => {
    const svc = services();
    const parent = await start(svc, { expiring_credit: "withhold" });
    finish(svc, parent.handoffId);
    const child = await start(svc, { parent_handoff_id: parent.handoffId });
    expect(child.row).toMatchObject({ to_agent: "alpha", expiring_credit: "withhold" });
  });

  test("a child start under an unwithheld parent routes as today", async () => {
    const svc = services();
    const parent = await start(svc, { initial_agent: "alpha" });
    finish(svc, parent.handoffId);
    const child = await start(svc, { parent_handoff_id: parent.handoffId });
    expect(child.row).toMatchObject({ to_agent: INCLUDED, expiring_credit: null });
  });

  test("a child request cannot clear it: no value other than withhold is accepted", async () => {
    const svc = services();
    const parent = await start(svc, { expiring_credit: "withhold" });
    finish(svc, parent.handoffId);
    for (const value of [null, false, "prefer", ""]) {
      const child = await start(svc, {
        parent_handoff_id: parent.handoffId,
        expiring_credit: value,
      });
      expect(child.status).toBe(400);
    }
    const child = await start(svc, { parent_handoff_id: parent.handoffId });
    expect(child.row?.expiring_credit).toBe("withhold");
  });

  test("a later start in the same conversation keeps the withhold", async () => {
    const svc = services();
    const first = await start(svc, { conversation_id: "conv-w", expiring_credit: "withhold" });
    finish(svc, first.handoffId);
    const later = await start(svc, { conversation_id: "conv-w" });
    expect(later.row).toMatchObject({
      conversation_id: "conv-w",
      to_agent: "alpha",
      expiring_credit: "withhold",
    });
  });

  test("a start from inside a withheld dispatch keeps the withhold", async () => {
    const svc = services();
    const ambient = await start(svc, { expiring_credit: "withhold" });
    finish(svc, ambient.handoffId);
    const nested = await start(svc, {}, { [AMBIENT_HEADER]: ambient.handoffId ?? "" });
    expect(nested.row).toMatchObject({ to_agent: "alpha", expiring_credit: "withhold" });
    const unrelated = await start(svc, {});
    expect(unrelated.row?.expiring_credit).toBeNull();
  });

  test("a chain hop routed by role keeps the withhold", async () => {
    const svc = services();
    const parent = await start(svc, { initial_agent: "alpha", expiring_credit: "withhold" });
    finish(svc, parent.handoffId);
    const next = await hop(svc, parent);
    expect(next.status).toBe(200);
    expect(next.row).toMatchObject({ to_agent: "alpha", expiring_credit: "withhold" });
  });

  test("a chain hop of an unwithheld chain routes as today", async () => {
    const svc = services();
    const parent = await start(svc, { initial_agent: "alpha" });
    finish(svc, parent.handoffId);
    const next = await hop(svc, parent);
    expect(next.status).toBe(200);
    expect(next.row).toMatchObject({ to_agent: INCLUDED, expiring_credit: null });
  });

  test("a hop of a hop keeps the withhold", async () => {
    const svc = services();
    const root = await start(svc, { initial_agent: "alpha", expiring_credit: "withhold" });
    finish(svc, root.handoffId);
    const first = await hop(svc, root);
    const firstId = svc.db
      .query<
        { handoff_id: string },
        []
      >("SELECT handoff_id FROM handoffs WHERE parent_handoff_id IS NOT NULL ORDER BY ts DESC LIMIT 1")
      .get()?.handoff_id;
    const second = await hop(svc, {
      status: 200,
      handoffId: firstId ?? null,
      code: null,
      row: first.row,
    });
    expect(second.row).toMatchObject({ to_agent: "alpha", expiring_credit: "withhold" });
  });

  test("a retry under a withheld parent keeps the withhold", async () => {
    const svc = services();
    const parent = await start(svc, { expiring_credit: "withhold" });
    svc.db
      .query("UPDATE handoffs SET status = 'failed' WHERE handoff_id = ?")
      .run(parent.handoffId);
    const retry = await start(svc, {
      parent_handoff_id: parent.handoffId,
      conversation_id: parent.row?.conversation_id,
    });
    expect(retry.row).toMatchObject({ to_agent: "alpha", expiring_credit: "withhold" });
  });
});
