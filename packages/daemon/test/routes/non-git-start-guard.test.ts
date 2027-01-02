import { ProjectRefusalSchema } from "@penumbra/api-contract";
import {
  buildServices,
  insertLane,
  loadProjectRegistry,
  loadSqliteVec,
  migrate,
  type ProjectEntry,
  ProjectRegistry,
  type Services,
  TaskWriter,
  type Watchdog,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setPrincipalForTest } from "@src/auth.js";
import { chainsStartRoute } from "@src/routes/chains.js";
import { conversationTurnsRoute } from "@src/routes/conversation-turns.js";
import { type DispatchLandDeps, dispatchLandRoute } from "@src/routes/dispatch-land.js";
import { handoffsCreateRoute } from "@src/routes/handoffs.js";
import { longLivedInjectGoalRoute, longLivedTickRoute } from "@src/routes/long-lived.js";
import { maestroSessionStartAdhocRoute, maestroSessionStartRoute } from "@src/routes/maestro.js";
import {
  kindUnsupportedRefusal,
  startProjectRefusal,
  workflowRunKindRefusal,
} from "@src/routes/non-git-start-guard.js";
import { plansRegisterRoute } from "@src/routes/plans.js";
import { checkReviewRequest } from "@src/routes/review-request-checks.js";
import { reviewsCreateRoute } from "@src/routes/reviews.js";
import { tasksFileRoute } from "@src/routes/tasks.js";
import { workflowsRunRoute } from "@src/routes/workflows.js";
import { chainStartForOrchestrate, spawnLongLivedTick } from "@src/serve.js";
import { runPostImplementationReviewSweep } from "@src/sweepers/post-implementation-review.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

const SHA = "a".repeat(40);
const TASK = { prompt: "p", created_by_kind: "human", created_by_id: "cli" };
let scratchDir = "";

// Loaded from projects.yaml, as the daemon loads it.
function mixedRegistry(docsRoot: string): ProjectRegistry {
  const appRoot = join(docsRoot, "app");
  mkdirSync(appRoot, { recursive: true });
  const path = join(docsRoot, "projects.yaml");
  writeFileSync(
    path,
    [
      "projects:",
      "  - project_id: app",
      `    root_path: ${appRoot}`,
      "  - project_id: docs",
      "    kind: directory",
      `    root_path: ${docsRoot}`,
      "  - project_id: notes",
      "    kind: scratch",
      "",
    ].join("\n"),
  );
  return loadProjectRegistry(path);
}

type Spied = { services: Services; worktreeCalls: string[] };

function tempServices(): Spied {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  let n = 0;
  const services = buildServices({
    env: { PENUMBRA_CHAIN_CONTINUE_ENABLED: "1", PENUMBRA_ON_DEMAND_REVIEW: "1" },
    input: {},
    storageRoot: join(scratchDir, "storage"),
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-12-01T00:00:00Z"),
    uuid: () => `id-${String(++n)}`,
    agentRegistry: ["planner", "maestro-seat"],
    worktreeRootDir: join(scratchDir, "worktrees"),
  });
  services.projectRegistry = mixedRegistry(scratchDir);
  services.watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): string[] => [],
    getStaleHeartbeatAges: (): { worker_id: string; last_seen_age_ms: number }[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  } satisfies Watchdog;
  (services as { agentchatConfig?: unknown }).agentchatConfig = {
    agents: [{ name: "maestro-seat", maestro_capable: true, roles: ["reviewer"] }],
  };
  // Every worktree manager method is a spy: a refused start reaches none.
  const worktreeCalls: string[] = [];
  services.worktreeManager = new Proxy(services.worktreeManager, {
    get(target, prop): unknown {
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        worktreeCalls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { services, worktreeCalls };
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  const req = new Request(`http://t${url}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return req;
}

async function expectRefusal(res: Response, code: string, reason?: string): Promise<void> {
  expect(res.status).toBe(409);
  const body = ProjectRefusalSchema.parse(await res.json());
  expect(body.error.code).toBe(code as typeof body.error.code);
  if (reason !== undefined) expect(body.error.reason).toBe(reason as typeof body.error.reason);
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => null,
    (err: unknown) => err,
  );
}

function handoffCount(services: Services): number {
  return services.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM handoffs").get()?.n ?? 0;
}

function insertHandoff(services: Services, handoffId: string, projectId: string): void {
  services.db.run(
    `INSERT INTO handoffs (handoff_id, ts, project_id, conversation_id, from_agent, to_agent,
       message, status, use_worktree, branch_name)
     VALUES (?, '2026-11-30T00:00:00.000Z', ?, ?, 'maestro', 'planner', 'work', 'completed', 1, ?)`,
    [handoffId, projectId, `c-${handoffId}`, `agent/${handoffId}`],
  );
}

function insertLongLivedAgent(services: Services, id: string, projectId: string): void {
  services.db.run(
    `INSERT INTO long_lived_agents (id, display_name, working_memory_json, standing_brief,
       created_at, updated_at, project_id) VALUES (?, ?, '{}', 'brief', 1, 1, ?)`,
    [id, id, projectId],
  );
}

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), "non-git-start-guard-"));
});

afterEach(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe("guard helpers", () => {
  test("start refusal answers flag_off for every non-git kind and passes git or unknown ids", async () => {
    const { services } = tempServices();
    await expectRefusal(
      startProjectRefusal(services, "docs")!,
      "project_not_dispatchable",
      "flag_off",
    );
    await expectRefusal(
      startProjectRefusal(services, "notes")!,
      "project_not_dispatchable",
      "flag_off",
    );
    for (const id of ["app", "unknown", null, undefined]) {
      expect(startProjectRefusal(services, id)).toBeNull();
    }
  });

  test("kind refusal answers project_kind_unsupported when any id is non-git", async () => {
    const { services } = tempServices();
    await expectRefusal(
      kindUnsupportedRefusal(services, ["app", "notes"], "plans")!,
      "project_kind_unsupported",
    );
    expect(
      kindUnsupportedRefusal(services, ["app", null, undefined, "unknown"], "plans"),
    ).toBeNull();
  });

  test("a workflow run is refused when its resolved scope is a non-git project", async () => {
    const { services } = tempServices();
    const refused = workflowRunKindRefusal(services, { ok: true, project: "docs" }, {});
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("expected a refusal");
    await expectRefusal(refused.response, "project_kind_unsupported");
    const scope = { ok: true as const, project: "app" };
    expect(workflowRunKindRefusal(services, scope, { project_id: "app" })).toBe(scope);
  });
});

describe("chain starts and hops answer project_not_dispatchable", () => {
  test("POST /chains/start refuses a non-git project without touching the worktree manager", async () => {
    const { services, worktreeCalls } = tempServices();
    const res = await chainsStartRoute(
      post("/chains/start", { initial_agent: "planner", message: "hi", project_id: "docs" }),
      services,
    );
    await expectRefusal(res, "project_not_dispatchable", "flag_off");
    expect(handoffCount(services)).toBe(0);
    expect(worktreeCalls).toEqual([]);
  });

  test("an internal hop answers 409 instead of dropping a known non-git id", async () => {
    const { services, worktreeCalls } = tempServices();
    const res = await chainsStartRoute(
      post("/chains/start", {
        initial_agent: "planner",
        message: "hi",
        project_id: "notes",
        dispatch_kind: "thought_analyzer",
      }),
      services,
    );
    await expectRefusal(res, "project_not_dispatchable", "flag_off");
    expect(handoffCount(services)).toBe(0);
    expect(worktreeCalls).toEqual([]);
  });

  test("POST /handoffs refuses a non-git project", async () => {
    const { services } = tempServices();
    const res = await handoffsCreateRoute(
      post("/handoffs", {
        conversation_id: "c-1",
        from: "maestro",
        to: "planner",
        message: "hop",
        project_id: "docs",
        triggered_by_event_id: "e-1",
      }),
      services,
    );
    await expectRefusal(res, "project_not_dispatchable", "flag_off");
    expect(handoffCount(services)).toBe(0);
  });

  test("a git project starts unchanged", async () => {
    const { services } = tempServices();
    const res = await chainsStartRoute(
      post("/chains/start", {
        initial_agent: "planner",
        message: "hi",
        project_id: "app",
        use_worktree: false,
      }),
      services,
    );
    expect(res.status).toBe(200);
    expect(handoffCount(services)).toBe(1);
  });
});

describe("git-only entry points answer project_kind_unsupported", () => {
  test("POST /tasks", async () => {
    const { services } = tempServices();
    const writer = new TaskWriter(services.db, {
      now: (): number => 1,
      resolveAgent: (): undefined => undefined,
    });
    const refused = await tasksFileRoute(
      post("/tasks", { ...TASK, project_id: "docs" }),
      writer,
      services,
    );
    await expectRefusal(refused, "project_kind_unsupported");
    const filed = await tasksFileRoute(
      post("/tasks", { ...TASK, project_id: "app" }),
      writer,
      services,
    );
    expect(filed.status).toBe(201);
  });

  test("maestro ad-hoc and task-bound sessions", async () => {
    const { services } = tempServices();
    const budgets = { wall_clock_budget_ms: 1000, cost_budget_cents: 10, sub_dispatch_budget: 1 };
    const adhoc = await maestroSessionStartAdhocRoute(
      post("/maestro/sessions/adhoc", {
        message: "m",
        agent_id: "maestro-seat",
        project_id: "notes",
        ...budgets,
      }),
      services,
    );
    await expectRefusal(adhoc, "project_kind_unsupported");
    services.db.run(
      `INSERT INTO tasks (id, created_at, updated_at, created_by_kind, created_by_id, kind,
         priority, prompt, eligibility, requires_review, status, project_id)
       VALUES ('t-docs', 1, 1, 'human', 'cli', 'orchestrate', 'normal', 'p', '{}', 0, 'pending', 'docs')`,
    );
    const bound = await maestroSessionStartRoute(
      post("/maestro/sessions", { task_id: "t-docs", agent_id: "maestro-seat", ...budgets }),
      services,
    );
    await expectRefusal(bound, "project_kind_unsupported");
  });

  test("workflows/run naming a non-git project", async () => {
    const { services } = tempServices();
    let registered = 0;
    (services as { workflowRegistry?: unknown }).workflowRegistry = {
      getEntry: (): unknown => ({ source: "ts", spec: { name: "w" } }),
    };
    (services as { workflowRuns?: unknown }).workflowRuns = {
      register: (): string => {
        registered++;
        return "run-1";
      },
    };
    // A cwd never resolves to a non-git root, so the run names it in its args.
    writeFileSync(join(scratchDir, ".penumbra-project"), "marker-uuid\n");
    const res = await workflowsRunRoute(
      post("/workflows/run", { name: "w", cwd: scratchDir, args: { project_id: "docs" } }),
      services,
    );
    await expectRefusal(res, "project_kind_unsupported");
    expect(registered).toBe(0);
  });

  function writePlan(home: string, taskProject?: string): string {
    const file = join(scratchDir, "plan.md");
    const meta = [
      ...["id: '1.1'", "files:", "  - notes/1.1.md", "file_scope: new", "depends_on: []"],
      ...["parallel_with: []", "preferred_agent: planner", "fallback_agent: planner"],
      ...["task_size: small", "risk_class: paste-ready"],
      ...(taskProject === undefined ? [] : [`project: ${taskProject}`]),
    ];
    const header = ["---", "plan_id: p", `home_project: ${home}`, "---", ""];
    const plan = [...header, "```yaml meta", ...meta, "```", ""];
    writeFileSync(file, plan.join("\n"));
    return file;
  }

  test("plans whose home project is non-git", async () => {
    const { services } = tempServices();
    const res = await plansRegisterRoute(
      post("/plans", { file_path: writePlan("docs") }),
      services,
    );
    await expectRefusal(res, "project_kind_unsupported");
  });

  test("plans with a task in a non-git project", async () => {
    const { services } = tempServices();
    const res = await plansRegisterRoute(
      post("/plans", { file_path: writePlan("app", "notes") }),
      services,
    );
    expect(res.status).toBe(409);
    const body = ProjectRefusalSchema.parse(await res.json());
    expect(body.error).toMatchObject({ code: "project_kind_unsupported", project_id: "notes" });
  });

  test("follow-up turns on a non-git conversation", async () => {
    const { services, worktreeCalls } = tempServices();
    insertHandoff(services, "h-docs", "docs");
    const res = await conversationTurnsRoute(
      post("/conversations/c-h-docs/turns", { message: "again" }),
      "c-h-docs",
      services,
    );
    await expectRefusal(res, "project_kind_unsupported");
    expect(handoffCount(services)).toBe(1);
    expect(worktreeCalls).toEqual([]);
  });

  test("on-demand reviews of a non-git implementer", async () => {
    const { services } = tempServices();
    insertHandoff(services, "h-notes", "notes");
    const res = await reviewsCreateRoute(
      post(
        "/reviews",
        { implementer_handoff: "h-notes", target: { base: SHA, head: SHA } },
        { "idempotency-key": "review-key-0123456789" },
      ),
      services,
    );
    await expectRefusal(res, "project_kind_unsupported");
  });

  test("review admission itself refuses a non-git implementer", async () => {
    const { services } = tempServices();
    const admit = async (
      handoffId: string,
      projectId: string,
    ): Promise<{ error: { code: string; message: string } }> => {
      insertHandoff(services, handoffId, projectId);
      services.db.run(
        "UPDATE handoffs SET chain_task_type = 'implement_small' WHERE handoff_id = ?",
        [handoffId],
      );
      insertLane(services.db, {
        lane_id: `lane-${handoffId}`,
        ts_opened: "2026-11-30T00:00:00.000Z",
        task_class: "STANDARD",
        implementer_handoff: handoffId,
      });
      const admitted = await checkReviewRequest(
        services,
        handoffId,
        { base: SHA, head: SHA },
        new AbortController().signal,
      );
      expect(admitted).toBeInstanceOf(Response);
      return (await (admitted as Response).json()) as { error: { code: string; message: string } };
    };
    // reviews.ts refuses first; this is the admission check's own guard.
    const docs = await admit("h-docs", "docs");
    expect(docs.error.code).toBe("not_eligible");
    expect(docs.error.message).toContain("registered project");
    // A git implementer passes it and fails later, on the made-up target.
    expect((await admit("h-app", "app")).error.message).not.toContain("registered project");
  });

  test("landing a handoff whose project is non-git answers 409 before any gate or git call", async () => {
    const { services } = tempServices();
    const gitCalls: string[][] = [];
    const deps = {
      runGit: (args: string[]) => {
        gitCalls.push(args);
        return Promise.resolve({ code: 1, stdout: "", stderr: "" });
      },
      gh: {},
      now: () => new Date(),
    } as unknown as DispatchLandDeps;
    for (const [handoffId, projectId] of [
      ["h-docs", "docs"],
      ["h-notes", "notes"],
    ] as const) {
      insertHandoff(services, handoffId, projectId);
      for (const force of [false, true]) {
        const res = await dispatchLandRoute(
          post("/dispatch/land", { handoff_id: handoffId, force }),
          services,
          deps,
        );
        expect(res.status).toBe(409);
        const body = ProjectRefusalSchema.parse(await res.json());
        expect(body.error).toMatchObject({
          code: "land_unsupported_for_kind",
          project_id: projectId,
          kind: projectId === "docs" ? "directory" : "scratch",
        });
      }
    }
    expect(gitCalls).toEqual([]);
    insertHandoff(services, "h-app", "app");
    const git = await dispatchLandRoute(
      post("/dispatch/land", { handoff_id: "h-app" }),
      services,
      deps,
    );
    // A git project passes the kind check and reaches the verdict gate.
    expect(await git.json()).toMatchObject({ error: { code: "verdict_unverified" } });
  });

  test("long-lived ticks and goal injection", async () => {
    const { services } = tempServices();
    insertLongLivedAgent(services, "ll-docs", "docs");
    await expectRefusal(
      longLivedTickRoute(post("/long-lived/ll-docs/tick", {}), "ll-docs", services),
      "project_kind_unsupported",
    );
    await expectRefusal(
      await longLivedInjectGoalRoute(
        post("/long-lived/ll-docs/goal", { goal: "g" }),
        "ll-docs",
        services,
      ),
      "project_kind_unsupported",
    );
  });

  test("the orchestrate and long-lived internal starts", async () => {
    const { services, worktreeCalls } = tempServices();
    insertLongLivedAgent(services, "ll-notes", "notes");
    const orchestrate = await rejectionOf(
      chainStartForOrchestrate(services, {
        initial_agent: "planner",
        message: "m",
        project_id: "docs",
      }),
    );
    expect(orchestrate).toMatchObject({
      status: 409,
      body: { error: { code: "project_kind_unsupported" } },
    });
    const tick = await rejectionOf(
      spawnLongLivedTick(services, { agent_id: "ll-notes", tick_id: "t" }),
    );
    expect(String(tick)).toMatch(/\(409\).*project_kind_unsupported/);
    expect(handoffCount(services)).toBe(0);
    expect(worktreeCalls).toEqual([]);
  });

  test("the post-implementation-review sweeper skips a non-git project", async () => {
    const { services } = tempServices();
    const entry = (project_id: string, kind?: "directory"): ProjectEntry => ({
      project_id,
      kind,
      root_path: scratchDir,
      post_implementation_reviewer: "maestro-seat",
    });
    const laneQueries = (entries: ProjectEntry[]): Promise<number> => {
      services.projectRegistry = new ProjectRegistry(
        new Map(entries.map((e) => [e.project_id, e])),
      );
      const spy = spyOn(services.db, "query");
      const cursor = { completed: "", pending: new Map<string, string>() };
      return runPostImplementationReviewSweep(services, new AbortController().signal, cursor)
        .then(() => spy.mock.calls.filter(([sql]) => sql.includes("lane_ledger")).length)
        .finally(() => {
          spy.mockRestore();
        });
    };
    expect(await laneQueries([entry("docs", "directory")])).toBe(0);
    expect(await laneQueries([entry("app")])).toBeGreaterThan(0);
  });
});
