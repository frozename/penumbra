import {
  type FileTaskInput,
  loadSqliteVec,
  migrate,
  OrchestrateAgentNotMaestroCapable,
  PlanWriter,
  TaskEventBus,
  TaskWriter,
  type WorktreeManager,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPlanRuntimeSweeper } from "@src/sweepers/plan-runtime.js";

try {
  if (process.platform === "darwin")
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
} catch {
  // Optional Homebrew SQLite is unavailable on non-local runners.
}

interface ParsedPlanHeader {
  home_project: string;
  plan_defaults?: {
    bounds?: {
      cost_cents: number;
      max_sub_dispatches: number;
      wall_clock_ms: number;
    };
  };
  plan_id: string;
}

interface ParsedPlanTask {
  body?: string;
  depends_on: string[];
  fallback_agent?: string;
  file_scope: string;
  files: string[];
  heading?: string;
  id: string;
  parallel_with?: string[];
  preferred_agent: string;
  project?: string;
  risk_class: string;
  task_size: string;
}

interface ParsedPlan {
  errors: string[];
  header: ParsedPlanHeader;
  tasks: ParsedPlanTask[];
}

interface LogEntry {
  meta?: unknown;
  msg: string;
}

interface StageCall {
  ancestorRefs: string[];
  handoffId: string;
  opts?: { project_id?: string; agentic?: boolean };
}

interface StageMergedBaseMock {
  stageMergedBase(
    handoffId: string,
    ancestorRefs: string[],
    opts?: { project_id?: string; agentic?: boolean },
  ): Promise<string>;
}

function makeDb(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return db;
}

function makePlanFile(name: string): string {
  const root = mkdtempSync(join(tmpdir(), "plan-runtime-"));
  const path = join(root, name);
  writeFileSync(path, "# plan\n", "utf8");
  return path;
}

function fakeParser(header: ParsedPlanHeader, tasks: ParsedPlanTask[]): () => Promise<ParsedPlan> {
  return () => Promise.resolve({ header, tasks, errors: [] });
}

function makeTaskWriter(db: Database): TaskWriter {
  return new TaskWriter(db, {
    bus: new TaskEventBus(),
    resolveAgent: (name: string) => ({ name, maestro_capable: true }),
  });
}

class CapturingTaskWriter extends TaskWriter {
  constructor(
    db: Database,
    private readonly capture: FileTaskInput[],
  ) {
    super(db, {
      bus: new TaskEventBus(),
      resolveAgent: (name: string) => ({ name, maestro_capable: true }),
    });
  }

  override file(input: FileTaskInput): { task_id: string } {
    this.capture.push(input);
    return super.file(input);
  }
}

function makeCapturingTaskWriter(db: Database, capture: FileTaskInput[]): TaskWriter {
  return new CapturingTaskWriter(db, capture);
}

function seedMaestroSession(db: Database, taskId: string, handoffId: string): void {
  db.run(
    `INSERT INTO maestro_sessions (
      task_id, chain_handoff_id, agent_id, started_at,
      wall_clock_budget_ms, cost_budget_cents, sub_dispatch_budget
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [taskId, handoffId, "agent", Date.now(), 1, 1, 1],
  );
}

function seedHandoffRow(
  db: Database,
  handoffId: string,
  toAgent: string,
  redirectedTo?: string,
  branchName?: string,
): void {
  db.run(
    `INSERT INTO handoffs (
      handoff_id, ts, conversation_id, from_agent, to_agent, message, status, redirected_to, branch_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      handoffId,
      new Date().toISOString(),
      `c-${handoffId}`,
      "maestro",
      toAgent,
      `dispatch ${handoffId}`,
      "completed",
      redirectedTo ?? null,
      branchName ?? null,
    ],
  );
}

// The claim gate persists the fan-in staging posture on the handoff's
// 'claim' dispatch event; the sweeper reads it back from there (the handoffs
// table has no posture column).
function seedClaimedPosture(db: Database, handoffId: string, posture: number): void {
  db.run(
    `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts, meta_json)
     VALUES (?, 'w-claim', 'daemon', 'claim', ?, ?)`,
    [handoffId, new Date().toISOString(), JSON.stringify({ agentic_posture: posture })],
  );
}

class ThrowingTaskWriter extends TaskWriter {
  constructor(
    db: Database,
    private readonly error: Error,
  ) {
    super(db, {
      bus: new TaskEventBus(),
      resolveAgent: (name: string) => ({ name, maestro_capable: true }),
    });
  }

  override file(_input: FileTaskInput): { task_id: string } {
    throw this.error;
  }
}

class FlakyTaskWriter extends TaskWriter {
  callCount = 0;

  constructor(db: Database) {
    super(db, {
      bus: new TaskEventBus(),
      resolveAgent: (name: string) => ({ name, maestro_capable: true }),
    });
  }

  override file(input: FileTaskInput): { task_id: string } {
    this.callCount += 1;
    if (this.callCount === 1) throw new Error("transient");
    return super.file(input);
  }
}

class PromptCapturingTaskWriter extends TaskWriter {
  constructor(
    db: Database,
    private readonly prompts: string[],
  ) {
    super(db, {
      bus: new TaskEventBus(),
      resolveAgent: (name: string) => ({ name, maestro_capable: true }),
    });
  }

  override file(input: FileTaskInput): { task_id: string } {
    this.prompts.push(input.prompt);
    return super.file(input);
  }
}

function makeThrowingTaskWriter(db: Database, error: Error): TaskWriter {
  return new ThrowingTaskWriter(db, error);
}

function asWorktreeManager(mock: StageMergedBaseMock): WorktreeManager {
  // createPlanRuntimeSweeper only calls stageMergedBase; the concrete class has unrelated state.
  return mock as unknown as WorktreeManager;
}

function makeWorktreeManagerMock(): { calls: StageCall[]; mock: WorktreeManager } {
  const calls: StageCall[] = [];
  const mock: StageMergedBaseMock = {
    stageMergedBase: (
      handoffId: string,
      ancestorRefs: string[],
      opts?: { project_id?: string; agentic?: boolean },
    ): Promise<string> => {
      calls.push({ handoffId, ancestorRefs: [...ancestorRefs], opts });
      return Promise.resolve(`stage/${handoffId}`);
    },
  };
  return { mock: asWorktreeManager(mock), calls };
}

const baseTask = {
  files: ["x.ts"],
  file_scope: "new",
  parallel_with: [],
  preferred_agent: "codex-acp-fast",
  fallback_agent: "claude-acp-sonnet",
  task_size: "small",
  risk_class: "paste-ready",
} satisfies Omit<ParsedPlanTask, "depends_on" | "id">;

test("single root fires once + idempotent across ticks", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  const logs: LogEntry[] = [];
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
  });

  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual(["1.1"]);
  const r2 = await sweeper.tick();
  expect(r2.fired).toEqual([]);
});

test("chained 1.1 → 1.2", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["1.1"] },
    ]),
  });
  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual(["1.1"]);
  plans.markTaskStatus("p1", "1.1", "completed");
  const r2 = await sweeper.tick();
  expect(r2.fired).toEqual(["1.2"]);
});

test("cross-project deps", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [], project: "penumbra" },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
    ]),
  });
  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual(["1.1"]);
  plans.markTaskStatus("p1", "1.1", "completed");
  const r2 = await sweeper.tick();
  expect(r2.fired).toEqual(["1.2"]);
  const sirius = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  expect(sirius?.project_id).toBe("sirius");
});

test("single same-project dep threads branch_base to the filed orchestrate task", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["1.1"] },
    ]),
  });

  await sweeper.tick();
  const planTask11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  expect(planTask11?.task_id_in_board).toBeDefined();
  seedMaestroSession(db, planTask11!.task_id_in_board!, "h-root-1");
  plans.markTaskStatus("p1", "1.1", "completed");

  await sweeper.tick();
  expect(calls[1]?.branch_base).toBe("agent/h-root-1");
});

test("cross-project direct dep can branch off a transitive same-project ancestor", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: ["sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const planTask11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const planTask12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedMaestroSession(db, planTask11!.task_id_in_board!, "h-root-1");
  plans.markTaskStatus("p1", "1.1", "completed");

  await sweeper.tick();
  seedMaestroSession(db, planTask12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();
  expect(calls[2]?.branch_base).toBe("agent/h-root-1");
});

test("transitive same-project ancestors warn and choose the latest completed ancestor", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();
  expect(calls[3]?.branch_base).toBe("agent/h-root-3");
  expect(logs.some((entry) => entry.msg.includes("multiple same-project ancestors"))).toBe(true);
});

test("incomplete same-project ancestor does not become branch_base", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: ["sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const planTask11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const planTask12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedMaestroSession(db, planTask11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, planTask12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.1", "completed");

  await sweeper.tick();
  expect(calls[2]?.branch_base).toBeUndefined();
});

test("multi same-project deps warn and choose the latest completed ancestor", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const planTask11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const planTask12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  const planTask13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  seedMaestroSession(db, planTask11!.task_id_in_board!, "h-1");
  seedMaestroSession(db, planTask13!.task_id_in_board!, "h-3");
  expect(calls[0]?.branch_base).toBeUndefined();
  expect(calls[1]?.branch_base).toBeUndefined();
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");
  await sweeper.tick();
  seedMaestroSession(db, planTask12!.task_id_in_board!, "h-2");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();
  expect(calls[3]?.branch_base).toBe("agent/h-3");
  expect(logs.some((entry) => entry.msg.includes("multiple same-project ancestors"))).toBe(true);
});

test("multi same-project fan-in stages a merged base and uses the returned ref", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.handoffId).toBe("p1__1.4");
  expect(stageCalls[0]?.ancestorRefs).toEqual(["agent/h-root-3", "agent/h-root-1"]);
  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra" });
  expect(calls[3]?.branch_base).toBe("stage/p1__1.4");
  expect(logs.some((entry) => entry.msg.includes("multiple same-project ancestors"))).toBe(true);
});

test("fan-in staging disables hooks when an ancestor seat is agentic", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (seat: string): boolean => seat === "agentic-seat",
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "agentic-seat");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra", agentic: true });
});

test("fan-in staging disables hooks when an agentic ancestor is redirected to a plain seat", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (seat: string): boolean => seat === "agentic-seat",
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "agentic-seat", "plain-seat");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra", agentic: true });
});

test("fan-in staging stays hook-enabled when every ancestor seat is plain", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (): boolean => false,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "plain-seat");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra" });
});

test("fan-in staging falls back to the persisted posture when an ancestor seat is unknown", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (): boolean => false,
    isKnownSeat: (seat: string): boolean => seat !== "ghost-seat",
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "ghost-seat");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  seedClaimedPosture(db, "h-root-1", 1);
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra", agentic: true });
});

test("the merged handoff read supplies the branch name and the seats together", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (): boolean => false,
    isKnownSeat: (seat: string): boolean => seat !== "ghost-seat",
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "ghost-seat", undefined, "feat/custom-root-1");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  seedClaimedPosture(db, "h-root-1", 1);
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  // The explicit branch name and the claim-event posture come from the same
  // resolution: one read, one row, no chance for the two to disagree.
  expect(stageCalls[0]?.ancestorRefs).toEqual(["agent/h-root-3", "feat/custom-root-1"]);
  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra", agentic: true });
});

test("the posture read resolves same-timestamp claim events to the newest by id", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (): boolean => false,
    isKnownSeat: (seat: string): boolean => seat !== "ghost-seat",
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "ghost-seat");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  // A re-claim within the same clock instant must not leave the read
  // ambiguous: the newest event (posture 0) replaces the older one (1).
  const sameTs = "2026-05-01T00:00:00.000Z";
  for (const posture of [1, 0]) {
    db.run(
      `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts, meta_json)
       VALUES ('h-root-1', 'w-claim', 'daemon', 'claim', ?, ?)`,
      [sameTs, JSON.stringify({ agentic_posture: posture })],
    );
  }
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra" });
});

test("fan-in staging fails closed as agentic when an ancestor seat is unknown and no posture persisted", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (): boolean => false,
    isKnownSeat: (seat: string): boolean => seat !== "ghost-seat",
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "ghost-seat");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra", agentic: true });
});

test("fan-in staging keeps the live classification when every seat is known despite a persisted agentic posture", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const { mock: worktreeManager, calls: stageCalls } = makeWorktreeManagerMock();
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    isAgenticSeat: (): boolean => false,
    isKnownSeat: (): boolean => true,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedHandoffRow(db, "h-root-1", "plain-seat");
  seedHandoffRow(db, "h-root-3", "plain-seat");
  seedClaimedPosture(db, "h-root-1", 1);
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedHandoffRow(db, "h-cross-1", "plain-seat");
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(stageCalls[0]?.opts).toEqual({ project_id: "penumbra" });
});

test("multi same-project fan-in falls back when merge staging fails", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const calls: FileTaskInput[] = [];
  const logs: LogEntry[] = [];
  const taskWriter = makeCapturingTaskWriter(db, calls);
  const worktreeManager = asWorktreeManager({
    stageMergedBase: (): Promise<string> => Promise.reject(new Error("merge conflict")),
  });
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "sirius" },
      { task_meta_id: "1.3", project_id: "penumbra" },
      { task_meta_id: "1.4", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    worktreeManager,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: ["penumbra/1.1"], project: "sirius" },
      { ...baseTask, id: "1.3", depends_on: [] },
      { ...baseTask, id: "1.4", depends_on: ["1.3", "sirius/1.2"] },
    ]),
  });

  await sweeper.tick();
  const task11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  const task13 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.3");
  const task12 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.2");
  seedMaestroSession(db, task11!.task_id_in_board!, "h-root-1");
  seedMaestroSession(db, task13!.task_id_in_board!, "h-root-3");
  plans.markTaskStatus("p1", "1.1", "completed");
  plans.markTaskStatus("p1", "1.3", "completed");

  await sweeper.tick();
  seedMaestroSession(db, task12!.task_id_in_board!, "h-cross-1");
  plans.markTaskStatus("p1", "1.2", "completed");
  await sweeper.tick();

  expect(calls[3]?.branch_base).toBe("agent/h-root-3");
  expect(logs.some((entry) => entry.msg.includes("merge conflict"))).toBe(true);
});

test("failure flips plan to failed and stops firing pending", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [
      { task_meta_id: "1.1", project_id: "penumbra" },
      { task_meta_id: "1.2", project_id: "penumbra" },
    ],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
      { ...baseTask, id: "1.2", depends_on: [] },
    ]),
  });
  await sweeper.tick();
  const planTask11 = plans.getTasks("p1").find((t) => t.task_meta_id === "1.1");
  seedMaestroSession(db, planTask11!.task_id_in_board!, "h-complete");
  plans.markTaskStatus("p1", "1.1", "failed");
  await sweeper.tick();
  expect(plans.getPlan("p1")?.status).toBe("failed");
});

test("cancelled plan → pending skipped", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  plans.markPlanStatus("p1", "cancelled");
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
  });
  const r = await sweeper.tick();
  expect(r.fired).toEqual([]);
});

test("completion flips plan to completed", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
  });
  await sweeper.tick();
  plans.markTaskStatus("p1", "1.1", "completed");
  await sweeper.tick();
  expect(plans.getPlan("p1")?.status).toBe("completed");
});

test("transient taskWriter.file failure → row fails and does not retry", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const flakyTaskWriter = new FlakyTaskWriter(db);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter: flakyTaskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
  });
  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual([]);
  expect(plans.getTasks("p1")[0]?.status).toBe("failed");
  const r2 = await sweeper.tick();
  expect(r2.fired).toEqual([]);
});

test("unknown agent failure marks task failed and logs not found", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const logs: LogEntry[] = [];
  const taskWriter = makeThrowingTaskWriter(
    db,
    new OrchestrateAgentNotMaestroCapable("ghost-agent", "unknown"),
  );
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      {
        ...baseTask,
        id: "1.1",
        preferred_agent: "ghost-agent",
        fallback_agent: undefined,
        depends_on: [],
      },
    ]),
  });

  await sweeper.tick();
  expect(plans.getTasks("p1")[0]?.status).toBe("failed");
  expect(logs.length).toBeGreaterThan(0);
});

test("not maestro-capable failure marks task failed and logs guidance", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const logs: LogEntry[] = [];
  const taskWriter = makeThrowingTaskWriter(
    db,
    new OrchestrateAgentNotMaestroCapable("codex-acp-fast", "not_maestro_capable"),
  );
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    log: { warn: (msg: string, meta?: unknown) => logs.push({ msg, meta }) },
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      {
        ...baseTask,
        id: "1.1",
        preferred_agent: "codex-acp-fast",
        fallback_agent: "claude-acp-sonnet",
        depends_on: [],
      },
    ]),
  });

  await sweeper.tick();
  expect(plans.getTasks("p1")[0]?.status).toBe("failed");
  expect(logs.length).toBeGreaterThan(0);
});

test("leaf failure cascades plan to failed on subsequent tick", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeThrowingTaskWriter(
    db,
    new OrchestrateAgentNotMaestroCapable("codex-acp-fast", "not_maestro_capable"),
  );
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      {
        ...baseTask,
        id: "1.1",
        preferred_agent: "codex-acp-fast",
        fallback_agent: "claude-acp-sonnet",
        depends_on: [],
      },
    ]),
  });

  await sweeper.tick();
  expect(plans.getTasks("p1")[0]?.status).toBe("failed");
  await sweeper.tick();
  expect(plans.getPlan("p1")?.status).toBe("failed");
});

test("inlines task body into the dispatched prompt", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const prompts: string[] = [];
  const taskWriter = new PromptCapturingTaskWriter(db, prompts);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      {
        ...baseTask,
        id: "1.1",
        heading: "Task 1.1 - First",
        body: "First body line.",
        depends_on: [],
      },
    ]),
  });

  await sweeper.tick();
  expect(prompts[0]).toContain("First body line.");
  expect(prompts[0]).toContain("Task: Task 1.1 - First");
});

test("omits undefined body text from the dispatched prompt", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const prompts: string[] = [];
  const taskWriter = new PromptCapturingTaskWriter(db, prompts);
  plans.register({
    plan_id: "p1",
    file_path: makePlanFile("p1.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p1", home_project: "penumbra" }, [
      {
        ...baseTask,
        id: "1.1",
        depends_on: [],
      },
    ]),
  });

  await sweeper.tick();
  expect(prompts[0]).toContain("Implement Task 1.1 of plan p1.");
  expect(prompts[0]).not.toContain("undefined");
});

test("running plan with missing file is quarantined (fail-closed) and not re-parsed on subsequent ticks", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  const missingPath = join(mkdtempSync(join(tmpdir(), "plan-runtime-missing-")), "gone.md");
  plans.register({
    plan_id: "p-missing",
    file_path: missingPath, // never written to disk
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p-missing", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
  });

  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual([]);
  expect(plans.getPlan("p-missing")?.status).toBe("failed");
  expect(plans.listPlans({ status: "running" })).toEqual([]);

  const countAfterFirst = db
    .query<
      { count: number },
      [string, string]
    >("SELECT COUNT(*) as count FROM dispatch_events WHERE handoff_id = ? AND kind = ?")
    .get("p-missing", "plan.quarantined");
  expect(countAfterFirst?.count).toBe(1);

  // Second tick must not re-parse or re-quarantine - this is the hot-loop pin.
  const r2 = await sweeper.tick();
  expect(r2.fired).toEqual([]);
  const countAfterSecond = db
    .query<
      { count: number },
      [string, string]
    >("SELECT COUNT(*) as count FROM dispatch_events WHERE handoff_id = ? AND kind = ?")
    .get("p-missing", "plan.quarantined");
  expect(countAfterSecond?.count).toBe(1);
});

test("transient (non-ENOENT) parse errors retry under threshold, then quarantine on the 3rd consecutive failure", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  let parseCalls = 0;
  plans.register({
    plan_id: "p-flaky",
    file_path: makePlanFile("p-flaky.md"), // real file - failure comes from the parser, not readFile
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: () => {
      parseCalls += 1;
      return Promise.reject(new Error("malformed plan meta"));
    },
  });

  await sweeper.tick();
  expect(plans.getPlan("p-flaky")?.status).toBe("running");
  await sweeper.tick();
  expect(plans.getPlan("p-flaky")?.status).toBe("running");
  await sweeper.tick();
  expect(plans.getPlan("p-flaky")?.status).toBe("failed");
  expect(parseCalls).toBe(3);

  const event = db
    .query<
      { count: number },
      [string, string]
    >("SELECT COUNT(*) as count FROM dispatch_events WHERE handoff_id = ? AND kind = ?")
    .get("p-flaky", "plan.quarantined");
  expect(event?.count).toBe(1);
});

test("quarantine warn passes context as pino's first positional arg (not dropped as an interpolation value)", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  const calls: unknown[][] = [];
  const missingPath = join(mkdtempSync(join(tmpdir(), "plan-runtime-missing-")), "gone.md");
  plans.register({
    plan_id: "p-missing-2",
    file_path: missingPath,
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    // Raw rest-arg capture (not the file's usual (msg, meta) mock shape) so
    // this test observes real ARGUMENT POSITION, which is what pino cares about.
    log: { warn: (...args: unknown[]) => calls.push(args) },
    planParser: fakeParser({ plan_id: "p-missing-2", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
  });

  await sweeper.tick();
  expect(calls.length).toBeGreaterThan(0);
  const [firstArg, secondArg] = calls[0]!;
  expect(typeof firstArg).toBe("object");
  expect((firstArg as Record<string, unknown>).plan_id).toBe("p-missing-2");
  expect(typeof secondArg).toBe("string");
});

// #713: the filer's ambient isolation requirement is recorded on the plan id
// at registration; the sweeper must copy it onto each fired task so the
// orchestrate reactor raises it onto the chain it starts.
test("the plan's ambient isolation requirement is copied onto each fired task", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p-ambient",
    file_path: makePlanFile("p-ambient.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const recorded: { task_id: string; requirement: string }[] = [];
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p-ambient", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
    isolationRequirement: {
      of: (plan_id) => (plan_id === "p-ambient" ? "t1_required" : null),
      record: (task_id, requirement) => {
        recorded.push({ task_id, requirement });
      },
    },
  });

  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual(["1.1"]);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]?.requirement).toBe("t1_required");
  const bound = db
    .query<
      { task_id_in_board: string | null },
      [string, string]
    >("SELECT task_id_in_board FROM plan_tasks WHERE plan_id = ? AND task_meta_id = ?")
    .get("p-ambient", "1.1");
  const boundTaskId = bound?.task_id_in_board;
  expect(boundTaskId).not.toBeNull();
  expect(recorded[0]?.task_id).toBe(boundTaskId ?? undefined);
  db.close();
});

test("a plan with no ambient requirement fires unconstrained tasks", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p-free",
    file_path: makePlanFile("p-free.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const recorded: { task_id: string; requirement: string }[] = [];
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p-free", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
    isolationRequirement: {
      of: () => null,
      record: (task_id, requirement) => {
        recorded.push({ task_id, requirement });
      },
    },
  });

  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual(["1.1"]);
  expect(recorded).toHaveLength(0);
  db.close();
});

// #713 r8: fireLeaf must record the task requirement in the filer's
// beforePublish hook, not after file() returns. If bindTaskToBoard throws
// (a concurrent cancel, SQLITE_BUSY), the already-published orchestrate task
// must not fail open to an unconstrained dispatch.
test("a throwing bindTaskToBoard still leaves the requirement recorded before publish", async () => {
  const db = makeDb();
  class ThrowingPlanWriter extends PlanWriter {
    override bindTaskToBoard(plan_id: string, task_meta_id: string, task_id: string): void {
      void plan_id;
      void task_meta_id;
      void task_id;
      throw new Error("concurrent cancel");
    }
  }
  const plans = new ThrowingPlanWriter(db);
  const bus = new TaskEventBus();
  const taskWriter = new TaskWriter(db, {
    bus,
    resolveAgent: (name: string): { name: string; maestro_capable: boolean } => ({
      name,
      maestro_capable: true,
    }),
  });
  plans.register({
    plan_id: "p-throw",
    file_path: makePlanFile("p-throw.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const recordedAtPublish = new Map<string, string | null>();
  bus.subscribe((event): boolean => {
    if (event.kind !== "filed") return false;
    recordedAtPublish.set(event.task_id, recorded.get(event.task_id) ?? null);
    return false;
  });
  const recorded = new Map<string, string>();
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p-throw", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
    isolationRequirement: {
      of: () => "t1_required",
      record: (task_id, requirement) => {
        recorded.set(task_id, requirement);
      },
    },
  });

  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual([]);
  expect(recorded.size).toBe(1);
  // The filed event was published even though the bind threw, and the
  // requirement was already on the store when the bus surfaced it.
  expect(recordedAtPublish.size).toBe(1);
  const [filedTaskId, requirementAtEmit] = [...recordedAtPublish.entries()][0]!;
  expect(requirementAtEmit).toBe("t1_required");
  expect(recorded.get(filedTaskId)).toBe("t1_required");
  db.close();
});

// A plan registered from inside a withheld dispatch stores the withhold on its
// row; each task the sweeper fires keeps it, so the orchestrate chain does too.
test("the plan's expiring-credit withhold is stored on each fired task", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  for (const plan_id of ["p-withheld", "p-plain"]) {
    plans.register({
      plan_id,
      file_path: makePlanFile(`${plan_id}.md`),
      home_project: "penumbra",
      tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
    });
  }
  db.query("UPDATE plans SET expiring_credit = 'withhold' WHERE plan_id = 'p-withheld'").run();

  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
  });
  await sweeper.tick();

  const credit = (plan_id: string): string | null | undefined =>
    db
      .query<{ expiring_credit: string | null }, [string]>(
        `SELECT t.expiring_credit FROM plan_tasks p JOIN tasks t ON t.id = p.task_id_in_board
          WHERE p.plan_id = ? AND p.task_meta_id = '1.1'`,
      )
      .get(plan_id)?.expiring_credit;
  expect(credit("p-withheld")).toBe("withhold");
  expect(credit("p-plain")).toBeNull();
  db.close();
});

// The plan's local_only inference scope, recorded on the plan id at
// registration, rides each fired task before it is published.
test("the plan's local_only inference scope is copied onto each fired task", async () => {
  const db = makeDb();
  const plans = new PlanWriter(db);
  const taskWriter = makeTaskWriter(db);
  plans.register({
    plan_id: "p-local",
    file_path: makePlanFile("p-local.md"),
    home_project: "penumbra",
    tasks: [{ task_meta_id: "1.1", project_id: "penumbra" }],
  });

  const recorded: { task_id: string; scope: string }[] = [];
  const sweeper = createPlanRuntimeSweeper({
    db,
    plans,
    taskWriter,
    planParser: fakeParser({ plan_id: "p-local", home_project: "penumbra" }, [
      { ...baseTask, id: "1.1", depends_on: [] },
    ]),
    inferenceScope: {
      of: (plan_id) => (plan_id === "p-local" ? "local_only" : null),
      record: (task_id, scope) => {
        recorded.push({ task_id, scope });
      },
    },
  });

  const r1 = await sweeper.tick();
  expect(r1.fired).toEqual(["1.1"]);
  const bound = db
    .query<
      { task_id_in_board: string | null },
      [string, string]
    >("SELECT task_id_in_board FROM plan_tasks WHERE plan_id = ? AND task_meta_id = ?")
    .get("p-local", "1.1");
  expect(recorded).toEqual([{ task_id: bound?.task_id_in_board ?? "", scope: "local_only" }]);
  db.close();
});
