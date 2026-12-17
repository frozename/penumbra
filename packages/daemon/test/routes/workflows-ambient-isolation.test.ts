import { buildServices, loadSqliteVec, migrate, type Services, TaskWriter } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { buildRegistry } from "@penumbra/workflows";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setPrincipalForTest } from "@src/auth.js";
import { isolationRequirementOf } from "@src/routes/isolation-requirement.js";
import { tasksFileRoute } from "@src/routes/tasks.js";
import { workflowsRunRoute, workflowsTriggerRoute } from "@src/routes/workflows.js";
import { createWorkflowRunsRegistry } from "@src/services/workflow-runs-registry.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

const START_MS = new Date("2026-11-17T12:00:00.000Z").getTime();

const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Bun.sleep(5);
});

interface SinkCapture {
  handoffHeader: string | null;
  body: Record<string, unknown> | null;
  taskId: string | null;
}

interface Ctx {
  services: Services;
  capture: SinkCapture;
  root: string;
  storageRoot: string;
}

// #713 r8: the daemon-side ambient forwarding (workflowsRunRoute -> exec opts
// -> the task output sink) had no test — reverting either half left the whole
// daemon suite green. This drives a real run whose task sink POSTs /tasks at
// a stub server wired to the real tasksFileRoute, and asserts the filed task
// carries the run's t1_required with both the header and the raise field.
function triggerSinkWorkflowSource(name: string, event: string): string {
  return `import type { WorkflowSpec, WorkflowFn } from '@penumbra/workflows';
const spec: WorkflowSpec = {
  name: ${JSON.stringify(name)},
  description: 'files an orchestrate task through the trigger run',
  triggers: [{ kind: 'lifecycle', event: ${JSON.stringify(event)} }],
  recall: [],
  output: [
    {
      kind: 'task',
      prompt: 'file the constrained task',
      task_kind: 'orchestrate',
      eligibility: { allow_agents: ['codex'] },
    },
  ],
  run: { kind: 'ts-function' },
};
export default spec;
export const fn: WorkflowFn = async () => ({ outcome: 'success' });
`;
}

async function setup(): Promise<Ctx> {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const root = mkdtempSync(join(tmpdir(), "wf-ambient-"));
  const storageRoot = mkdtempSync(join(tmpdir(), "wf-ambient-store-"));
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, ".penumbra-project"), "penumbra\n");
  mkdirSync(join(root, "workflows/ambient-sink"), { recursive: true });
  writeFileSync(
    join(root, "workflows/ambient-sink/workflow.ts"),
    `import type { WorkflowSpec, WorkflowFn } from '@penumbra/workflows';
const spec: WorkflowSpec = {
  name: 'ambient-sink',
  description: 'files an orchestrate task through the ambient run',
  triggers: [{ kind: 'manual' }],
  recall: [],
  output: [
    {
      kind: 'task',
      prompt: 'file the constrained task',
      task_kind: 'orchestrate',
      eligibility: { allow_agents: ['codex'] },
    },
  ],
  run: { kind: 'ts-function' },
};
export default spec;
export const fn: WorkflowFn = async () => ({ outcome: 'success' });
`,
  );
  // #713 r9: the trigger path forwards the caller's ambient to inline and
  // detached runs; each shape gets its own task-sink workflow.
  mkdirSync(join(root, "workflows/ambient-trigger-inline"), { recursive: true });
  writeFileSync(
    join(root, "workflows/ambient-trigger-inline/workflow.ts"),
    triggerSinkWorkflowSource("ambient-trigger-inline", "session-start"),
  );
  mkdirSync(join(root, "workflows/session-handoff"), { recursive: true });
  writeFileSync(
    join(root, "workflows/session-handoff/workflow.ts"),
    triggerSinkWorkflowSource("session-handoff", "stop"),
  );

  const reg = await buildRegistry({
    playbooksDir: join(root, "playbooks"),
    workflowsDir: join(root, "workflows"),
  });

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
    agentRegistry: ["codex"],
  });
  services.agentchatConfig = {
    agents: [{ name: "codex", roles: [], maestro_capable: true }],
  };
  services.workflowRegistry = reg as unknown as Services["workflowRegistry"];
  services.workflowRuns = createWorkflowRunsRegistry({
    uuid: (): string => `wfrun-${String(++n)}`,
    clock: (): Date => new Date(START_MS),
    db,
    storageRoot,
  });

  const taskWriter = new TaskWriter(db, {
    now: (): number => START_MS,
    resolveAgent: (name: string) =>
      name === "codex" ? { name, maestro_capable: true, tags: [], tier: "standard" } : undefined,
  });

  const capture: SinkCapture = { handoffHeader: null, body: null, taskId: null };
  const server = Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/tasks") {
        capture.handoffHeader = req.headers.get("x-penumbra-handoff-id");
        capture.body = (await req.json()) as Record<string, unknown>;
        const forwarded = new Request("http://x/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(capture.body),
        });
        setPrincipalForTest(forwarded, { kind: "shared", via: "config" });
        const res = await tasksFileRoute(forwarded, taskWriter, services);
        const data = (await res.json()) as { task_id?: string };
        capture.taskId = data.task_id ?? null;
        return new Response(JSON.stringify(data), {
          status: res.status,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  writeFileSync(join(storageRoot, "port"), String(server.port));
  writeFileSync(join(storageRoot, "token"), "stub-token");
  cleanups.push(() => {
    try {
      services.supervisor.stopAll();
    } catch {
      /* already stopped */
    }
    db.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(storageRoot, { recursive: true, force: true });
  });

  return { services, capture, root, storageRoot };
}

test("a workflow run under an ambient t1_required dispatch files a constrained task", async () => {
  const { services, capture, root } = await setup();

  services.dispatchEventLog.record({
    handoff_id: "h-ambient",
    source: "daemon",
    kind: "dispatch.isolation_requirement",
    ts: new Date(START_MS).toISOString(),
    meta: { requirement: "t1_required" },
  });

  const req = new Request("http://x/workflows/run", {
    method: "POST",
    headers: { "content-type": "application/json", "x-penumbra-handoff-id": "h-ambient" },
    body: JSON.stringify({ name: "ambient-sink", cwd: root, wait: true }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });

  const res = await workflowsRunRoute(req, services);
  expect(res.status).toBe(200);

  // The sink re-declared the ambient handoff and raised the run's resolved
  // requirement in the body; both halves of the daemon-side forwarding.
  expect(capture.handoffHeader).toBe("h-ambient");
  expect(capture.body?.["isolation_requirement_raise"]).toBe("t1_required");
  expect(capture.taskId).not.toBeNull();
  const taskId = capture.taskId as string;
  expect(isolationRequirementOf(services, taskId)).toBe("t1_required");
});

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  do {
    if (predicate()) return;
    await Bun.sleep(10);
  } while (Date.now() < deadline);
  throw new Error("condition not reached before timeout");
}

function codexIngress(deliveryId: string): Record<string, unknown> {
  return {
    harness: "codex",
    role: "maestro",
    lineage: "root",
    provenance: "verified-session-correlation",
    is_child: false,
    parent_session_id: null,
    agent_id: null,
    agent_type: null,
    source: "startup",
    turn_id: null,
    tool_use_id: null,
    delivery_id: deliveryId,
    transcript_format: null,
  };
}

// #713 r9: /workflows/trigger forwards the caller's ambient requirement to
// matched runs; replacing the capture with {} must fail these tests.
test("an inline /workflows/trigger under a t1 ambient files a constrained task", async () => {
  const { services, capture, root } = await setup();

  services.dispatchEventLog.record({
    handoff_id: "h-ambient",
    source: "daemon",
    kind: "dispatch.isolation_requirement",
    ts: new Date(START_MS).toISOString(),
    meta: { requirement: "t1_required" },
  });

  const req = new Request("http://x/workflows/trigger", {
    method: "POST",
    headers: { "content-type": "application/json", "x-penumbra-handoff-id": "h-ambient" },
    body: JSON.stringify({
      event: { kind: "lifecycle", event: "session-start" },
      cwd: root,
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });

  const res = await workflowsTriggerRoute(req, services);
  expect(res.status).toBe(200);
  expect(((await res.json()) as { matched: string[] }).matched).toContain("ambient-trigger-inline");

  await waitUntil(() => capture.taskId !== null);
  expect(capture.handoffHeader).toBe("h-ambient");
  expect(capture.body?.["isolation_requirement_raise"]).toBe("t1_required");
  expect(isolationRequirementOf(services, capture.taskId as string)).toBe("t1_required");
});

test("a detached /workflows/trigger under a t1 ambient files a constrained task", async () => {
  const { services, capture, root } = await setup();

  services.dispatchEventLog.record({
    handoff_id: "h-ambient",
    source: "daemon",
    kind: "dispatch.isolation_requirement",
    ts: new Date(START_MS).toISOString(),
    meta: { requirement: "t1_required" },
  });

  const req = new Request("http://x/workflows/trigger", {
    method: "POST",
    headers: { "content-type": "application/json", "x-penumbra-handoff-id": "h-ambient" },
    body: JSON.stringify({
      event: { kind: "lifecycle", event: "stop" },
      cwd: root,
      session_id: "sess-detached-ambient",
      transcript_path: "/tmp/codex-transcript.jsonl",
      ingress: codexIngress("delivery-detached-ambient"),
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });

  const res = await workflowsTriggerRoute(req, services);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { matched: string[]; workflow_run_ids?: string[] };
  expect(body.matched).toContain("session-handoff");
  expect(body.workflow_run_ids?.length).toBe(1);

  await waitUntil(() => capture.taskId !== null);
  expect(capture.handoffHeader).toBe("h-ambient");
  expect(capture.body?.["isolation_requirement_raise"]).toBe("t1_required");
  expect(isolationRequirementOf(services, capture.taskId as string)).toBe("t1_required");
});

test("a workflow run with no ambient declaration files an unconstrained task", async () => {
  const { services, capture, root } = await setup();

  const req = new Request("http://x/workflows/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "ambient-sink", cwd: root, wait: true }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });

  const res = await workflowsRunRoute(req, services);
  expect(res.status).toBe(200);

  expect(capture.handoffHeader).toBeNull();
  expect("isolation_requirement_raise" in (capture.body ?? {})).toBe(false);
  expect(capture.taskId).not.toBeNull();
  const taskId = capture.taskId as string;
  expect(isolationRequirementOf(services, taskId)).toBeNull();
});
