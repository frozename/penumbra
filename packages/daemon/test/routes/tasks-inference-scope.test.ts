import {
  type AgentDescriptor,
  buildServices,
  type ChainStartRequest,
  loadSqliteVec,
  MaestroSessionWriter,
  migrate,
  type Services,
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
import { orchestrateOneTask } from "@src/maestro/orchestrate-one-task.js";
import { createOrchestrateReactor } from "@src/reactors/orchestrate-reactor.js";
import {
  inferenceScopeOf,
  isLocalSeat,
  recordInferenceScope,
} from "@src/routes/inference-scope.js";
import { tasksFileRoute } from "@src/routes/tasks.js";
import { chainStartForOrchestrate } from "@src/serve.js";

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
const TS = new Date(START_MS).toISOString();

const CLOUD: AgentDescriptor = {
  name: "cloud-maestro",
  maestro_capable: true,
  tags: [],
  tier: "standard",
};
const LOCAL: AgentDescriptor = {
  name: "local-maestro",
  maestro_capable: true,
  tags: [],
  tier: "standard",
};

function resolveAgent(name: string): AgentDescriptor | undefined {
  return [CLOUD, LOCAL].find((agent) => agent.name === name);
}

const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Bun.sleep(5);
});

interface Ctx {
  db: Database;
  services: Services;
  bus: TaskEventBus;
  taskWriter: TaskWriter;
}

function setup(): Ctx {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const storageRoot = mkdtempSync(join(tmpdir(), "penumbra-tasks-scope-"));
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
    agentRegistry: [CLOUD.name, LOCAL.name],
  });
  services.watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): never[] => [],
    getStaleHeartbeatAges: (): never[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };
  services.agentchatConfig = {
    agents: [
      {
        name: CLOUD.name,
        roles: [],
        maestro_capable: true,
        pricing_mode: "subscription",
        subscription_provider: "anthropic",
      },
      { name: LOCAL.name, roles: [], maestro_capable: true, api_provider: "local" },
    ],
  };
  const bus = new TaskEventBus();
  const taskWriter = new TaskWriter(db, { bus, now: (): number => START_MS, resolveAgent });
  cleanups.push(() => {
    try {
      services.supervisor.stopAll();
    } catch {
      /* already stopped */
    }
    db.close();
    rmSync(storageRoot, { recursive: true, force: true });
  });
  return { db, services, bus, taskWriter };
}

async function fileTask(
  ctx: Ctx,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  const req = new Request("http://x/tasks", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      prompt: "ship the change",
      project_id: "penumbra",
      kind: "orchestrate",
      eligibility: { allow_agents: [CLOUD.name, LOCAL.name] },
      created_by_kind: "human",
      created_by_id: "operator",
      ...body,
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return await tasksFileRoute(req, ctx.taskWriter, ctx.services);
}

async function filedTaskId(res: Response): Promise<string> {
  expect(res.status).toBe(201);
  return ((await res.json()) as { task_id: string }).task_id;
}

function taskCount(db: Database): number {
  return db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM tasks`).get()?.n ?? 0;
}

test("POST /tasks records a local_only inference_scope on the task id", async () => {
  const ctx = setup();
  const local = await filedTaskId(await fileTask(ctx, { inference_scope: "local_only" }));
  expect(inferenceScopeOf(ctx.services, local)).toBe("local_only");
  const plain = await filedTaskId(await fileTask(ctx, {}));
  expect(inferenceScopeOf(ctx.services, plain)).toBeNull();
});

test("a filing from inside a local_only dispatch is local_only and cannot ask unrestricted", async () => {
  const ctx = setup();
  recordInferenceScope(ctx.services, "h-ambient", "local_only", TS);
  const raised = await filedTaskId(
    await fileTask(ctx, {}, { "x-penumbra-handoff-id": "h-ambient" }),
  );
  expect(inferenceScopeOf(ctx.services, raised)).toBe("local_only");
  const before = taskCount(ctx.db);
  const lowered = await fileTask(
    ctx,
    { inference_scope: "unrestricted" },
    { "x-penumbra-handoff-id": "h-ambient" },
  );
  expect(lowered.status).toBe(400);
  expect(((await lowered.json()) as { error: { code: string } }).error.code).toBe(
    "inference_scope_lowering",
  );
  expect(taskCount(ctx.db)).toBe(before);
});

test("a child task of a local_only task inherits the scope", async () => {
  const ctx = setup();
  const parent = await filedTaskId(await fileTask(ctx, { inference_scope: "local_only" }));
  const child = await filedTaskId(await fileTask(ctx, { kind: "work", parent_task_id: parent }));
  expect(inferenceScopeOf(ctx.services, child)).toBe("local_only");
});

test("an orchestrate task filed local_only starts its chain on a local seat, carrying the scope", async () => {
  const ctx = setup();
  const sessions = new MaestroSessionWriter({ db: ctx.db });
  const reactor = createOrchestrateReactor({
    db: ctx.db,
    bus: ctx.bus,
    sessions,
    taskWriter: ctx.taskWriter,
    chainStart: (request) => chainStartForOrchestrate(ctx.services, request),
    inferenceScopeOf: (taskId) => inferenceScopeOf(ctx.services, taskId),
    isLocalSeat: (name) => isLocalSeat(ctx.services, name),
    resolveAgent,
    defaults: { wall_clock_ms: 1_800_000, cost_cents: 200, sub_dispatches: 10 },
    now: (): number => START_MS,
  });
  cleanups.push(() => {
    reactor.stop();
  });
  reactor.start();

  const taskId = await filedTaskId(await fileTask(ctx, { inference_scope: "local_only" }));
  const spawned = await waitFor(() => spawnedChainHandoffId(ctx.db, taskId));
  if (spawned === null) throw new Error("orchestrate_spawned never appeared");
  expect(ctx.services.handoffReader.get(spawned)?.to_agent).toBe(LOCAL.name);
  expect(inferenceScopeOf(ctx.services, spawned)).toBe("local_only");
});

test("an orchestrate dispatch of a local_only task with no local eligible seat fails no_local_seat", async () => {
  const ctx = setup();
  const sessions = new MaestroSessionWriter({ db: ctx.db });
  const { task_id } = ctx.taskWriter.file({
    prompt: "ship",
    kind: "orchestrate",
    eligibility: { allow_agents: [CLOUD.name] },
    created_by_kind: "human",
    created_by_id: "operator",
  });
  recordInferenceScope(ctx.services, task_id, "local_only", TS);
  const calls: ChainStartRequest[] = [];
  const result = await orchestrateOneTask(task_id, {
    db: ctx.db,
    sessions,
    taskWriter: ctx.taskWriter,
    chainStart: (request) => {
      calls.push(request);
      return Promise.resolve({ handoff_id: "h", conversation_id: "c" });
    },
    resolveAgent,
    defaults: { wall_clock_ms: 1_800_000, cost_cents: 200, sub_dispatches: 10 },
    inferenceScopeOf: (id) => inferenceScopeOf(ctx.services, id),
    isLocalSeat: (name) => isLocalSeat(ctx.services, name),
  });
  expect(result).toEqual({ status: "failed", error: "no_local_seat", agent_name: null });
  expect(calls).toEqual([]);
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

async function waitFor(read: () => string | null, timeoutMs = 2000): Promise<string | null> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (Date.now() - started >= timeoutMs) return null;
    await Bun.sleep(20);
  }
}
