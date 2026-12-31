import { TaskRouterConfigSchema } from "@penumbra/config";
import {
  buildServices,
  loadSqliteVec,
  migrate,
  ProjectRegistry,
  type Services,
  type Watchdog,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { buildRegistry } from "@penumbra/workflows";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setPrincipalForTest } from "@src/auth.js";
import { chainStartFromInput } from "@src/routes/chains.js";
import { inferenceScopeOf, recordInferenceScope } from "@src/routes/inference-scope.js";
import {
  isolationRequirementOf,
  recordIsolationRequirement,
} from "@src/routes/isolation-requirement.js";
import { workflowsRunRoute } from "@src/routes/workflows.js";
import { createWorkflowRunsRegistry } from "@src/services/workflow-runs-registry.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded in this process
}

const RAW_DISPATCH_WORKFLOW = `import type { WorkflowSpec, WorkflowFn } from '@penumbra/workflows';
const spec: WorkflowSpec = {
  name: 'native-dispatch-context',
  description: 'dispatches through the raw daemon workflow context',
  triggers: [{ kind: 'manual' }],
  recall: [],
  output: [],
  run: { kind: 'ts-function' },
};
export default spec;
export const fn: WorkflowFn = async (ctx) => {
  const rawCtx = ctx as { chainStart: (input: unknown) => Promise<Response> | Response };
  const count = typeof ctx.args.count === 'number' ? ctx.args.count : 1;
  const delayMs = typeof ctx.args.delay_ms === 'number' ? ctx.args.delay_ms : 0;
  if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
  const results = [];
  for (let i = 0; i < count; i += 1) {
    const response = await rawCtx.chainStart({
      initial_agent: typeof ctx.args.initial_agent === 'string' ? ctx.args.initial_agent : 'codex',
      message: typeof ctx.args.message === 'string' ? ctx.args.message : 'native child dispatch',
      task_name: \`native-binding-\${String(i + 1)}\`,
      branch_type: 'feature',
      project_id: typeof ctx.args.project_id === 'string' ? ctx.args.project_id : ctx.project,
      task_type: 'implement_small',
      task_class: 'TRIVIAL',
      branch_base: 'release/base',
      trust_mode: 'all',
      max_hops: 3,
      use_worktree: true,
      isolated_install: false,
      tool_free: true,
      dispatch_kind: 'workflow',
      workflow_run_id: 'wfrun-foreign',
    });
    results.push({ status: response.status, body: await response.json().catch(() => null) });
  }
  return { results };
};
`;

type HandoffRow = {
  handoff_id: string;
  to_agent: string;
  project_id: string | null;
  chain_trust_mode: string | null;
  chain_task_type: string | null;
  branch_base: string | null;
  branch_name: string | null;
  isolated_install: number | null;
  chain_max_hops: number | null;
  use_worktree: number | null;
  dispatch_kind: string | null;
  workflow_run_id: string | null;
};

type Harness = {
  services: Services;
  db: Database;
  workflowRuns?: ReturnType<typeof createWorkflowRunsRegistry>;
};

async function setupHarness(
  root: string,
  opts: { withRunRegistry: boolean; foreignRunProject?: string; toolFreeRole?: boolean },
): Promise<Harness> {
  writeFileSync(join(root, ".penumbra-project"), "test-project\n");
  mkdirSync(join(root, "playbooks"), { recursive: true });
  mkdirSync(join(root, "workflows/native-dispatch-context"), { recursive: true });
  writeFileSync(join(root, "workflows/native-dispatch-context/workflow.ts"), RAW_DISPATCH_WORKFLOW);
  const registry = await buildRegistry({
    playbooksDir: join(root, "playbooks"),
    workflowsDir: join(root, "workflows"),
  });
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const foreignRoot = join(root, "foreign-project-root");
  mkdirSync(foreignRoot, { recursive: true });
  const projectRegistry = new ProjectRegistry(
    new Map([
      ["test-project", { project_id: "test-project", root_path: root }],
      ["foreign-project", { project_id: "foreign-project", root_path: foreignRoot }],
    ]),
  );
  const runIds = opts.foreignRunProject ? ["wfrun-foreign", "wfrun-current"] : ["wfrun-current"];
  const workflowRuns = opts.withRunRegistry
    ? createWorkflowRunsRegistry({
        uuid: () => runIds.shift() ?? "wfrun-unexpected",
        clock: () => new Date("2026-09-12T12:00:00.000Z"),
        db,
        storageRoot: root,
      })
    : undefined;
  if (workflowRuns && opts.foreignRunProject) {
    expect(workflowRuns.register("foreign-workflow", opts.foreignRunProject)).toBe("wfrun-foreign");
  }
  let uuidCounter = 0;
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: root,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-09-12T12:00:00.000Z"),
    uuid: () => `native-${String(++uuidCounter)}`,
    agentRegistry: opts.toolFreeRole ? ["http-seat"] : ["codex"],
    agentRouting: opts.toolFreeRole
      ? {
          agents: [
            {
              name: "http-seat",
              roles: ["executor"],
              adapter: "openai-compat-http",
              pricing_mode: "subscription",
              subscription_provider: "openai",
            },
          ],
          default_roles: {},
          role_exploration_policy: "ranked-first",
        }
      : undefined,
    projectRegistry,
    workflowRegistry: registry,
    workflowRuns,
    worktreeRootDir: join(root, "worktrees"),
  });
  const watchdog: Watchdog = {
    recordHeartbeat: (): void => undefined,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): string[] => [],
    getStaleHeartbeatAges: (): { worker_id: string; last_seen_age_ms: number }[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };
  services.watchdog = watchdog;
  services.agentchatConfig = {
    agents: opts.toolFreeRole
      ? [{ name: "http-seat", adapter: "openai-compat-http", roles: ["executor"] }]
      : [{ name: "codex", adapter: "codex-cli", roles: [] }],
  };
  if (!opts.toolFreeRole) {
    // #713: a neutral seat for the isolation test below, added beside the
    // harness's existing seat so earlier tests are unchanged.
    services.agentRegistry = [...(services.agentRegistry ?? []), "fixture-agent"];
    services.agentchatConfig = {
      agents: [
        ...(services.agentchatConfig.agents ?? []),
        { name: "fixture-agent", adapter: "stdio-acp", roles: [] },
      ],
    };
  }
  if (opts.toolFreeRole) {
    services.taskRouterConfig = TaskRouterConfigSchema.parse({ mode: "auto" });
    services.modelAliasMap = {};
  }
  return { services, db, workflowRuns };
}

async function runWorkflow(
  services: Services,
  root: string,
  args: Record<string, unknown>,
): Promise<Response> {
  return await workflowsRunRoute(
    new Request("http://localhost/workflows/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "native-dispatch-context",
        cwd: root,
        wait: true,
        args,
      }),
    }),
    services,
  );
}

function readHandoffs(db: Database): HandoffRow[] {
  return db
    .query<HandoffRow, []>(
      `SELECT handoff_id, to_agent, project_id, chain_trust_mode, chain_task_type,
              branch_base, branch_name, isolated_install, chain_max_hops,
              use_worktree, dispatch_kind, workflow_run_id
         FROM handoffs
        ORDER BY handoff_id`,
    )
    .all();
}

test("HTTP workflow raw dispatch binds the registered run and preserves chain input fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-context-"));
  const { services, db, workflowRuns } = await setupHarness(root, {
    withRunRegistry: true,
    foreignRunProject: "test-project",
  });
  try {
    const response = await runWorkflow(services, root, { count: 2 });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      workflow_run_id?: string | null;
      outcome?: string;
      runResult?: { results?: { status: number }[] };
    };
    expect(body.outcome).toBe("success");
    expect(body.workflow_run_id).toBe("wfrun-current");
    expect(body.runResult?.results?.map((result) => result.status)).toEqual([200, 200]);
    expect(workflowRuns?.verify("wfrun-current")).toMatchObject({
      workflow_name: "native-dispatch-context",
      project_id: "test-project",
    });

    const rows = readHandoffs(db);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.project_id).toBe("test-project");
      expect(row.chain_trust_mode).toBe("all");
      expect(row.chain_task_type).toBe("implement_small");
      expect(row.branch_base).toBe("release/base");
      expect(row.branch_name?.startsWith("feature/native-binding-")).toBe(true);
      expect(row.isolated_install).toBe(0);
      expect(row.chain_max_hops).toBe(3);
      expect(row.use_worktree).toBe(1);
      expect(row.dispatch_kind).toBe("workflow");
      expect(row.workflow_run_id).toBe("wfrun-current");
    }

    const first = rows[0];
    const second = rows[1];
    if (!first || !second) throw new Error("expected two workflow handoffs");
    expect(
      services.handoffWriter.claimDispatch(first.handoff_id, "fake-worker", {
        workflow_run_id: "wfrun-current",
        maxWorkflowSiblingsPerWorker: 1,
      }),
    ).toBe(true);
    expect(
      services.handoffWriter.claimDispatch(second.handoff_id, "fake-worker", {
        workflow_run_id: "wfrun-current",
        maxWorkflowSiblingsPerWorker: 1,
      }),
    ).toBe(false);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("raw dispatch cannot retain a supplied run token when no run was registered", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-no-run-"));
  const { services, db } = await setupHarness(root, { withRunRegistry: false });
  try {
    const response = await runWorkflow(services, root, {});
    expect(response.status).toBe(200);
    const body = (await response.json()) as { workflow_run_id?: string | null; outcome?: string };
    expect(body.outcome).toBe("success");
    expect(body.workflow_run_id).toBeNull();
    const rows = readHandoffs(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dispatch_kind).toBe("workflow");
    expect(rows[0]?.workflow_run_id).toBeNull();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("raw dispatch preserves tool_free through the real role-routing consumer", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-tool-free-"));
  const { services, db } = await setupHarness(root, {
    withRunRegistry: true,
    toolFreeRole: true,
  });
  try {
    const response = await runWorkflow(services, root, { initial_agent: "executor" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      outcome?: string;
      runResult?: { results?: { status: number; body?: { routed_agent?: string } }[] };
    };
    expect(body.outcome).toBe("success");
    expect(body.runResult?.results).toHaveLength(1);
    expect(body.runResult?.results?.[0]?.status).toBe(200);
    expect(body.runResult?.results?.[0]?.body?.routed_agent).toBe("http-seat");
    const rows = readHandoffs(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.to_agent).toBe("http-seat");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("foreign run identity cannot exempt a raw dispatch from project mismatch enforcement", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-project-mismatch-"));
  const { services, db } = await setupHarness(root, {
    withRunRegistry: true,
    foreignRunProject: "foreign-project",
  });
  const prior = process.env.PENUMBRA_REQUIRE_PROMPT_PROJECT_MATCH;
  process.env.PENUMBRA_REQUIRE_PROMPT_PROJECT_MATCH = "1";
  try {
    const response = await runWorkflow(services, root, {
      project_id: "foreign-project",
      message: `inspect ${join(root, "current-project.ts")}`,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      outcome?: string;
      runResult?: { results?: { status: number }[] };
    };
    expect(body.outcome).toBe("success");
    expect(body.runResult?.results?.map((result) => result.status)).toEqual([400]);
    expect(readHandoffs(db)).toHaveLength(0);
  } finally {
    if (prior === undefined) delete process.env.PENUMBRA_REQUIRE_PROMPT_PROJECT_MATCH;
    else process.env.PENUMBRA_REQUIRE_PROMPT_PROJECT_MATCH = prior;
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("raw dispatch remains blocked after the workflow run deadline expires", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-expired-"));
  const { services, db } = await setupHarness(root, { withRunRegistry: true });
  try {
    const response = await runWorkflow(services, root, {
      delay_ms: 30,
      run_timeout_ms: 5,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      outcome?: string;
      runResult?: { results?: { status: number }[] };
    };
    expect(body.outcome).toBe("success");
    expect(body.runResult?.results?.map((result) => result.status)).toEqual([408]);
    expect(readHandoffs(db)).toHaveLength(0);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// #713: a workflow run started on behalf of a constrained caller — through an
// MCP workflow_run from inside a t1_required dispatch, or by a worker token
// that already holds one — must raise the ambient requirement onto every
// chain the workflow context starts.
test("a workflow run inherits the ambient dispatch's isolation requirement", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-ambient-"));
  const { services, db } = await setupHarness(root, { withRunRegistry: false });
  try {
    recordIsolationRequirement(services, "h-ambient", "t1_required", "2026-09-12T12:00:00.000Z");
    const response = await workflowsRunRoute(
      new Request("http://localhost/workflows/run", {
        method: "POST",
        headers: { "content-type": "application/json", "x-penumbra-handoff-id": "h-ambient" },
        body: JSON.stringify({
          name: "native-dispatch-context",
          cwd: root,
          wait: true,
          args: { count: 1 },
        }),
      }),
      services,
    );
    expect(response.status).toBe(200);
    const rows = readHandoffs(db);
    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (!first) throw new Error("expected one workflow handoff");
    expect(isolationRequirementOf(services, first.handoff_id)).toBe("t1_required");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a worker holding a constrained dispatch raises its workflow's child chains", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-worker-"));
  const { services, db } = await setupHarness(root, { withRunRegistry: false });
  try {
    const held = await chainStartFromInput(
      {
        initial_agent: "fixture-agent",
        message: "run the heavy suite",
        use_worktree: false,
        task_type: "implement_substantial",
        isolation_requirement: "t1_required",
      },
      services,
    );
    const heldBody = (await held.json()) as { handoff_id: string };
    db.query("UPDATE handoffs SET status = 'dispatched', worker_id = ? WHERE handoff_id = ?").run(
      "w-holder",
      heldBody.handoff_id,
    );

    const req = new Request("http://localhost/workflows/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "native-dispatch-context",
        cwd: root,
        wait: true,
        args: { count: 1 },
      }),
    });
    setPrincipalForTest(req, { kind: "worker", worker_id: "w-holder", token_hash: "h" });
    const response = await workflowsRunRoute(req, services);
    expect(response.status).toBe(200);

    const rows = readHandoffs(db).filter((row) => row.handoff_id !== heldBody.handoff_id);
    expect(rows).toHaveLength(1);
    const first = rows[0];
    if (!first) throw new Error("expected one workflow child handoff");
    expect(isolationRequirementOf(services, first.handoff_id)).toBe("t1_required");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// A workflow_run from inside a withheld dispatch (a fan-out, say) declares that
// dispatch as its ambient handoff: every chain the workflow context starts
// keeps the expiring-credit withhold.
async function startAmbientChain(
  services: Services,
  extra: { expiring_credit?: "withhold" },
): Promise<string> {
  const res = await chainStartFromInput(
    {
      initial_agent: "fixture-agent",
      message: "fan the work out",
      use_worktree: false,
      task_type: "implement_substantial",
      ...extra,
    },
    services,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { handoff_id: string }).handoff_id;
}

async function runWorkflowUnder(
  services: Services,
  root: string,
  ambientHandoffId: string,
): Promise<Response> {
  return await workflowsRunRoute(
    new Request("http://localhost/workflows/run", {
      method: "POST",
      headers: { "content-type": "application/json", "x-penumbra-handoff-id": ambientHandoffId },
      body: JSON.stringify({
        name: "native-dispatch-context",
        cwd: root,
        wait: true,
        args: { count: 1 },
      }),
    }),
    services,
  );
}

function handoffCredit(db: Database, handoffId: string): string | null | undefined {
  return db
    .query<
      { expiring_credit: string | null },
      [string]
    >("SELECT expiring_credit FROM handoffs WHERE handoff_id = ?")
    .get(handoffId)?.expiring_credit;
}

test("a workflow run inside a withheld dispatch starts withheld chains", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-withhold-"));
  const { services, db } = await setupHarness(root, { withRunRegistry: false });
  try {
    const ambient = await startAmbientChain(services, { expiring_credit: "withhold" });
    const response = await runWorkflowUnder(services, root, ambient);
    expect(response.status).toBe(200);
    const children = readHandoffs(db).filter((row) => row.handoff_id !== ambient);
    expect(children).toHaveLength(1);
    expect(handoffCredit(db, children[0]?.handoff_id ?? "")).toBe("withhold");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a workflow run inside an unwithheld dispatch starts unwithheld chains", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-no-withhold-"));
  const { services, db } = await setupHarness(root, { withRunRegistry: false });
  try {
    const ambient = await startAmbientChain(services, {});
    const response = await runWorkflowUnder(services, root, ambient);
    expect(response.status).toBe(200);
    const children = readHandoffs(db).filter((row) => row.handoff_id !== ambient);
    expect(children).toHaveLength(1);
    expect(handoffCredit(db, children[0]?.handoff_id ?? "")).toBeNull();
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// A workflow run from inside a local_only dispatch starts sub-dispatches of it:
// every chain its context starts is local_only, so a non-local seat is refused.
async function runWorkflowUnderLocalOnly(
  initialAgent: string,
): Promise<{ statuses: number[]; children: HandoffRow[]; services: Services }> {
  const root = mkdtempSync(join(tmpdir(), "wf-native-dispatch-local-only-"));
  const { services, db } = await setupHarness(root, { withRunRegistry: false });
  try {
    services.agentRegistry = [...(services.agentRegistry ?? []), "local-seat"];
    services.agentchatConfig = {
      agents: [
        ...(services.agentchatConfig?.agents ?? []),
        { name: "local-seat", adapter: "stdio-acp", roles: [], api_provider: "local" },
      ],
    };
    recordInferenceScope(services, "h-local-ambient", "local_only", "2026-09-12T12:00:00.000Z");
    const response = await workflowsRunRoute(
      new Request("http://localhost/workflows/run", {
        method: "POST",
        headers: { "content-type": "application/json", "x-penumbra-handoff-id": "h-local-ambient" },
        body: JSON.stringify({
          name: "native-dispatch-context",
          cwd: root,
          wait: true,
          args: { count: 1, initial_agent: initialAgent },
        }),
      }),
      services,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { runResult?: { results?: { status: number }[] } };
    return {
      statuses: body.runResult?.results?.map((result) => result.status) ?? [],
      children: readHandoffs(db),
      services,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a workflow run inside a local_only dispatch starts local_only chains", async () => {
  const { statuses, children, services } = await runWorkflowUnderLocalOnly("local-seat");
  expect(statuses).toEqual([200]);
  expect(children).toHaveLength(1);
  expect(inferenceScopeOf(services, children[0]?.handoff_id ?? "")).toBe("local_only");
  services.db.close();
});

test("a workflow run inside a local_only dispatch cannot start a chain on a non-local seat", async () => {
  const { statuses, children, services } = await runWorkflowUnderLocalOnly("codex");
  expect(statuses).toEqual([422]);
  expect(children).toHaveLength(0);
  services.db.close();
});
