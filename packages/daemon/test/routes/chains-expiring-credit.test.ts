import { PreferExpiringCreditConfigSchema } from "@penumbra/config";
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

const testWatchdog: Watchdog = {
  recordHeartbeat: () => undefined,
  hasActiveWorker: () => true,
  getStaleWorkers: () => [],
  getStaleHeartbeatAges: () => [],
  tick: () => Promise.resolve(),
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penumbra-chains-expiring-credit-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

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

function services(policy: "off" | "capable_roles"): Services {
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

async function startReview(svc: Services, projectId: string): Promise<string | null> {
  const res = await chainsStartRoute(
    new Request("http://x/chains/start", {
      method: "POST",
      body: JSON.stringify({
        initial_agent: "reviewer",
        message: "review this change",
        task_type: "review_adversarial",
        task_class: "TRIVIAL",
        project_id: projectId,
      }),
    }),
    svc,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { handoff_id: string };
  return (
    svc.db
      .query<
        { to_agent: string | null },
        [string]
      >("SELECT to_agent FROM handoffs WHERE handoff_id = ?")
      .get(body.handoff_id)?.to_agent ?? null
  );
}

describe("POST /chains/start with prefer_expiring_credit", () => {
  test("policy off keeps the role route on the higher-ranked seat", async () => {
    expect(await startReview(services("off"), "proj")).toBe("alpha");
  });

  test("policy on dispatches the role to the included seat with expiring credit", async () => {
    expect(await startReview(services("capable_roles"), "proj")).toBe(INCLUDED);
  });

  test("a project outside the seat's allowlist still routes to the ordinary seat", async () => {
    expect(await startReview(services("capable_roles"), "elsewhere")).toBe("alpha");
  });

  test("a burst does not pile onto the included seat: the next route sees the queued one", async () => {
    const svc = services("capable_roles");
    expect(await startReview(svc, "proj")).toBe(INCLUDED);
    expect(await startReview(svc, "proj")).toBe("alpha");
    expect(await startReview(svc, "proj")).toBe("alpha");
  });
});
