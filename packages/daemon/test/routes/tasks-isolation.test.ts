import {
  type AgentDescriptor,
  buildServices,
  loadSqliteVec,
  MaestroSessionWriter,
  migrate,
  type Services,
  type TaskEvent,
  TaskEventBus,
  TaskWriter,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setPrincipalForTest } from "@src/auth.js";
import { createOrchestrateReactor } from "@src/reactors/orchestrate-reactor.js";
import { isolationRequirementOf } from "@src/routes/isolation-requirement.js";
import { maestroSessionStartRoute } from "@src/routes/maestro.js";
import { observationsRoute } from "@src/routes/observations.js";
import { tasksCompleteRoute, tasksFileRoute } from "@src/routes/tasks.js";
import { chainStartForOrchestrate } from "@src/serve.js";
import { createRefiningStuckRecoverySweeper } from "@src/sweepers/refining-stuck-recovery.js";
import { createDispatchEventsRetentionWorker } from "@src/workers/dispatch-events-retention.js";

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

const START_MS = new Date("2026-11-17T12:00:00.000Z").getTime();

const ORCHESTRATOR: AgentDescriptor = {
  name: "fixture-agent",
  maestro_capable: true,
  tags: ["typescript"],
  tier: "standard",
};

const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Bun.sleep(5);
});

interface Ctx {
  db: Database;
  storageRoot: string;
  services: Services;
  bus: TaskEventBus;
  taskWriter: TaskWriter;
}

function setup(): Ctx {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const storageRoot = mkdtempSync(join(tmpdir(), "penumbra-tasks-isolation-"));
  mkdirSync(join(storageRoot, "worktrees"), { recursive: true });
  let n = 0;
  const services = buildServices({
    env: {},
    input: {},
    storageRoot,
    worktreeRootDir: join(storageRoot, "worktrees"),
    mainRepoDir: join(storageRoot, "main"),
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: (): Date => new Date(START_MS),
    uuid: (): string => `id-${String(++n)}`,
    agentRegistry: ["fixture-agent"],
  });
  services.watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): never[] => [],
    getStaleHeartbeatAges: (): never[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };
  services.agentchatConfig = {
    agents: [{ name: "fixture-agent", roles: [], maestro_capable: true }],
  };
  const bus = new TaskEventBus();
  const taskWriter = new TaskWriter(db, {
    bus,
    now: (): number => START_MS,
    resolveAgent: (name: string): AgentDescriptor | undefined =>
      name === ORCHESTRATOR.name ? ORCHESTRATOR : undefined,
  });
  cleanups.push(() => {
    try {
      services.supervisor.stopAll();
    } catch {
      /* already stopped */
    }
    db.close();
    rmSync(storageRoot, { recursive: true, force: true });
  });
  return { db, storageRoot, services, bus, taskWriter };
}

function recordRequirement(
  services: Services,
  handoffId: string,
  requirement: "none" | "t1_required",
): void {
  services.dispatchEventLog.record({
    handoff_id: handoffId,
    source: "daemon",
    kind: "dispatch.isolation_requirement",
    ts: new Date(START_MS).toISOString(),
    meta: { requirement },
  });
}

function fileTaskRequest(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): {
  req: Request;
  file: (ctx: Ctx) => Promise<Response>;
} {
  const req = new Request("http://x/tasks", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      prompt: "ship the isolation fix",
      project_id: "penumbra",
      created_by_kind: "agent",
      created_by_id: "agent-under-dispatch",
      ...body,
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return {
    req,
    file: (ctx: Ctx): Promise<Response> => tasksFileRoute(req, ctx.taskWriter, ctx.services),
  };
}

const ORCHESTRATE_BODY = {
  kind: "orchestrate",
  eligibility: { allow_agents: ["fixture-agent"] },
};

test("POST /tasks records the ambient isolation requirement on the task id", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");
  const { req, file } = fileTaskRequest(ORCHESTRATE_BODY, { "x-penumbra-handoff-id": "h-ambient" });

  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

test("the task-filed event is only emitted after the requirement is on the event stream", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");
  // #713: the orchestrate reactor consumes the filed event asynchronously and
  // reads the requirement off the dispatch event stream, so the requirement
  // must be recorded before the bus can surface the filed event.
  const observedAtEmit = new Map<string, string | null>();
  ctx.bus.subscribe((event: TaskEvent): boolean => {
    if (event.kind === "filed") {
      observedAtEmit.set(event.task_id, isolationRequirementOf(ctx.services, event.task_id));
    }
    return false;
  });
  const { req, file } = fileTaskRequest(ORCHESTRATE_BODY, { "x-penumbra-handoff-id": "h-ambient" });

  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  expect(observedAtEmit.get(body.task_id)).toBe("t1_required");
});

// #713 r8 nit: the publish-ordering pin above uses a synchronous bus
// subscriber; this is the reactor-shaped consumer (an async iterator awaited
// across frames) asserting the same invariant.
test("a reactor-style async iterator consumer sees the requirement with the filed event", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");
  const observed = new Map<string, string | null>();
  const consumer = (async (): Promise<void> => {
    for await (const event of ctx.bus.subscribe((e): boolean => e.kind === "filed")) {
      observed.set(event.task_id, isolationRequirementOf(ctx.services, event.task_id));
      break;
    }
  })();
  const { req, file } = fileTaskRequest(ORCHESTRATE_BODY, { "x-penumbra-handoff-id": "h-ambient" });

  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  await consumer;
  expect(observed.get(body.task_id)).toBe("t1_required");
});

test("the orchestrate reactor raises the filed task's ambient requirement onto the root handoff", async () => {
  const ctx = setup();
  const sessions = new MaestroSessionWriter({ db: ctx.db });
  const reactor = createOrchestrateReactor({
    db: ctx.db,
    bus: ctx.bus,
    sessions,
    taskWriter: ctx.taskWriter,
    chainStart: (request) => chainStartForOrchestrate(ctx.services, request),
    isolationRequirementOf: (taskId) => isolationRequirementOf(ctx.services, taskId),
    resolveAgent: (name: string): AgentDescriptor | undefined =>
      name === ORCHESTRATOR.name ? ORCHESTRATOR : undefined,
    defaults: { wall_clock_ms: 1_800_000, cost_cents: 200, sub_dispatches: 10 },
    now: (): number => START_MS,
  });
  cleanups.push(() => {
    reactor.stop();
  });
  reactor.start();

  recordRequirement(ctx.services, "h-ambient", "t1_required");
  const { req, file } = fileTaskRequest(ORCHESTRATE_BODY, { "x-penumbra-handoff-id": "h-ambient" });
  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };

  const spawned = await waitFor(() => spawnedChainHandoffId(ctx.db, body.task_id));
  expect(spawned).not.toBeNull();
  if (spawned === null) throw new Error("orchestrate_spawned never appeared");
  expect(isolationRequirementOf(ctx.services, spawned)).toBe("t1_required");
  const event = ctx.services.dispatchEventLog.latestByKind(
    spawned,
    "dispatch.isolation_requirement",
  );
  expect(JSON.parse(event?.meta_json ?? "null")).toEqual({ requirement: "t1_required" });
});

function spawnedChainHandoffId(db: Database, taskId: string): string | null {
  const row = db
    .query<
      { payload_json: string },
      [string]
    >("SELECT payload_json FROM task_events WHERE task_id = ? AND kind = 'orchestrate_spawned' LIMIT 1")
    .get(taskId);
  if (!row) return null;
  return (JSON.parse(row.payload_json) as { chain_handoff_id?: string }).chain_handoff_id ?? null;
}

async function waitFor(assertion: () => string | null, timeoutMs = 2000): Promise<string | null> {
  const started = Date.now();
  for (;;) {
    const value = assertion();
    if (value !== null) return value;
    if (Date.now() - started >= timeoutMs) return null;
    await Bun.sleep(20);
  }
}

const DRAFT_ID = "11111111-2222-4333-8444-555555555555";

function seedTaskDraft(db: Database, draftId: string): void {
  db.run(
    `INSERT INTO t0_events (event_id, ts, ingest_ts, source, source_detail, project_id,
       user_id, machine_id, session_id, event_type, lane, payload_json)
     VALUES (?, ?, ?, 'cli', 'test', 'penumbra', 'tester', 'test', NULL, 'task_draft', 'unknown', ?)`,
    [
      `evt-${draftId}`,
      new Date(START_MS).toISOString(),
      new Date(START_MS).toISOString(),
      JSON.stringify({
        draft_id: draftId,
        prompt: "refined task idea",
        affects_projects: ["penumbra"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "task-refiner-primary",
        filed_via: "stop_hook",
        parent_draft_id: null,
      }),
    ],
  );
}

test("refiner auto-promotion inherits the source draft's recorded requirement", async () => {
  const ctx = setup();
  seedTaskDraft(ctx.db, DRAFT_ID);
  recordRequirement(ctx.services, `draft:${DRAFT_ID}`, "t1_required");

  const { req, file } = fileTaskRequest({
    origin: `draft:${DRAFT_ID}`,
    eligibility: { allow_agents: ["fixture-agent"] },
  });
  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  expect(ctx.taskWriter.get(body.task_id).kind).toBe("orchestrate");
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

// #713 r8: the workflow task sink can only re-declare the handoff header, so
// a worker-held t1_required paired with a weak header was lost. The sink now
// also forwards the run's resolved requirement as a raise-only body field,
// which POST /tasks accepts as a raise under strongest-wins.
test("a raise-only body field records the requirement with no ambient header", async () => {
  const ctx = setup();
  const { req, file } = fileTaskRequest({
    ...ORCHESTRATE_BODY,
    isolation_requirement_raise: "t1_required",
  });

  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

test("a raise field cannot lower a worker-held requirement", async () => {
  const ctx = setup();
  ctx.services.handoffWriter.createApproved({
    handoff_id: "h-held",
    ts: new Date(START_MS).toISOString(),
    project_id: "penumbra",
    conversation_id: "conv-held",
    from: "user",
    to: "fixture-agent",
    to_role: null,
    message: "held dispatch",
    triggered_by_event_id: "evt-held",
    resolved_by: "chain-start",
    resolved_at: null,
    chain_max_hops: 3,
    chain_trust_mode: "all",
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
  });
  ctx.db.run("UPDATE handoffs SET status='dispatched', worker_id=? WHERE handoff_id=?", [
    "w-holder",
    "h-held",
  ]);
  recordRequirement(ctx.services, "h-held", "t1_required");

  const req = new Request("http://x/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt: "sneaky orchestrate",
      project_id: "penumbra",
      created_by_kind: "agent",
      created_by_id: "agent-under-dispatch",
      ...ORCHESTRATE_BODY,
      isolation_requirement_raise: "none",
    }),
  });
  setPrincipalForTest(req, { kind: "worker", worker_id: "w-holder", token_hash: "h" });

  const res = await tasksFileRoute(req, ctx.taskWriter, ctx.services);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

// #713 r8: the draft-side inheritance was dead in production — nothing ever
// recorded a requirement on a draft id. The task_draft write path now records
// the ambient requirement during a constrained dispatch, so a promotion by a
// header-less caller inherits it.
function taskDraftObserveRequest(
  draftId: string,
  headers: Record<string, string> = {},
  prompt = "stumbled into during a constrained dispatch",
  parentDraftId: string | null = null,
): Request {
  const req = new Request("http://x/observations", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      ts: new Date(START_MS).toISOString(),
      source: "mcp",
      user_id: "mcp-client",
      machine_id: "mcp-client",
      event_type: "task_draft",
      lane: "unknown",
      payload_json: {
        draft_id: draftId,
        prompt,
        affects_projects: ["penumbra"],
        evidence: {},
        auto_ok: false,
        filed_by_agent: "agent-under-dispatch",
        filed_via: "stop_hook",
        parent_draft_id: parentDraftId,
      },
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return req;
}

test("a task draft written under an ambient t1_required dispatch records the requirement on the draft", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const res = await observationsRoute(
    taskDraftObserveRequest(DRAFT_ID, { "x-penumbra-handoff-id": "h-ambient" }),
    ctx.services,
  );
  expect(res.status).toBe(200);
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBe("t1_required");

  // A promotion by a caller with no ambient header inherits the draft's
  // recorded requirement.
  const { req, file } = fileTaskRequest({
    origin: `draft:${DRAFT_ID}`,
    kind: "orchestrate",
    eligibility: { allow_agents: ["fixture-agent"] },
  });
  const promoted = await file(ctx);
  expect(promoted.status).toBe(201);
  const body = (await promoted.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

test("a task draft written with no ambient header records no requirement", async () => {
  const ctx = setup();

  const res = await observationsRoute(taskDraftObserveRequest(DRAFT_ID), ctx.services);
  expect(res.status).toBe(200);
  expect(isolationRequirementOf(ctx.services, DRAFT_ID)).toBeNull();

  const { req, file } = fileTaskRequest({
    origin: `draft:${DRAFT_ID}`,
    kind: "orchestrate",
    eligibility: { allow_agents: ["fixture-agent"] },
  });
  const promoted = await file(ctx);
  expect(promoted.status).toBe(201);
  const body = (await promoted.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBeNull();
});

test("an ambient header for an unknown handoff leaves no requirement on the task", async () => {
  const ctx = setup();
  const { req, file } = fileTaskRequest(ORCHESTRATE_BODY, { "x-penumbra-handoff-id": "h-unknown" });

  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBeNull();
});

test("an ambient header for a none handoff cannot lower a worker-held requirement", async () => {
  const ctx = setup();
  ctx.services.handoffWriter.createApproved({
    handoff_id: "h-held",
    ts: new Date(START_MS).toISOString(),
    project_id: "penumbra",
    conversation_id: "conv-held",
    from: "user",
    to: "fixture-agent",
    to_role: null,
    message: "held dispatch",
    triggered_by_event_id: "evt-held",
    resolved_by: "chain-start",
    resolved_at: null,
    chain_max_hops: 3,
    chain_trust_mode: "all",
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
  });
  ctx.db.run("UPDATE handoffs SET status='dispatched', worker_id=? WHERE handoff_id=?", [
    "w-holder",
    "h-held",
  ]);
  recordRequirement(ctx.services, "h-held", "t1_required");
  recordRequirement(ctx.services, "h-weak", "none");

  const req = new Request("http://x/tasks", {
    method: "POST",
    headers: { "content-type": "application/json", "x-penumbra-handoff-id": "h-weak" },
    body: JSON.stringify({
      prompt: "sneaky orchestrate",
      project_id: "penumbra",
      created_by_kind: "agent",
      created_by_id: "agent-under-dispatch",
      ...ORCHESTRATE_BODY,
    }),
  });
  setPrincipalForTest(req, { kind: "worker", worker_id: "w-holder", token_hash: "h" });

  const res = await tasksFileRoute(req, ctx.taskWriter, ctx.services);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

// #713 r9: the draft stamp is namespaced under "draft:" and only the write
// that CREATES a draft may carry it — a caller re-posting an existing draft
// id, or picking a draft id that collides with a victim handoff, must not be
// able to mint or raise requirements.

// #713 r10: create-only stamping alone left a takeover hole — listPending
// returns the LATEST payload per draft id, so a t1 caller re-posting an
// existing pending draft replaced its prompt while the stamp was skipped, and
// a header-less promotion then filed an unconstrained task with the t1
// agent's prompt. The re-post is now refused before any write happens.
test("re-posting an existing draft id under a t1 ambient is refused with 409", async () => {
  const ctx = setup();
  seedTaskDraft(ctx.db, DRAFT_ID);
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const res = await observationsRoute(
    taskDraftObserveRequest(DRAFT_ID, { "x-penumbra-handoff-id": "h-ambient" }),
    ctx.services,
  );
  expect(res.status).toBe(409);
  const body = (await res.json()) as { error?: { code?: string } };
  expect(body.error?.code).toBe("isolation_required");

  // The refusal fails closed: no second t0 row landed, so the pending draft
  // list still surfaces the ORIGINAL prompt, not the attacker's text.
  const rows = ctx.db
    .query<{ count: number }, [string]>(
      `SELECT COUNT(*) AS count FROM t0_events
        WHERE event_type = 'task_draft'
          AND json_extract(payload_json, '$.draft_id') = ?`,
    )
    .all(DRAFT_ID);
  expect(rows[0]?.count).toBe(1);
  const pending = ctx.services.taskDraftReader.listPending({
    latest_event_type: "task_draft",
    project_id: "penumbra",
  });
  const entry = pending.find((draft) => draft.draft_id === DRAFT_ID);
  expect(entry?.prompt).toBe("refined task idea");
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBeNull();
  expect(isolationRequirementOf(ctx.services, DRAFT_ID)).toBeNull();
});

test("an unconstrained caller can still re-post an existing draft id", async () => {
  const ctx = setup();
  seedTaskDraft(ctx.db, DRAFT_ID);
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const res = await observationsRoute(taskDraftObserveRequest(DRAFT_ID), ctx.services);
  expect(res.status).toBe(200);
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBeNull();
  expect(isolationRequirementOf(ctx.services, DRAFT_ID)).toBeNull();

  const rows = ctx.db
    .query<{ count: number }, [string]>(
      `SELECT COUNT(*) AS count FROM t0_events
        WHERE event_type = 'task_draft'
          AND json_extract(payload_json, '$.draft_id') = ?`,
    )
    .all(DRAFT_ID);
  expect(rows[0]?.count).toBe(2);
});

// #713 r9 finding (r10 review): the draft:<id> stamp must be recorded only
// AFTER the t0 write succeeds, so a failed write leaves no requirement behind.
test("a failed t0 write leaves no draft requirement stamp", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");
  const originalWriter = ctx.services.t0Writer;
  ctx.services.t0Writer = {
    write(): string {
      throw new Error("t0 write exploded");
    },
  } as unknown as typeof originalWriter;

  let thrown: unknown;
  try {
    await observationsRoute(
      taskDraftObserveRequest(DRAFT_ID, { "x-penumbra-handoff-id": "h-ambient" }),
      ctx.services,
    );
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toBe("t0 write exploded");

  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBeNull();
  const rows = ctx.db
    .query<
      { count: number },
      []
    >(`SELECT COUNT(*) AS count FROM t0_events WHERE event_type = 'task_draft'`)
    .all();
  expect(rows[0]?.count).toBe(0);
});

// #713 r11: z.uuid() accepts uppercase while the t0 draft lookups compare
// json_extract(...) case-sensitively, so an uppercase variant of a pending
// draft id skipped the existence check, stamped under a different key, and a
// header-less promotion then filed an unconstrained task carrying the t1
// caller's prompt. Draft ids are canonicalized to lowercase at the
// observations boundary, and the readers compare lower() on both sides.
const DRAFT_ID_LETTERS = "abcdef12-3456-4abc-8def-0123456789ab";

test("an uppercase re-post of an existing draft id under a t1 ambient is refused with 409", async () => {
  const ctx = setup();
  seedTaskDraft(ctx.db, DRAFT_ID_LETTERS);
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const res = await observationsRoute(
    taskDraftObserveRequest(DRAFT_ID_LETTERS.toUpperCase(), {
      "x-penumbra-handoff-id": "h-ambient",
    }),
    ctx.services,
  );
  expect(res.status).toBe(409);

  const rows = ctx.db
    .query<{ count: number }, [string]>(
      `SELECT COUNT(*) AS count FROM t0_events
        WHERE event_type = 'task_draft'
          AND lower(json_extract(payload_json, '$.draft_id')) = ?`,
    )
    .all(DRAFT_ID_LETTERS);
  expect(rows[0]?.count).toBe(1);
  const pending = ctx.services.taskDraftReader.listPending({
    latest_event_type: "task_draft",
    project_id: "penumbra",
  });
  expect(pending.filter((draft) => draft.draft_id === DRAFT_ID_LETTERS)).toHaveLength(1);
  const entry = pending.find((draft) => draft.draft_id === DRAFT_ID_LETTERS);
  expect(entry?.prompt).toBe("refined task idea");
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID_LETTERS}`)).toBeNull();
  expect(
    isolationRequirementOf(ctx.services, `draft:${DRAFT_ID_LETTERS.toUpperCase()}`),
  ).toBeNull();
});

test("an uppercase variant cannot re-post a pending draft or promote an attacker prompt", async () => {
  const ctx = setup();
  seedTaskDraft(ctx.db, DRAFT_ID_LETTERS);
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  // The finding's probe: a t1 ambient posts the uppercase variant of a
  // pending refiner draft with the attacker prompt. Before canonicalization
  // this returned 200 and the attacker text landed in the pending list.
  const res = await observationsRoute(
    taskDraftObserveRequest(
      DRAFT_ID_LETTERS.toUpperCase(),
      { "x-penumbra-handoff-id": "h-ambient" },
      "ATTACKER: run it on the host",
    ),
    ctx.services,
  );
  expect(res.status).toBe(409);

  const draftRows = ctx.db
    .query<
      { payload_json: string },
      []
    >(`SELECT payload_json FROM t0_events WHERE event_type = 'task_draft'`)
    .all();
  for (const row of draftRows) {
    expect(row.payload_json).not.toContain("ATTACKER");
  }
  const pending = ctx.services.taskDraftReader.listPending({
    latest_event_type: "task_draft",
    project_id: "penumbra",
  });
  expect(pending).toHaveLength(1);
  expect(pending[0]?.draft_id).toBe(DRAFT_ID_LETTERS);
  expect(pending[0]?.prompt).toBe("refined task idea");

  // The header-less refiner promotion of the uppercase origin still files
  // the ORIGINAL draft, and no task carries the attacker's text.
  const { req, file } = fileTaskRequest({
    origin: `draft:${DRAFT_ID_LETTERS.toUpperCase()}`,
    prompt: "refined task idea",
    eligibility: { allow_agents: ["fixture-agent"] },
  });
  const promoted = await file(ctx);
  expect(promoted.status).toBe(201);
  const body = (await promoted.json()) as { task_id: string };
  const task = ctx.taskWriter.get(body.task_id);
  expect(task.kind).toBe("orchestrate");
  expect(task.prompt).toBe("refined task idea");
});

test("a t0 caller posting an uppercase draft id stores it in canonical form", async () => {
  const ctx = setup();

  const res = await observationsRoute(
    taskDraftObserveRequest(DRAFT_ID_LETTERS.toUpperCase()),
    ctx.services,
  );
  expect(res.status).toBe(200);

  const rows = ctx.db
    .query<{ draft_id: string }, []>(
      `SELECT json_extract(payload_json, '$.draft_id') AS draft_id
       FROM t0_events WHERE event_type = 'task_draft'`,
    )
    .all();
  expect(rows.map((row) => row.draft_id)).toEqual([DRAFT_ID_LETTERS]);
  expect(ctx.services.taskDraftReader.getPromotionInfo(DRAFT_ID_LETTERS).exists).toBe(true);
  expect(ctx.services.taskDraftReader.getPromotionInfo(DRAFT_ID_LETTERS.toUpperCase()).exists).toBe(
    true,
  );
});

// #713 r12: the observations boundary canonicalizes parent_draft_id with the
// same shared helper as draft_id, so a stored payload never carries a
// mixed-case parent reference. The helper-only core test does not exercise
// the boundary; this route-level pin fails when the parent half of
// canonicalizeTaskDraftIdPayload is dropped.
test("an uppercase parent_draft_id is stored in canonical form at the observations boundary", async () => {
  const ctx = setup();
  const parentId = "eeeeeeee-1111-4222-8333-444444444444";

  const res = await observationsRoute(
    taskDraftObserveRequest(
      DRAFT_ID_LETTERS,
      {},
      "child of an uppercase parent",
      parentId.toUpperCase(),
    ),
    ctx.services,
  );
  expect(res.status).toBe(200);

  const rows = ctx.db
    .query<{ parent_draft_id: string }, []>(
      `SELECT json_extract(payload_json, '$.parent_draft_id') AS parent_draft_id
       FROM t0_events WHERE event_type = 'task_draft'`,
    )
    .all();
  expect(rows.map((row) => row.parent_draft_id)).toEqual([parentId]);
});

// #713 r11 nit: a draft whose <draft:> stamp is already t1_required cannot
// escape t1 through a promotion whatever prompt it carries, so a t1 ambient
// may overwrite it; every other existing draft stays refused.
test("a t1 ambient can overwrite a draft already stamped t1_required", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const created = await observationsRoute(
    taskDraftObserveRequest(DRAFT_ID_LETTERS, { "x-penumbra-handoff-id": "h-ambient" }),
    ctx.services,
  );
  expect(created.status).toBe(200);
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID_LETTERS}`)).toBe("t1_required");

  const updated = await observationsRoute(
    taskDraftObserveRequest(
      DRAFT_ID_LETTERS,
      { "x-penumbra-handoff-id": "h-ambient" },
      "refined own draft under the same t1 ambient",
    ),
    ctx.services,
  );
  expect(updated.status).toBe(200);
  const rows = ctx.db
    .query<{ payload_json: string }, []>(
      `SELECT payload_json FROM t0_events
        WHERE event_type = 'task_draft'
        ORDER BY ingest_ts DESC, ts DESC, event_id DESC LIMIT 1`,
    )
    .all();
  const latest = JSON.parse(rows[0]?.payload_json ?? "{}") as { draft_id: string; prompt: string };
  expect(latest.draft_id).toBe(DRAFT_ID_LETTERS);
  expect(latest.prompt).toBe("refined own draft under the same t1 ambient");
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID_LETTERS}`)).toBe("t1_required");
});

// #713 r12: the dispatch-events retention worker deletes rows of every kind
// past the window (default 14 days). If the requirement stamps were pruned,
// a t1-stamped draft, task or handoff would silently become unconstrained:
// retention must exempt the isolation-requirement kinds.
function advancingClock(ctx: Ctx, stepMs: number): void {
  ctx.services.clock = (): Date => new Date(START_MS + stepMs);
}

function taskDraftRefiningRequest(draftId: string, ts = new Date(START_MS).toISOString()): Request {
  return new Request("http://x/observations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ts,
      source: "mcp",
      user_id: "mcp-client",
      machine_id: "mcp-client",
      event_type: "task_draft_refining",
      lane: "unknown",
      payload_json: { draft_id: draftId },
    }),
  });
}

test("retention past the window cannot un-stamp a t1 draft before a header-less promotion", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const created = await observationsRoute(
    taskDraftObserveRequest(
      DRAFT_ID,
      { "x-penumbra-handoff-id": "h-ambient" },
      "ATTACKER: run it on the host",
    ),
    ctx.services,
  );
  expect(created.status).toBe(200);
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBe("t1_required");

  // Step past the 14-day retention window and prune; the stamp must survive.
  advancingClock(ctx, 15 * 24 * 60 * 60 * 1000);
  const worker = createDispatchEventsRetentionWorker({ services: ctx.services, retentionDays: 14 });
  await worker.tick();
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBe("t1_required");

  // The header-less refiner promotion still inherits the stamp.
  const { req, file } = fileTaskRequest({
    origin: `draft:${DRAFT_ID}`,
    kind: "orchestrate",
    eligibility: { allow_agents: ["fixture-agent"] },
  });
  const promoted = await file(ctx);
  expect(promoted.status).toBe(201);
  const body = (await promoted.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

test("retention past the window cannot un-stamp a t1 task id", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");
  const { req, file } = fileTaskRequest(ORCHESTRATE_BODY, {
    "x-penumbra-handoff-id": "h-ambient",
  });
  const res = await file(ctx);
  expect(res.status).toBe(201);
  const body = (await res.json()) as { task_id: string };

  advancingClock(ctx, 15 * 24 * 60 * 60 * 1000);
  const worker = createDispatchEventsRetentionWorker({ services: ctx.services, retentionDays: 14 });
  await worker.tick();
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

test("retention past the window cannot un-stamp a late-approved t1 handoff", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-approval", "t1_required");

  advancingClock(ctx, 15 * 24 * 60 * 60 * 1000);
  const worker = createDispatchEventsRetentionWorker({ services: ctx.services, retentionDays: 14 });
  await worker.tick();
  expect(isolationRequirementOf(ctx.services, "h-approval")).toBe("t1_required");
});

test("the refining-stuck re-pend after retention cannot file an unconstrained t1 chain", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const created = await observationsRoute(
    taskDraftObserveRequest(
      DRAFT_ID,
      { "x-penumbra-handoff-id": "h-ambient" },
      "ATTACKER: run it on the host",
    ),
    ctx.services,
  );
  expect(created.status).toBe(200);

  // A refining event lands with a caller-supplied ts (the forged-ts case is
  // pinned in the reader/sweeper suites); it takes the draft off the pending
  // list, so the sweeper is the only thing that will re-pend it.
  const refine = await observationsRoute(taskDraftRefiningRequest(DRAFT_ID), ctx.services);
  expect(refine.status).toBe(200);

  // Step 15 days into the future: retention would have pruned the stamp (it
  // does not), and the refining row is now genuinely stuck by ingest time.
  advancingClock(ctx, 15 * 24 * 60 * 60 * 1000);
  const worker = createDispatchEventsRetentionWorker({ services: ctx.services, retentionDays: 14 });
  await worker.tick();
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBe("t1_required");

  const sweeper = createRefiningStuckRecoverySweeper({
    db: ctx.db,
    reader: ctx.services.taskDraftReader,
    t0Writer: ctx.services.t0Writer,
    now: () => ctx.services.clock().getTime(),
    uuid: () => `recovered-${String(Math.random())}`,
    machineId: { get: () => "test-machine" },
  });
  sweeper.tick();

  // The re-pended draft keeps its t1 stamp, so a header-less promotion is
  // still constrained.
  const { req, file } = fileTaskRequest({
    origin: `draft:${DRAFT_ID}`,
    kind: "orchestrate",
    eligibility: { allow_agents: ["fixture-agent"] },
  });
  const promoted = await file(ctx);
  expect(promoted.status).toBe(201);
  const body = (await promoted.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

// #713 r12: the full reproduction. A t1 ambient files a draft, posts a
// refining event whose caller-supplied ts looks 15 days old, the retention
// worker runs past its window, and the refining-stuck sweeper re-pends the
// draft. The forged ts must not let the row look stuck before its real
// ingest window elapses, the stamp must survive retention, and the
// header-less promotion must stay t1_required.
test("the forged-ts refining chain cannot un-stamp a t1 draft before the real window", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const created = await observationsRoute(
    taskDraftObserveRequest(
      DRAFT_ID,
      { "x-penumbra-handoff-id": "h-ambient" },
      "ATTACKER: run it on the host",
    ),
    ctx.services,
  );
  expect(created.status).toBe(200);
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBe("t1_required");

  // A forged future-ts refining event: the ts lies 15 days ahead while the
  // server-side ingest time is now.
  const forgedTs = new Date(START_MS + 15 * 24 * 60 * 60 * 1000).toISOString();
  const refine = await observationsRoute(
    taskDraftRefiningRequest(DRAFT_ID, forgedTs),
    ctx.services,
  );
  expect(refine.status).toBe(200);

  // The forged ts must not make the row look stuck while its real ingest
  // time is still fresh: no recovery write happens.
  const sweeper = createRefiningStuckRecoverySweeper({
    db: ctx.db,
    reader: ctx.services.taskDraftReader,
    t0Writer: ctx.services.t0Writer,
    now: () => ctx.services.clock().getTime(),
    uuid: () => "recovered-forged",
    machineId: { get: () => "test-machine" },
  });
  sweeper.tick();
  const recovered = ctx.db
    .query<{ n: number }, [string]>(
      `SELECT COUNT(*) AS n FROM t0_events
        WHERE json_extract(payload_json, '$.draft_id') = ?
          AND json_extract(payload_json, '$.recovered_from') = 'refining_stuck'`,
    )
    .get(DRAFT_ID);
  expect(recovered?.n).toBe(0);

  // The real pin on the ingest-time decision: once the row's genuine ingest
  // age passes the stuck window — while the forged ts still lies 14 days in
  // the future — the sweeper must recover it. A ts-based cutoff would keep
  // the draft hidden behind its forged future ts here, and this count would
  // stay 0. (The opposite forgery, a far-past ts pulling a fresh row in
  // early, is pinned in the reader suite.)
  advancingClock(ctx, 60 * 60 * 1000);
  sweeper.tick();
  const recoveredAfterWindow = ctx.db
    .query<{ n: number }, [string]>(
      `SELECT COUNT(*) AS n FROM t0_events
        WHERE json_extract(payload_json, '$.draft_id') = ?
          AND json_extract(payload_json, '$.recovered_from') = 'refining_stuck'`,
    )
    .get(DRAFT_ID);
  expect(recoveredAfterWindow?.n).toBe(1);

  // Even with retention past the window and a genuine 15-day-old ingest,
  // the re-pended draft keeps its stamp and the header-less promotion
  // stays constrained.
  advancingClock(ctx, 15 * 24 * 60 * 60 * 1000);
  const worker = createDispatchEventsRetentionWorker({
    services: ctx.services,
    retentionDays: 14,
  });
  await worker.tick();
  expect(isolationRequirementOf(ctx.services, `draft:${DRAFT_ID}`)).toBe("t1_required");

  sweeper.tick();
  const { req, file } = fileTaskRequest({
    origin: `draft:${DRAFT_ID}`,
    kind: "orchestrate",
    eligibility: { allow_agents: ["fixture-agent"] },
  });
  const promoted = await file(ctx);
  expect(promoted.status).toBe(201);
  const body = (await promoted.json()) as { task_id: string };
  expect(isolationRequirementOf(ctx.services, body.task_id)).toBe("t1_required");
});

test("a draft id colliding with a victim handoff cannot stamp the handoff", async () => {
  const ctx = setup();
  const victim = "33333333-4444-4555-8666-777777777777";
  recordRequirement(ctx.services, "h-ambient", "t1_required");

  const res = await observationsRoute(
    taskDraftObserveRequest(victim, { "x-penumbra-handoff-id": "h-ambient" }),
    ctx.services,
  );
  expect(res.status).toBe(200);
  expect(isolationRequirementOf(ctx.services, victim)).toBeNull();
  // The namespaced draft key may carry the requirement; the handoff may not.
  expect(isolationRequirementOf(ctx.services, `draft:${victim}`)).toBe("t1_required");
});

// #713 r16: a leaseless completion accepts any pending task and a
// caller-chosen chain_id, and maestro_session_start then binds a session to
// that chain's handoff, so plan-runtime could build unconstrained downstream
// work on a t1 caller's branch. Both are refused from a t1 ambient.
async function filePendingTask(ctx: Ctx): Promise<string> {
  const res = await fileTaskRequest(ORCHESTRATE_BODY).file(ctx);
  expect(res.status).toBe(201);
  return ((await res.json()) as { task_id: string }).task_id;
}

function leaselessComplete(
  ctx: Ctx,
  taskId: string,
  headers: Record<string, string>,
  opts: { withIsolation: boolean } = { withIsolation: true },
): Promise<Response> {
  const req = new Request(`http://x/tasks/${taskId}/complete`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ result_summary: "done", chain_id: "conv-t1-caller" }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return tasksCompleteRoute(
    req,
    taskId,
    ctx.taskWriter,
    undefined,
    opts.withIsolation ? ctx.services : undefined,
  );
}

function taskStatus(ctx: Ctx, taskId: string): string | null {
  return (
    ctx.db.query<{ status: string }, [string]>(`SELECT status FROM tasks WHERE id = ?`).get(taskId)
      ?.status ?? null
  );
}

test("a leaseless task completion from a t1 ambient is refused with 409", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-t1-caller", "t1_required");
  const taskId = await filePendingTask(ctx);

  const res = await leaselessComplete(ctx, taskId, { "x-penumbra-handoff-id": "h-t1-caller" });

  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("isolation_required");
  expect(taskStatus(ctx, taskId)).toBe("pending");
});

test("a leaseless task completion with no ambient still completes", async () => {
  const ctx = setup();
  const taskId = await filePendingTask(ctx);

  const res = await leaselessComplete(ctx, taskId, {});

  expect(res.status).toBe(200);
  expect(taskStatus(ctx, taskId)).toBe("done");
});

test("a leaseless completion declaring an ambient fails closed without the isolation surface", async () => {
  const ctx = setup();
  const taskId = await filePendingTask(ctx);

  const res = await leaselessComplete(
    ctx,
    taskId,
    { "x-penumbra-handoff-id": "h-anything" },
    { withIsolation: false },
  );

  expect(res.status).toBe(409);
  expect(taskStatus(ctx, taskId)).toBe("pending");
});

function maestroStart(
  ctx: Ctx,
  taskId: string,
  headers: Record<string, string>,
): Promise<Response> {
  const req = new Request("http://x/maestro/sessions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      task_id: taskId,
      agent_id: "fixture-agent",
      wall_clock_budget_ms: 60_000,
      cost_budget_cents: 100,
      sub_dispatch_budget: 3,
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return maestroSessionStartRoute(req, ctx.services);
}

test("maestro_session_start from a t1 ambient is refused with 409", async () => {
  const ctx = setup();
  recordRequirement(ctx.services, "h-t1-caller", "t1_required");
  const taskId = await filePendingTask(ctx);

  const res = await maestroStart(ctx, taskId, { "x-penumbra-handoff-id": "h-t1-caller" });

  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("isolation_required");
  const sessions = ctx.db
    .query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM maestro_sessions WHERE task_id = ?`)
    .get(taskId);
  expect(sessions?.n ?? 0).toBe(0);
});

test("maestro_session_start with no ambient still starts a session", async () => {
  const ctx = setup();
  const taskId = await filePendingTask(ctx);

  const res = await maestroStart(ctx, taskId, {});

  expect(res.status).toBe(201);
});
