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
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setPrincipalForTest } from "@src/auth.js";
import { orchestrateOneTask } from "@src/maestro/orchestrate-one-task.js";
import { chainsStartRoute } from "@src/routes/chains.js";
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
const AMBIENT_HEADER = "x-penumbra-handoff-id";

const ORCHESTRATOR: AgentDescriptor = {
  name: "fixture-agent",
  maestro_capable: true,
  tags: ["typescript"],
  tier: "standard",
};

const resolveAgent = (name: string): AgentDescriptor | undefined =>
  name === ORCHESTRATOR.name ? ORCHESTRATOR : undefined;

const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Bun.sleep(5);
});

interface Ctx {
  db: Database;
  services: Services;
  taskWriter: TaskWriter;
  sessions: MaestroSessionWriter;
}

function setup(): Ctx {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const storageRoot = mkdtempSync(join(tmpdir(), "penumbra-tasks-credit-withhold-"));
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
  const taskWriter = new TaskWriter(db, {
    bus: new TaskEventBus(),
    now: (): number => START_MS,
    resolveAgent,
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
  return { db, services, taskWriter, sessions: new MaestroSessionWriter({ db }) };
}

async function fileTask(
  ctx: Ctx,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; taskId: string | null }> {
  const req = new Request("http://x/tasks", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      prompt: "ship the change",
      project_id: "penumbra",
      created_by_kind: "human",
      created_by_id: "operator",
      kind: "orchestrate",
      eligibility: { allow_agents: ["fixture-agent"] },
      ...body,
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  const res = await tasksFileRoute(req, ctx.taskWriter, ctx.services);
  const json = (await res.json()) as { task_id?: string };
  return { status: res.status, taskId: json.task_id ?? null };
}

function taskCredit(ctx: Ctx, taskId: string | null): string | null | undefined {
  return ctx.db
    .query<
      { expiring_credit: string | null },
      [string]
    >("SELECT expiring_credit FROM tasks WHERE id = ?")
    .get(taskId ?? "")?.expiring_credit;
}

function handoffCredit(ctx: Ctx, handoffId: string): string | null | undefined {
  return ctx.db
    .query<
      { expiring_credit: string | null },
      [string]
    >("SELECT expiring_credit FROM handoffs WHERE handoff_id = ?")
    .get(handoffId)?.expiring_credit;
}

async function orchestrate(
  ctx: Ctx,
  taskId: string,
): Promise<{ requests: ChainStartRequest[]; handoffId: string }> {
  const requests: ChainStartRequest[] = [];
  const result = await orchestrateOneTask(taskId, {
    db: ctx.db,
    sessions: ctx.sessions,
    taskWriter: ctx.taskWriter,
    chainStart: (request) => {
      requests.push(request);
      return chainStartForOrchestrate(ctx.services, request);
    },
    resolveAgent,
    defaults: { wall_clock_ms: 1_800_000, cost_cents: 200, sub_dispatches: 10 },
    now: (): number => START_MS,
  });
  if (result.status !== "dispatched") throw new Error(`not dispatched: ${result.status}`);
  return { requests, handoffId: result.chain_handoff_id };
}

describe("POST /tasks with expiring_credit: withhold", () => {
  test("stores the withhold with the task; without the field nothing is stored", async () => {
    const ctx = setup();
    const withheld = await fileTask(ctx, { expiring_credit: "withhold" });
    const plain = await fileTask(ctx, {});
    expect(withheld.status).toBe(201);
    expect(taskCredit(ctx, withheld.taskId)).toBe("withhold");
    expect(taskCredit(ctx, plain.taskId)).toBeNull();
  });

  test("refuses any other value", async () => {
    const ctx = setup();
    for (const value of ["prefer", true, null, ""]) {
      const refused = await fileTask(ctx, { expiring_credit: value });
      expect(refused.status).toBe(400);
      expect(refused.taskId).toBeNull();
    }
  });

  test("a child task of a withheld task is withheld without asking", async () => {
    const ctx = setup();
    const parent = await fileTask(ctx, { expiring_credit: "withhold" });
    // An orchestrate task may not file another orchestrate task; its children are work.
    const child = await fileTask(ctx, { kind: "work", parent_task_id: parent.taskId });
    const sibling = await fileTask(ctx, { kind: "work" });
    expect(child.status).toBe(201);
    expect(taskCredit(ctx, child.taskId)).toBe("withhold");
    expect(taskCredit(ctx, sibling.taskId)).toBeNull();
  });

  test("a task filed from inside a withheld dispatch is withheld", async () => {
    const ctx = setup();
    const ambient = await fileTask(ctx, { expiring_credit: "withhold" });
    const { handoffId } = await orchestrate(ctx, ambient.taskId ?? "");
    const nested = await fileTask(ctx, {}, { [AMBIENT_HEADER]: handoffId });
    expect(taskCredit(ctx, nested.taskId)).toBe("withhold");
  });
});

describe("an orchestrated task keeps the withhold on its chain", () => {
  test("the chain start carries the task's withhold and its handoff stores it", async () => {
    const ctx = setup();
    const filed = await fileTask(ctx, { expiring_credit: "withhold" });
    const { requests, handoffId } = await orchestrate(ctx, filed.taskId ?? "");
    expect(requests[0]?.expiring_credit).toBe("withhold");
    expect(handoffCredit(ctx, handoffId)).toBe("withhold");
  });

  test("an unwithheld task starts its chain as today", async () => {
    const ctx = setup();
    const filed = await fileTask(ctx, {});
    const { requests, handoffId } = await orchestrate(ctx, filed.taskId ?? "");
    expect(Object.hasOwn(requests[0] ?? {}, "expiring_credit")).toBe(false);
    expect(handoffCredit(ctx, handoffId)).toBeNull();
  });

  test("a later step the orchestrator starts from inside its dispatch keeps the withhold", async () => {
    const ctx = setup();
    const filed = await fileTask(ctx, { expiring_credit: "withhold" });
    const { handoffId } = await orchestrate(ctx, filed.taskId ?? "");
    const res = await chainsStartRoute(
      new Request("http://x/chains/start", {
        method: "POST",
        headers: { [AMBIENT_HEADER]: handoffId },
        body: JSON.stringify({
          initial_agent: "fixture-agent",
          message: "sub-dispatch",
          project_id: "penumbra",
          task_class: "TRIVIAL",
        }),
      }),
      ctx.services,
    );
    const body = (await res.json()) as { handoff_id: string };
    expect(res.status).toBe(200);
    expect(handoffCredit(ctx, body.handoff_id)).toBe("withhold");
  });
});
