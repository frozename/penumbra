import { afterEach, expect, test } from "bun:test";

import {
  type AttributionDaemon,
  MAESTRO_AGENT,
  OTHER_ATTRIBUTION,
  ROOT_ATTRIBUTION,
  startAttributionDaemon,
  storedTaskColumns,
} from "../helpers/attribution-daemon.js";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function open(flag = true): AttributionDaemon {
  daemon = startAttributionDaemon({ flag });
  return daemon;
}

async function startAdhoc(
  d: AttributionDaemon,
  attribution?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await d.call("POST", "/maestro/sessions/adhoc", {
    message: "summarize the release",
    agent_id: MAESTRO_AGENT,
    wall_clock_budget_ms: 600_000,
    cost_budget_cents: 50,
    sub_dispatch_budget: 5,
    ...(attribution === undefined ? {} : { attribution }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function fileTask(
  d: AttributionDaemon,
  body: Record<string, unknown>,
  bearer?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await d.call(
    "POST",
    "/tasks",
    { prompt: "do the thing", created_by_kind: "human", created_by_id: "op", ...body },
    bearer,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function taskAttribution(d: AttributionDaemon, taskId: string): Promise<unknown> {
  const res = await d.call("GET", `/tasks/${taskId}`);
  expect(res.status).toBe(200);
  const task = (await res.json()) as Record<string, unknown>;
  expect(Object.keys(task).filter((key) => key.startsWith("attribution_"))).toEqual([]);
  return task.attribution;
}

async function listTaskIds(d: AttributionDaemon, query: string): Promise<string[]> {
  const res = await d.call("GET", `/tasks?${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { tasks: { id: string }[] }).tasks.map((task) => task.id).sort();
}

test("the ad-hoc session start stamps both the filed task and the started chain", async () => {
  const d = open();
  const started = await startAdhoc(d, ROOT_ATTRIBUTION);
  expect(started.status).toBe(201);
  const session = started.body.session as { task_id: string };
  expect(await taskAttribution(d, session.task_id)).toEqual(ROOT_ATTRIBUTION);

  const handoff = await d.call("GET", `/handoffs/${started.body.chain_handoff_id as string}`);
  expect(
    ((await handoff.json()) as { handoff: { attribution?: unknown } }).handoff.attribution,
  ).toEqual(ROOT_ATTRIBUTION);
});

test("GET /tasks?attribution.session= filters and a child task inherits", async () => {
  const d = open();
  const started = await startAdhoc(d, ROOT_ATTRIBUTION);
  const parentId = (started.body.session as { task_id: string }).task_id;
  const child = await fileTask(d, { parent_task_id: parentId, attribution: OTHER_ATTRIBUTION });
  expect(child.status).toBe(201);
  const childId = child.body.task_id as string;
  expect(await taskAttribution(d, childId)).toEqual({ ...ROOT_ATTRIBUTION, task: null });

  const workerToken = await d.workerToken("w-child");
  const grandchild = await fileTask(d, { parent_task_id: childId }, workerToken);
  expect(grandchild.status).toBe(201);
  expect(await taskAttribution(d, grandchild.body.task_id as string)).toEqual({
    ...ROOT_ATTRIBUTION,
    task: null,
  });

  const other = await fileTask(d, { attribution: OTHER_ATTRIBUTION });
  const plain = await fileTask(d, {});
  expect(await taskAttribution(d, plain.body.task_id as string)).toBeUndefined();

  expect(await listTaskIds(d, "attribution.session=ses_a")).toEqual(
    [parentId, childId, grandchild.body.task_id as string].sort(),
  );
  expect(await listTaskIds(d, "attribution.session=ses_b")).toEqual([other.body.task_id as string]);
  expect(await listTaskIds(d, "attribution.run=run_a&kind=work")).toEqual(
    [childId, grandchild.body.task_id as string].sort(),
  );
  // A malformed filter answers in the route's usual query-error shape.
  const badFilter = await d.call("GET", "/tasks?attribution.run=a/b");
  expect(badFilter.status).toBe(400);
  const badBody = (await badFilter.json()) as { error: unknown; details: { path: string[] }[] };
  expect(badBody.error).toBe("invalid_input");
  expect(badBody.details.map((issue) => issue.path)).toEqual([["attribution.run"]]);
});

test("the review task the board files for an attributed task is listed under its session", async () => {
  for (const flag of [true, false]) {
    const d = open(flag);
    const filed = await fileTask(d, { requires_review: true, attribution: ROOT_ATTRIBUTION });
    expect(filed.status).toBe(201);
    const parentId = filed.body.task_id as string;
    const completed = await d.call("POST", `/tasks/${parentId}/complete`, {
      result_summary: "implemented",
    });
    expect(completed.status).toBe(200);
    const reviews = await listTaskIds(d, `parent_task_id=${parentId}&kind=review`);
    expect(reviews).toHaveLength(1);
    const reviewId = reviews[0] ?? "";
    if (flag) {
      expect(await taskAttribution(d, reviewId)).toEqual({ ...ROOT_ATTRIBUTION, task: null });
      expect(await listTaskIds(d, "attribution.session=ses_a&kind=review")).toEqual([reviewId]);
    } else {
      expect(await taskAttribution(d, reviewId)).toBeUndefined();
    }
    d.stop();
    daemon = undefined;
  }
});

test("POST /tasks with the flag on rejects a malformed envelope and ignores a worker's", async () => {
  const d = open();
  const malformed = await fileTask(d, { attribution: { v: 1, workspace: "wsp", session: "a b" } });
  expect(malformed.status).toBe(400);
  expect((malformed.body.error as { code: string }).code).toBe("invalid_attribution");

  const workerToken = await d.workerToken("w-root");
  const fromWorker = await fileTask(d, { attribution: ROOT_ATTRIBUTION }, workerToken);
  expect(fromWorker.status).toBe(201);
  expect(storedTaskColumns(d.services, fromWorker.body.task_id as string)?.attribution_json).toBe(
    null,
  );

  const adhoc = await startAdhoc(d, { v: 1, session: "ses_a" });
  expect(adhoc.status).toBe(400);
  expect((adhoc.body.error as { code: string }).code).toBe("invalid_attribution");
  const tasks = d.services.db
    .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tasks WHERE kind = 'orchestrate'")
    .get();
  expect(tasks?.n).toBe(0);
});

test("with the flag off POST /tasks and the ad-hoc route accept and ignore the field", async () => {
  const d = open(false);
  const filed = await fileTask(d, { attribution: { not: "an envelope" } });
  expect(filed.status).toBe(201);
  expect(storedTaskColumns(d.services, filed.body.task_id as string)?.attribution_json).toBeNull();

  const started = await startAdhoc(d, ROOT_ATTRIBUTION);
  expect(started.status).toBe(201);
  const taskId = (started.body.session as { task_id: string }).task_id;
  expect(storedTaskColumns(d.services, taskId)?.attribution_json).toBeNull();
  expect(await taskAttribution(d, taskId)).toBeUndefined();
});
