import { PLATFORM_SUBSET } from "@penumbra/api-contract";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AttributionDaemon,
  MAESTRO_AGENT,
  ROOT_ATTRIBUTION,
  startAttributionDaemon,
} from "../helpers/attribution-daemon.js";
import {
  bodyFor,
  installReviewProject,
  makeReviewRepo,
  seedImplementer,
} from "../helpers/review-request-fixture.js";
import { seedStoredManifest, storeListedFile } from "../helpers/stored-manifest.js";

interface Answer {
  status: number;
  body: unknown;
}

const CONTRACT_FLAGS = {
  PENUMBRA_CONTRACT_HANDSHAKE: "1",
  PENUMBRA_START_IDEMPOTENCY: "on",
  PENUMBRA_CHAIN_CONTINUE_ENABLED: "1",
  PENUMBRA_ON_DEMAND_REVIEW: "1",
  PENUMBRA_ARTIFACT_MANIFEST: "1",
  PENUMBRA_CONTENT_REVIEW: "1",
};
const REVIEW_KEY = "subset-review-7b1f0c2e94a3";
const CONTENT_REVIEW_KEY = "subset-content-7b1f0c2e94a3";
const CHAIN_KEY = "subset-chain-7b1f0c2e94a3";
const TURN_KEY = "subset-turn-7b1f0c2e94a3";
const TASK_KEY = "subset-task-7b1f0c2e94a34";
const ADHOC_KEY = "subset-adhoc-7b1f0c2e94a3";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function field(answer: Answer, name: string): string {
  const value = (answer.body as Record<string, unknown>)[name];
  if (typeof value !== "string") throw new Error(`no ${name} in ${JSON.stringify(answer.body)}`);
  return value;
}

async function request(
  d: AttributionDaemon,
  method: string,
  path: string,
  body?: unknown,
  key?: string,
): Promise<Answer> {
  const res =
    method === "GET" && path === "/health"
      ? await d.fetch(path)
      : await d.call(method, path, body, undefined, key ? { "Idempotency-Key": key } : {});
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    /* not JSON, e.g. the plain 404 of a route whose flag is off */
  }
  return { status: res.status, body: parsed };
}

/** Calls every PLATFORM_SUBSET route once, the way the platform adapter does. */
async function driveSubset(d: AttributionDaemon): Promise<Map<string, Answer>> {
  const live = new Map<string, Answer>();
  const call = async (
    id: string,
    method: string,
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<Answer> => {
    const answer = await request(d, method, path, body, key);
    live.set(id, answer);
    return answer;
  };

  await call("health", "GET", "/health");

  const start = {
    initial_agent: MAESTRO_AGENT,
    message: "platform subset",
    attribution: ROOT_ATTRIBUTION,
  };
  const started = await call("chains.start", "POST", "/chains/start", start, CHAIN_KEY);
  await call("chains.start.replay", "POST", "/chains/start", start, CHAIN_KEY);
  await call("chains.list", "GET", `/chains?attribution.session=${ROOT_ATTRIBUTION.session}`);
  await call("handoffs.get", "GET", `/handoffs/${field(started, "handoff_id")}`);
  // The stored manifest of an attempt that ended (emission itself is covered
  // by the artifact manifest route tests).
  seedStoredManifest(d.services, field(started, "handoff_id"), ROOT_ATTRIBUTION);
  await call(
    "handoffs.artifact_manifest",
    "GET",
    `/handoffs/${field(started, "handoff_id")}/artifact-manifest`,
  );

  // A follow-up turn needs every handoff in the conversation to be terminal.
  d.services.db
    .query("UPDATE handoffs SET status = 'completed' WHERE handoff_id = ?")
    .run(field(started, "handoff_id"));
  const turns = `/conversations/${encodeURIComponent(field(started, "conversation_id"))}/turns`;
  const followUp = { message: "platform subset follow-up", attribution: ROOT_ATTRIBUTION };
  await call("conversations.turns", "POST", turns, followUp, TURN_KEY);
  await call("conversations.turns.replay", "POST", turns, followUp, TURN_KEY);

  const filing = {
    prompt: "platform subset",
    created_by_kind: "human",
    created_by_id: "op",
    attribution: ROOT_ATTRIBUTION,
  };
  const filed = await call("tasks.create", "POST", "/tasks", filing, TASK_KEY);
  await call("tasks.create.replay", "POST", "/tasks", filing, TASK_KEY);
  await call("tasks.get", "GET", `/tasks/${field(filed, "task_id")}`);

  const adhoc = {
    message: "platform subset session",
    agent_id: MAESTRO_AGENT,
    wall_clock_budget_ms: 600_000,
    cost_budget_cents: 50,
    sub_dispatch_budget: 5,
  };
  await call("maestro.sessions.adhoc", "POST", "/maestro/sessions/adhoc", adhoc, ADHOC_KEY);
  await call("maestro.sessions.adhoc.replay", "POST", "/maestro/sessions/adhoc", adhoc, ADHOC_KEY);

  // A completed implementer with an open lane in a project whose repository
  // holds its branch, and a reviewer seat that can enforce review_readonly.
  const repo = makeReviewRepo();
  try {
    installReviewProject(d.services, repo.repo);
    seedImplementer(d.services);
    const review = { ...bodyFor(repo), attribution: ROOT_ATTRIBUTION };
    await call("reviews.create", "POST", "/reviews", review, REVIEW_KEY);
    await call("reviews.create.replay", "POST", "/reviews", review, REVIEW_KEY);
    // A content review of a file another completed handoff's manifest lists,
    // once the patch review has ended.
    d.services.db
      .query(
        "UPDATE handoffs SET status = 'completed' WHERE chain_task_type = 'review_adversarial'",
      )
      .run();
    seedImplementer(d.services, { handoffId: "content-implementation", laneId: "lane-content" });
    const digest = storeListedFile(d.services, repo.repo, "content-implementation", "north,12\n");
    const content = {
      implementer_handoff: "content-implementation",
      target: { kind: "content", sha256: digest },
      attribution: ROOT_ATTRIBUTION,
    };
    await call("reviews.create.content", "POST", "/reviews", content, CONTENT_REVIEW_KEY);
  } finally {
    repo.dispose();
  }
  return live;
}

interface Shape {
  route: string;
  status: number | null;
  issues: string[];
}

function shape(route: (typeof PLATFORM_SUBSET)[number], answer: Answer | undefined): Shape {
  if (answer === undefined) return { route: route.id, status: null, issues: ["not called"] };
  const parsed = route.schema.safeParse(answer.body);
  const issues = parsed.success
    ? []
    : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  return { route: route.id, status: answer.status, issues };
}

test("the scenario calls every platform subset route", async () => {
  daemon = startAttributionDaemon({ flag: true, env: CONTRACT_FLAGS });
  const live = await driveSubset(daemon);
  expect([...live.keys()].sort()).toEqual(PLATFORM_SUBSET.map((r) => r.id).sort());
});

test("every platform subset route answers in its subset shape with every contract flag on", async () => {
  daemon = startAttributionDaemon({ flag: true, env: CONTRACT_FLAGS });
  const live = await driveSubset(daemon);
  for (const route of PLATFORM_SUBSET) {
    expect(shape(route, live.get(route.id))).toEqual({
      route: route.id,
      status: route.status,
      issues: [],
    });
  }
  const chains = (live.get("chains.list")?.body as { chains: unknown[] }).chains;
  expect(chains).toHaveLength(1);
});

// Features the daemon advertises whatever its flags.
const ALWAYS_ON = new Set(["expiring_credit_withhold", "isolation_requirement", "inference_scope"]);

test("routes that need no flagged contract feature keep their subset shape with the start flags off", async () => {
  daemon = startAttributionDaemon({ flag: false, env: { PENUMBRA_CONTRACT_HANDSHAKE: "1" } });
  const live = await driveSubset(daemon);
  const featureFree = PLATFORM_SUBSET.filter((r) => r.features.every((f) => ALWAYS_ON.has(f)));
  expect(featureFree.map((r) => r.id)).toEqual([
    "health",
    "tasks.create",
    "maestro.sessions.adhoc",
  ]);
  for (const route of featureFree) {
    expect(shape(route, live.get(route.id))).toEqual({
      route: route.id,
      status: route.status,
      issues: [],
    });
  }
});

function subsetRoute(id: string): (typeof PLATFORM_SUBSET)[number] {
  const route = PLATFORM_SUBSET.find((r) => r.id === id);
  if (route === undefined) throw new Error(`no platform subset route ${id}`);
  return route;
}

test("start replays rebuilt from the row after a restart lost the stored response keep their subset shape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "platform-subset-rebuild-"));
  const store = { dbPath: join(dir, "db.sqlite"), uuid: randomUUID };
  try {
    const before = startAttributionDaemon({ flag: true, env: CONTRACT_FLAGS, ...store });
    daemon = before;
    const start = {
      initial_agent: MAESTRO_AGENT,
      message: "platform subset",
      attribution: ROOT_ATTRIBUTION,
    };
    const started = await request(before, "POST", "/chains/start", start, CHAIN_KEY);
    expect(started.status).toBe(200);
    const priorId = field(started, "handoff_id");
    // A finished prior turn whose agent session can be loaded, so the plan the
    // replay has to rebuild is a resume, not the default replay.
    before.services.db
      .query("UPDATE handoffs SET status = 'completed', worker_id = 'w-1' WHERE handoff_id = ?")
      .run(priorId);
    before.services.dispatchEventLog.record({
      handoff_id: priorId,
      worker_id: "w-1",
      source: "worker",
      kind: "acp.session.start",
      ts: "2026-12-01T12:00:00.000Z",
      meta: { adapter: "stdio-acp", session_id: "sess-rebuild", load_session: true },
    });
    const turns = `/conversations/${encodeURIComponent(field(started, "conversation_id"))}/turns`;
    const followUp = { message: "platform subset follow-up", attribution: ROOT_ATTRIBUTION };
    const turned = await request(before, "POST", turns, followUp, TURN_KEY);
    expect(turned.status).toBe(201);
    const continuation = (turned.body as { continuation?: Record<string, unknown> }).continuation;
    expect(continuation).toMatchObject({ planned: "resume", agent_session_id: "sess-rebuild" });
    expect(typeof continuation?.branch_base).toBe("string");

    // The daemon stopped after each chain start committed and before it
    // stored the response.
    before.services.db
      .query(
        "UPDATE handoffs SET idempotency_response_json = NULL WHERE idempotency_key IS NOT NULL",
      )
      .run();
    before.stop();
    const after = startAttributionDaemon({ flag: true, env: CONTRACT_FLAGS, ...store });
    daemon = after;

    const replays = {
      "chains.start.replay": await request(after, "POST", "/chains/start", start, CHAIN_KEY),
      "conversations.turns.replay": await request(after, "POST", turns, followUp, TURN_KEY),
    };
    for (const [id, answer] of Object.entries(replays)) {
      const route = subsetRoute(id);
      expect(shape(route, answer)).toEqual({ route: id, status: route.status, issues: [] });
    }
    const original = turned.body as Record<string, unknown>;
    expect(replays["conversations.turns.replay"].body).toEqual({
      conversation_id: original.conversation_id,
      handoff_id: original.handoff_id,
      branch_name: original.branch_name,
      attribution: original.attribution,
      continuation,
      idempotent: true,
    });
    const handoffs = after.services.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM handoffs")
      .get();
    expect(handoffs?.n).toBe(2);
  } finally {
    daemon?.stop();
    daemon = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
});
