import {
  type ConversationEventsResponse,
  ConversationEventsResponseSchema,
} from "@penumbra/api-contract";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createT0RetentionWorker } from "@src/workers/t0-retention.js";

import { makeTempDaemon, type TempDaemon } from "../helpers.js";

const FLAG = "PENUMBRA_CONVERSATION_EVENTS";
const CONV = "7f2d9c64-0000-4000-8000-00000000c0a1";
const DAY_MS = 24 * 60 * 60 * 1000;

let daemon: TempDaemon;
let previousFlag: string | undefined;

beforeEach(() => {
  previousFlag = process.env[FLAG];
  process.env[FLAG] = "1";
  daemon = makeTempDaemon({ routesOnly: true });
});

afterEach(() => {
  daemon.stop();
  if (previousFlag === undefined) Reflect.deleteProperty(process.env, FLAG);
  else process.env[FLAG] = previousFlag;
});

interface Row {
  id: string;
  session?: string;
  type?: string;
  ts?: string;
  ingest?: string;
}

function insert(row: Row): number {
  const ts = row.ts ?? "2026-04-23T11:00:00.000Z";
  daemon.services.db.run(
    `INSERT INTO t0_events (event_id, ts, ingest_ts, source, source_detail, user_id, machine_id,
       session_id, event_type, lane, payload_json)
     VALUES (?, ?, ?, 'agentchat', 'seat-a', 'u', 'm', ?, ?, 'local', ?)`,
    [
      row.id,
      ts,
      row.ingest ?? ts,
      row.session ?? CONV,
      row.type ?? "agent-response",
      JSON.stringify({ handoff_id: "h-1", text: row.id }),
    ],
  );
  return daemon.services.db
    .query<{ r: number }, [string]>("SELECT rowid AS r FROM t0_events WHERE event_id = ?")
    .get(row.id)!.r;
}

function cursorOf(rowid: number): string {
  return String(rowid).padStart(20, "0");
}

function get(path: string): Promise<Response> {
  return fetch(`${daemon.url}${path}`, { headers: { authorization: `Bearer ${daemon.token}` } });
}

async function page(
  query: Record<string, string> = {},
  conv = CONV,
): Promise<ConversationEventsResponse> {
  const qs = new URLSearchParams(query).toString();
  const res = await get(`/conversations/${encodeURIComponent(conv)}/events${qs ? `?${qs}` : ""}`);
  expect(res.status).toBe(200);
  return ConversationEventsResponseSchema.parse(await res.json());
}

function ids(body: ConversationEventsResponse): string[] {
  return body.events.map((event) => event.event_id);
}

describe("GET /conversations/:id/events", () => {
  test("returns rows after the cursor in insertion order", async () => {
    const a = insert({ id: "a", ts: "2026-04-23T11:00:03.000Z" });
    insert({ id: "b", ts: "2026-04-23T11:00:01.000Z" });
    insert({ id: "noise", session: "other-conversation" });
    const c = insert({ id: "c", ts: "2026-04-23T11:00:02.000Z" });

    const body = await page({ after: cursorOf(a) });

    expect(ids(body)).toEqual(["b", "c"]);
    expect(body.next_cursor).toBe(cursorOf(c));
    expect(body.has_more).toBe(false);
    expect(body.oldest_retained_cursor).toBe(cursorOf(a));
    expect(body.events[0]).toMatchObject({
      event_type: "agent-response",
      handoff_id: "h-1",
      source: "agentchat",
      source_detail: "seat-a",
      payload: { handoff_id: "h-1", text: "b" },
    });
  });

  test("a late row with an older ts is still returned after the cursor", async () => {
    insert({ id: "first", ts: "2026-04-23T11:00:10.000Z" });
    const first = await page();
    insert({ id: "late", ts: "2026-04-23T10:00:00.000Z" });

    const next = await page({ after: first.next_cursor ?? "" });

    expect(ids(next)).toEqual(["late"]);
  });

  test("types filter is applied before limit", async () => {
    for (let i = 0; i < 5; i += 1) insert({ id: `thought-${String(i)}`, type: "agent-thought" });
    insert({ id: "response-1" });
    insert({ id: "tool-1", type: "agent-tool-use" });
    insert({ id: "response-2" });

    const body = await page({ types: "agent-response, agent-tool-use", limit: "2" });

    expect(ids(body)).toEqual(["response-1", "tool-1"]);
    expect(body.has_more).toBe(true);
    expect(ids(await page({ types: "agent-response", after: body.next_cursor ?? "" }))).toEqual([
      "response-2",
    ]);
  });

  test("limit is capped at 1000", async () => {
    daemon.services.db.transaction(() => {
      for (let i = 0; i < 1001; i += 1) insert({ id: `row-${String(i).padStart(4, "0")}` });
    })();

    const capped = await page({ limit: "5000" });
    expect(capped.events).toHaveLength(1000);
    expect(capped.has_more).toBe(true);
    expect((await page()).events).toHaveLength(500);
  });

  test("next_cursor resumes without overlap or loss across 3 pages", async () => {
    for (let i = 0; i < 7; i += 1) insert({ id: `row-${String(i)}` });

    const first = await page({ limit: "3" });
    const second = await page({ limit: "3", after: first.next_cursor ?? "" });
    const third = await page({ limit: "3", after: second.next_cursor ?? "" });

    expect([...ids(first), ...ids(second), ...ids(third)]).toEqual(
      Array.from({ length: 7 }, (_, i) => `row-${String(i)}`),
    );
    expect([first.has_more, second.has_more, third.has_more]).toEqual([true, true, false]);
    expect((await page({ after: third.next_cursor ?? "" })).next_cursor).toBe(third.next_cursor);
  });

  test("paging a 2,500-row conversation with limit=500 returns each row exactly once", async () => {
    daemon.services.db.transaction(() => {
      for (let i = 0; i < 2500; i += 1) {
        insert({ id: `bulk-${String(i).padStart(4, "0")}` });
        if (i % 7 === 0) insert({ id: `noise-${String(i)}`, session: "other-conversation" });
      }
    })();

    const seen: string[] = [];
    let after: string | undefined;
    for (let pageNo = 0; pageNo < 10; pageNo += 1) {
      const body = await page({ limit: "500", ...(after ? { after } : {}) });
      seen.push(...ids(body));
      after = body.next_cursor ?? undefined;
      if (pageNo === 1) insert({ id: "inserted-between-pages", ts: "2026-04-01T00:00:00.000Z" });
      if (!body.has_more) break;
    }

    expect(seen).toHaveLength(2501);
    expect(new Set(seen).size).toBe(2501);
    expect(seen.at(-1)).toBe("inserted-between-pages");
  });

  test("oldest_retained_cursor reflects pruning", async () => {
    const now = daemon.services.clock().getTime();
    const old = new Date(now - 40 * DAY_MS).toISOString();
    const old1 = insert({ id: "old-1", ingest: old });
    insert({ id: "old-2", ingest: old });
    const fresh = insert({ id: "fresh", ingest: new Date(now - DAY_MS).toISOString() });
    daemon.services.db.run(
      `INSERT INTO t1_rollups (rollup_id, project_id, user_id, session_id, started_at, ended_at,
         n_events, lane_breakdown_json, provider_breakdown_json)
       VALUES ('r-conv', 'p', 'u', ?, ?, ?, 3, '{}', '{}')`,
      [CONV, old, old],
    );
    expect((await page()).oldest_retained_cursor).toBe(cursorOf(old1));

    await createT0RetentionWorker({ services: daemon.services, retentionDays: 30 }).tick();

    const body = await page();
    expect(body.oldest_retained_cursor).toBe(cursorOf(fresh));
    expect(ids(body)).toEqual(["fresh"]);
  });

  test("after older than retention sets gap true", async () => {
    const a = insert({ id: "a" });
    insert({ id: "b" });
    insert({ id: "c" });
    const first = await page({ limit: "1" });
    expect(first.gap).toBeUndefined();
    daemon.services.db.run("DELETE FROM t0_events WHERE event_id IN ('a', 'b')");

    const body = await page({ after: cursorOf(a) });

    expect(body.gap).toBe(true);
    expect(ids(body)).toEqual(["c"]);
    expect((await page({ after: body.next_cursor ?? "" })).gap).toBeUndefined();
  });

  test("unknown conversation returns an empty page, not 404", async () => {
    insert({ id: "elsewhere", session: "other-conversation" });

    expect(await page({}, "no-such-conversation")).toEqual({
      events: [],
      next_cursor: null,
      has_more: false,
      oldest_retained_cursor: null,
    });
  });

  test("rejects a malformed query with 400", async () => {
    for (const qs of ["after=12", "limit=0", "limit=abc", "offset=1"]) {
      const res = await get(`/conversations/${CONV}/events?${qs}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "validation_error",
      );
    }
  });

  test("flag off returns 404", async () => {
    insert({ id: "a" });
    Reflect.deleteProperty(process.env, FLAG);

    for (const path of [`/conversations/${CONV}/events`, `/conversations/${CONV}/events/stream`]) {
      const res = await get(path);
      expect(res.status).toBe(404);
      await res.body?.cancel();
    }
    process.env[FLAG] = "0";
    expect((await get(`/conversations/${CONV}/events`)).status).toBe(404);
  });

  test("a malformed flag value answers 404, not 500", async () => {
    insert({ id: "a" });
    process.env[FLAG] = "2";

    for (const path of [`/conversations/${CONV}/events`, `/conversations/${CONV}/events/stream`]) {
      const res = await get(path);
      expect(res.status).toBe(404);
      await res.body?.cancel();
    }
  });

  test("rollback: turning the flag off and on again leaves rows and cursors unchanged", async () => {
    insert({ id: "a" });
    insert({ id: "b" });
    const before = await page({ limit: "1" });

    process.env[FLAG] = "0";
    expect((await get(`/conversations/${CONV}/events?limit=1`)).status).toBe(404);
    insert({ id: "c" });
    process.env[FLAG] = "1";

    expect(await page({ limit: "1" })).toEqual(before);
    expect(ids(await page({ after: before.next_cursor ?? "" }))).toEqual(["b", "c"]);
  });

  test("the stream route is mounted when the flag is on", async () => {
    const controller = new AbortController();
    const res = await fetch(`${daemon.url}/conversations/${CONV}/events/stream`, {
      headers: { authorization: `Bearer ${daemon.token}` },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    controller.abort();
  });
});
