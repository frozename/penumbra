import { findStartKey } from "@penumbra/core/idempotency";
import { afterEach, expect, test } from "bun:test";

import {
  type AttributionDaemon,
  MAESTRO_AGENT,
  ROOT_ATTRIBUTION,
  startAttributionDaemon,
} from "../helpers/attribution-daemon.js";

type Mode = "off" | "shadow" | "on";

const KEY = "task-7b1f0c2e94a34d68b5c3";
const FILING = { prompt: "do the thing", created_by_kind: "human", created_by_id: "op" };

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function open(mode: Mode, attribution = false): AttributionDaemon {
  daemon = startAttributionDaemon({
    flag: attribution,
    env: { PENUMBRA_START_IDEMPOTENCY: mode },
  });
  return daemon;
}

async function fileTask(
  d: AttributionDaemon,
  body: Record<string, unknown> = FILING,
  key: string | null = KEY,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await d.call(
    "POST",
    "/tasks",
    body,
    undefined,
    key === null ? {} : { "Idempotency-Key": key },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function count(d: AttributionDaemon, sql: string): number {
  return d.services.db.query<{ n: number }, []>(sql).get()?.n ?? 0;
}

function boardCounts(d: AttributionDaemon): { tasks: number; task_events: number } {
  return {
    tasks: count(d, "SELECT COUNT(*) AS n FROM tasks"),
    task_events: count(d, "SELECT COUNT(*) AS n FROM task_events"),
  };
}

test("task_file replay returns the same task_id with idempotent true", async () => {
  const d = open("on", true);
  const body = { ...FILING, attribution: ROOT_ATTRIBUTION };
  const first = await fileTask(d, body);
  expect(first.status).toBe(201);
  expect(first.body).toEqual({ task_id: expect.any(String) });
  const afterFirst = boardCounts(d);
  expect(afterFirst.tasks).toBe(1);

  const replay = await fileTask(d, {
    attribution: ROOT_ATTRIBUTION,
    created_by_id: "op",
    created_by_kind: "human",
    prompt: "do the thing",
  });
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual({ task_id: first.body.task_id, idempotent: true });
  expect(boardCounts(d)).toEqual(afterFirst);
});

test("a gh_create replay carries the filing's GitHub status", async () => {
  const d = open("on");
  const body = { ...FILING, gh_create: { title: "t" } };
  const first = await fileTask(d, body);
  expect(first.status).toBe(201);
  expect(first.body.gh_create_status).toBe("failed");
  const replay = await fileTask(d, body);
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual({ ...first.body, idempotent: true });
  expect(count(d, "SELECT COUNT(*) AS n FROM tasks")).toBe(1);
});

test("same key different body returns 409 idempotency_key_reuse", async () => {
  const d = open("on");
  expect((await fileTask(d)).status).toBe(201);
  const reused = await fileTask(d, { ...FILING, prompt: "another thing" });
  expect(reused.status).toBe(409);
  expect((reused.body.error as { code: string }).code).toBe("idempotency_key_reuse");

  // One task_file namespace: the ad-hoc route cannot reuse a POST /tasks key.
  const adhoc = await d.call(
    "POST",
    "/maestro/sessions/adhoc",
    {
      message: "summarize the release",
      agent_id: MAESTRO_AGENT,
      wall_clock_budget_ms: 600_000,
      cost_budget_cents: 50,
      sub_dispatch_budget: 5,
    },
    undefined,
    { "Idempotency-Key": KEY },
  );
  expect(adhoc.status).toBe(409);
  expect(count(d, "SELECT COUNT(*) AS n FROM tasks")).toBe(1);
});

test("a refused filing stores no key and a retry files the task", async () => {
  const d = open("on");
  const refused = await fileTask(d, { ...FILING, kind: "not-a-kind" });
  expect(refused.status).toBe(400);
  expect(findStartKey(d.services.db, "task_file", KEY)).toBeNull();
  expect((await fileTask(d, { ...FILING, unknown_field: 1 })).status).toBe(400);
  const filed = await fileTask(d);
  expect(filed.status).toBe(201);
  expect(findStartKey(d.services.db, "task_file", KEY)?.id).toBe(filed.body.task_id as string);
});

test("invalid key format returns 400 and files nothing", async () => {
  const d = open("on");
  const res = await fileTask(d, FILING, "short");
  expect(res.status).toBe(400);
  expect((res.body.error as { code: string }).code).toBe("invalid_idempotency_key");
  expect(count(d, "SELECT COUNT(*) AS n FROM tasks")).toBe(0);
});

test("two concurrent filings with one key file exactly one task", async () => {
  const d = open("on");
  const results = await Promise.all([fileTask(d), fileTask(d), fileTask(d)]);
  expect(results.map((result) => result.status).sort()).toEqual([200, 200, 201]);
  expect(new Set(results.map((result) => result.body.task_id)).size).toBe(1);
  expect(count(d, "SELECT COUNT(*) AS n FROM tasks")).toBe(1);
});

test("flag off ignores the header and shadow records start.idempotency_shadow", async () => {
  const off = open("off");
  const a = await fileTask(off);
  const b = await fileTask(off);
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.body.task_id).not.toBe(b.body.task_id);
  expect(count(off, "SELECT COUNT(*) AS n FROM tasks WHERE idempotency_key IS NOT NULL")).toBe(0);
  off.stop();
  daemon = undefined;

  const shadow = open("shadow");
  const first = await fileTask(shadow);
  const again = await fileTask(shadow);
  const different = await fileTask(shadow, { ...FILING, prompt: "other" });
  for (const result of [first, again, different]) {
    expect(result.status).toBe(201);
    expect(result.body.idempotent).toBeUndefined();
  }
  expect(count(shadow, "SELECT COUNT(*) AS n FROM tasks")).toBe(3);
  expect(findStartKey(shadow.services.db, "task_file", KEY)?.id).toBe(first.body.task_id as string);
  const events = shadow.services.db
    .query<{ handoff_id: string; meta_json: string }, []>(
      "SELECT handoff_id, meta_json FROM dispatch_events WHERE kind = 'start.idempotency_shadow' ORDER BY id",
    )
    .all()
    .map((row) => ({ id: row.handoff_id, meta: JSON.parse(row.meta_json) as unknown }));
  expect(events).toEqual([
    {
      id: first.body.task_id as string,
      meta: { route: "tasks.file", decision: "replay", original_kind: "task" },
    },
    {
      id: first.body.task_id as string,
      meta: { route: "tasks.file", decision: "reuse_conflict", original_kind: "task" },
    },
  ]);
});

test("task reads do not expose the key columns", async () => {
  const d = open("on");
  const filed = await fileTask(d);
  const one = (await (
    await d.call("GET", `/tasks/${filed.body.task_id as string}`)
  ).json()) as Record<string, unknown>;
  expect(one.id).toBe(filed.body.task_id as string);
  const listed = (await (await d.call("GET", "/tasks")).json()) as {
    tasks: Record<string, unknown>[];
  };
  expect(listed.tasks.length).toBe(1);
  expect(
    [one, ...listed.tasks].flatMap((row) =>
      Object.keys(row).filter((k) => k.startsWith("idempotency_")),
    ),
  ).toEqual([]);
});
