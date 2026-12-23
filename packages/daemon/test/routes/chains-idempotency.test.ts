import { TaskRouterConfigSchema } from "@penumbra/config";
import { findStartKey } from "@penumbra/core/idempotency";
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

type Mode = "off" | "shadow" | "on";

const KEY = "run-7b1f0c2e94a34d68b5c3";
const BODY = {
  initial_agent: "executor",
  message: "Add an idempotency key to POST /tasks and cover it with tests.",
  task_class: "STANDARD",
  task_type: "implement_substantial",
};

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function open(
  mode: Mode | null,
  attribution = false,
  store: { dbPath?: string; uuid?: () => string } = {},
): AttributionDaemon {
  daemon = startAttributionDaemon({
    flag: attribution,
    env: mode === null ? {} : { PENUMBRA_START_IDEMPOTENCY: mode },
    ...store,
  });
  // Role routing with the model task router in shadow, so every start writes
  // one routing_decisions row the replay must not repeat.
  Object.assign(daemon.services, {
    agentRouting: {
      agents: [
        { name: MAESTRO_AGENT, roles: ["executor"] },
        { name: "builder", roles: ["executor"] },
      ],
      default_roles: { executor: MAESTRO_AGENT },
    },
    agentRegistry: [MAESTRO_AGENT, "builder"],
    modelAliasMap: {},
    taskRouterConfig: TaskRouterConfigSchema.parse({ mode: "shadow" }),
  });
  return daemon;
}

async function start(
  d: AttributionDaemon,
  body: Record<string, unknown> = BODY,
  key: string | null = KEY,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await d.call(
    "POST",
    "/chains/start",
    body,
    undefined,
    key === null ? {} : { "Idempotency-Key": key },
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function count(d: AttributionDaemon, sql: string): number {
  return d.services.db.query<{ n: number }, []>(sql).get()?.n ?? 0;
}

function rowCounts(d: AttributionDaemon): Record<string, number> {
  return {
    handoffs: count(d, "SELECT COUNT(*) AS n FROM handoffs"),
    lanes: count(d, "SELECT COUNT(*) AS n FROM lane_ledger"),
    prompts: count(d, "SELECT COUNT(*) AS n FROM t0_events WHERE event_type = 'user-prompt'"),
    dispatch_events: count(d, "SELECT COUNT(*) AS n FROM dispatch_events"),
    routing_decisions: count(d, "SELECT COUNT(*) AS n FROM routing_decisions"),
  };
}

function shadowEvents(d: AttributionDaemon): { handoff_id: string; meta: unknown }[] {
  return d.services.db
    .query<{ handoff_id: string; meta_json: string }, []>(
      "SELECT handoff_id, meta_json FROM dispatch_events WHERE kind = 'start.idempotency_shadow' ORDER BY id",
    )
    .all()
    .map((row) => ({ handoff_id: row.handoff_id, meta: JSON.parse(row.meta_json) as unknown }));
}

test("same key same body returns the original response with idempotent true and creates no second handoff", async () => {
  const d = open("on");
  const first = await start(d);
  expect(first.status).toBe(200);
  expect(first.body.idempotent).toBeUndefined();
  expect(count(d, "SELECT COUNT(*) AS n FROM handoffs")).toBe(1);

  const replay = await start(d, {
    task_type: BODY.task_type,
    task_class: BODY.task_class,
    message: BODY.message,
    initial_agent: BODY.initial_agent,
  });
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual({ ...first.body, idempotent: true });
  expect(count(d, "SELECT COUNT(*) AS n FROM handoffs")).toBe(1);
});

test("no second lane is opened and no second routing decision is written on replay", async () => {
  const d = open("on");
  const first = await start(d);
  expect(first.status).toBe(200);
  const afterFirst = rowCounts(d);
  expect(afterFirst).toMatchObject({ handoffs: 1, lanes: 1, prompts: 1, routing_decisions: 1 });

  for (let i = 0; i < 3; i += 1) {
    const replay = await start(d);
    expect(replay.status).toBe(200);
    expect(replay.body.handoff_id).toBe(first.body.handoff_id);
    expect(replay.body.lane_id).toBe(first.body.lane_id);
  }
  expect(rowCounts(d)).toEqual(afterFirst);
});

test("same key different body returns 409 idempotency_key_reuse", async () => {
  const d = open("on");
  expect((await start(d)).status).toBe(200);
  const before = rowCounts(d);
  const reused = await start(d, { ...BODY, message: "a different request" });
  expect(reused.status).toBe(409);
  expect(reused.body).toEqual({
    error: {
      code: "idempotency_key_reuse",
      message: "Idempotency-Key was used with a different request body.",
    },
  });
  // A field the start schema does not know still makes it a different request.
  expect((await start(d, { ...BODY, workload: "implement_substantial" })).status).toBe(409);
  expect(rowCounts(d)).toEqual(before);
});

test("the request hash covers the attribution envelope", async () => {
  const d = open("on", true);
  const first = await start(d, { ...BODY, attribution: ROOT_ATTRIBUTION });
  expect(first.status).toBe(200);
  expect(first.body.attribution).toEqual(ROOT_ATTRIBUTION);
  const replay = await start(d, { ...BODY, attribution: ROOT_ATTRIBUTION });
  expect(replay.body).toEqual({ ...first.body, idempotent: true });
  const other = await start(d, { ...BODY, attribution: { ...ROOT_ATTRIBUTION, run: "run_b" } });
  expect(other.status).toBe(409);
});

test("two concurrent requests with one key create exactly one handoff", async () => {
  const d = open("on");
  const results = await Promise.all([start(d), start(d), start(d)]);
  for (const result of results) expect(result.status).toBe(200);
  expect(new Set(results.map((result) => result.body.handoff_id)).size).toBe(1);
  expect(results.filter((result) => result.body.idempotent === true)).toHaveLength(2);
  expect(rowCounts(d)).toMatchObject({ handoffs: 1, lanes: 1, prompts: 1, routing_decisions: 1 });

  const mixed = await Promise.all([
    start(d, BODY, "key-concurrent-000001"),
    start(d, { ...BODY, message: "other" }, "key-concurrent-000001"),
  ]);
  expect(mixed.map((result) => result.status)).toEqual([200, 409]);
  expect(count(d, "SELECT COUNT(*) AS n FROM handoffs")).toBe(2);
});

test("a guard rejection stores no key and a retry executes", async () => {
  const d = open("on");
  const liveWorker = d.services.watchdog;
  d.services.watchdog = { ...liveWorker, hasActiveWorker: (): boolean => false };
  const refused = await start(d);
  expect(refused.status).toBe(503);
  expect((refused.body.error as { code: string }).code).toBe("no_worker_registered");
  expect(findStartKey(d.services.db, "chain_start", KEY)).toBeNull();
  expect(count(d, "SELECT COUNT(*) AS n FROM handoffs")).toBe(0);

  d.services.watchdog = liveWorker;
  const invalid = await start(d, { ...BODY, task_class: "NOT_A_CLASS" });
  expect(invalid.status).toBe(400);
  expect(findStartKey(d.services.db, "chain_start", KEY)).toBeNull();

  const retried = await start(d);
  expect(retried.status).toBe(200);
  expect(retried.body.idempotent).toBeUndefined();
  expect(findStartKey(d.services.db, "chain_start", KEY)?.id).toBe(
    retried.body.handoff_id as string,
  );
});

test("invalid key format returns 400", async () => {
  const d = open("on");
  for (const key of ["short", "x".repeat(129), "has space-0123456789", "slash/0123456789abcd"]) {
    const res = await start(d, BODY, key);
    expect(res.status).toBe(400);
    expect((res.body.error as { code: string }).code).toBe("invalid_idempotency_key");
  }
  expect(count(d, "SELECT COUNT(*) AS n FROM handoffs")).toBe(0);
  expect((await start(d, BODY, null)).status).toBe(200);
});

test("flag off ignores the header", async () => {
  for (const mode of [null, "off"] as const) {
    const d = open(mode);
    const first = await start(d);
    const second = await start(d);
    const different = await start(d, { ...BODY, message: "other" });
    const invalid = await start(d, BODY, "not a key");
    for (const result of [first, second, different, invalid]) {
      expect(result.status).toBe(200);
      expect(result.body.idempotent).toBeUndefined();
    }
    expect(count(d, "SELECT COUNT(*) AS n FROM handoffs")).toBe(4);
    expect(count(d, "SELECT COUNT(*) AS n FROM handoffs WHERE idempotency_key IS NOT NULL")).toBe(
      0,
    );
    expect(shadowEvents(d)).toEqual([]);
    d.stop();
    daemon = undefined;
  }
});

test("shadow mode executes and records start.idempotency_shadow", async () => {
  const d = open("shadow");
  const first = await start(d);
  expect(first.status).toBe(200);
  expect(findStartKey(d.services.db, "chain_start", KEY)?.id).toBe(first.body.handoff_id as string);
  expect(shadowEvents(d)).toEqual([]);

  const again = await start(d);
  expect(again.status).toBe(200);
  expect(again.body.idempotent).toBeUndefined();
  expect(again.body.handoff_id).not.toBe(first.body.handoff_id);

  const different = await start(d, { ...BODY, message: "other" });
  expect(different.status).toBe(200);

  const invalid = await start(d, BODY, "not a key");
  expect(invalid.status).toBe(200);

  expect(count(d, "SELECT COUNT(*) AS n FROM handoffs")).toBe(4);
  expect(count(d, "SELECT COUNT(*) AS n FROM handoffs WHERE idempotency_key IS NOT NULL")).toBe(1);
  expect(shadowEvents(d)).toEqual([
    {
      handoff_id: first.body.handoff_id as string,
      meta: { route: "chains.start", decision: "replay", original_kind: "handoff" },
    },
    {
      handoff_id: first.body.handoff_id as string,
      meta: { route: "chains.start", decision: "reuse_conflict", original_kind: "handoff" },
    },
  ]);
});

test("a key first stored in shadow replays once the flag is on", async () => {
  const shadow = open("shadow");
  const first = await start(shadow);
  expect(first.status).toBe(200);
  const stored = findStartKey(shadow.services.db, "chain_start", KEY);
  expect(stored?.namespace === "chain_start" ? stored.response_json : null).toBe(
    JSON.stringify(first.body),
  );
  Object.assign(shadow.services.settings, { startIdempotency: "on" });
  const replay = await start(shadow);
  expect(replay.body).toEqual({ ...first.body, idempotent: true });
  expect(count(shadow, "SELECT COUNT(*) AS n FROM handoffs")).toBe(1);
});

test("handoff reads do not expose the key columns", async () => {
  const d = open("on");
  const first = await start(d);
  const res = await d.call("GET", `/handoffs/${first.body.handoff_id as string}`);
  const handoff = ((await res.json()) as { handoff: Record<string, unknown> }).handoff;
  expect(Object.keys(handoff).filter((key) => key.startsWith("idempotency_"))).toEqual([]);
  const listed = await d.call("GET", "/handoffs?status=approved");
  const rows = ((await listed.json()) as { handoffs: Record<string, unknown>[] }).handoffs;
  expect(
    rows.flatMap((row) => Object.keys(row).filter((k) => k.startsWith("idempotency_"))),
  ).toEqual([]);
});

async function healthMode(d: AttributionDaemon): Promise<unknown> {
  const res = await d.fetch("/health");
  return ((await res.json()) as { features?: { start_idempotency?: unknown } }).features
    ?.start_idempotency;
}

test("rollback rehearsal: a restart with the flag off ignores stored keys, and on replays them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "start-idempotency-rollback-"));
  const store = { dbPath: join(dir, "db.sqlite"), uuid: randomUUID };
  try {
    const on = open("on", false, store);
    const first = await start(on);
    expect(first.status).toBe(200);
    on.stop();

    const off = open("off", false, store);
    expect(await healthMode(off)).toBe("off");
    const ignored = await start(off);
    expect(ignored.status).toBe(200);
    expect(ignored.body.idempotent).toBeUndefined();
    expect(ignored.body.handoff_id).not.toBe(first.body.handoff_id);
    expect(findStartKey(off.services.db, "chain_start", KEY)?.id).toBe(
      first.body.handoff_id as string,
    );
    off.stop();

    const again = open("on", false, store);
    expect(await healthMode(again)).toBe("on");
    const replay = await start(again);
    expect(replay.body).toEqual({ ...first.body, idempotent: true });
    expect(count(again, "SELECT COUNT(*) AS n FROM handoffs")).toBe(2);
  } finally {
    daemon?.stop();
    daemon = undefined;
    rmSync(dir, { recursive: true, force: true });
  }
});
