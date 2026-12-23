import type { HandoffContinuation } from "@penumbra/api-contract";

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

import { chainsStartRoute, chainStartFromInput, chainStartInternal } from "@src/routes/chains.js";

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

interface StartOutcome {
  status: number;
  code: string | null;
  toAgent: string | null;
}

async function start(
  svc: Services,
  projectId: string,
  extra: Record<string, unknown> = {},
): Promise<StartOutcome> {
  const res = await chainsStartRoute(
    new Request("http://x/chains/start", {
      method: "POST",
      body: JSON.stringify({
        initial_agent: "reviewer",
        message: "review this change",
        task_type: "review_adversarial",
        task_class: "TRIVIAL",
        project_id: projectId,
        ...extra,
      }),
    }),
    svc,
  );
  const body = (await res.json()) as { handoff_id?: string; error?: { code?: string } };
  const toAgent =
    body.handoff_id === undefined
      ? null
      : (svc.db
          .query<
            { to_agent: string | null },
            [string]
          >("SELECT to_agent FROM handoffs WHERE handoff_id = ?")
          .get(body.handoff_id)?.to_agent ?? null);
  return { status: res.status, code: body.error?.code ?? null, toAgent };
}

async function startReview(svc: Services, projectId: string): Promise<string | null> {
  const outcome = await start(svc, projectId);
  expect(outcome.status).toBe(200);
  return outcome.toAgent;
}

// A parent whose dispatch the provider's classifier declined, so the next
// chain_start under it runs the classifier-decline fallback.
function seedDeclinedParent(svc: Services): string {
  const parent = "parent-classifier-declined";
  svc.handoffWriter.createApproved({
    handoff_id: parent,
    ts: NOW,
    project_id: null,
    conversation_id: "conv-parent",
    from: "user",
    to: "maestro",
    to_role: null,
    message: "parent dispatch",
    triggered_by_event_id: null,
    resolved_by: "test",
    resolved_at: NOW,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
    branch_base: null,
  });
  svc.db.query("UPDATE handoffs SET status = 'completed' WHERE handoff_id = ?").run(parent);
  svc.dispatchEventLog.record({
    handoff_id: parent,
    worker_id: "worker-1",
    source: "worker",
    kind: "dispatch.end",
    ts: NOW,
    meta: { status: "error", classifier_declined: true, decline_reason: "provider_safety_refusal" },
  });
  return parent;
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

  test("a parallel fan-out sends at most one start to the included seat", async () => {
    const svc = services("capable_roles");
    const agents = await Promise.all(Array.from({ length: 5 }, () => startReview(svc, "proj")));
    expect(agents.filter((agent) => agent === INCLUDED)).toHaveLength(1);
    expect(agents.filter((agent) => agent === "alpha")).toHaveLength(4);
  });

  test("a start refused after routing releases its slot for the next start", async () => {
    const svc = services("capable_roles");
    // cwd_override outside a workflow dispatch is refused after the route is chosen.
    const refused = await chainStartInternal(
      {
        initial_agent: "reviewer",
        message: "review this change",
        task_type: "review_adversarial",
        task_class: "TRIVIAL",
        project_id: "proj",
        cwd_override: join(dir, "not-a-scratch"),
      },
      svc,
    );
    const body = (await refused.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("cwd_override_requires_workflow_dispatch");
    expect(await startReview(svc, "proj")).toBe(INCLUDED);
  });

  test("a follow-up turn refused by its continuation plan after routing releases its slot", async () => {
    const svc = services("capable_roles");
    // The prior turn ran on alpha; the route picks the included seat, so a
    // resume that is required cannot be honoured.
    const continuation: HandoffContinuation = {
      v: 1,
      continues_handoff_id: "prior-turn",
      resume: "require",
      agent: "alpha",
      agent_session_id: "sess-prior",
      planned: "resume",
      reason: null,
    };
    const refused = await chainStartFromInput(
      {
        initial_agent: "reviewer",
        message: "review this change",
        task_type: "review_adversarial",
        task_class: "TRIVIAL",
        project_id: "proj",
      },
      svc,
      { applyMaestroBudgetGate: true, requireActiveWorker: true, continuation },
    );
    const body = (await refused.json()) as { error?: { code?: string } };
    expect(refused.status).toBe(409);
    expect(body.error?.code).toBe("resume_unsupported");
    expect(await startReview(svc, "proj")).toBe(INCLUDED);
  });
});

describe("classifier-decline fallback with prefer_expiring_credit", () => {
  test("outside the seat's allowlist the fallback outcome is the same with the policy on or off", async () => {
    const outcomes: StartOutcome[] = [];
    for (const policy of ["off", "capable_roles"] as const) {
      const svc = services(policy);
      outcomes.push(await start(svc, "elsewhere", { parent_handoff_id: seedDeclinedParent(svc) }));
    }
    expect(outcomes[0]).toEqual({ status: 200, code: null, toAgent: "alpha" });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  test("inside the seat's allowlist a retry under a declined parent is not credit-steered", async () => {
    const outcomes: StartOutcome[] = [];
    for (const policy of ["off", "capable_roles"] as const) {
      const svc = services(policy);
      outcomes.push(await start(svc, "proj", { parent_handoff_id: seedDeclinedParent(svc) }));
    }
    expect(outcomes[0]).toEqual({ status: 200, code: null, toAgent: "alpha" });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  test("an exact scoped-seat dispatch is refused the same way with the policy on or off", async () => {
    const outcomes: StartOutcome[] = [];
    for (const policy of ["off", "capable_roles"] as const) {
      const svc = services(policy);
      outcomes.push(
        await start(svc, "proj", {
          initial_agent: INCLUDED,
          parent_handoff_id: seedDeclinedParent(svc),
        }),
      );
    }
    expect(outcomes[0]).toEqual({ status: 503, code: "scoped_fallback_denied", toAgent: null });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });
});
