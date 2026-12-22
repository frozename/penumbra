import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { applySchema } from "@src/db/schema.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import {
  CONVERSATION_EVENTS_MAX_ROWID_SQL,
  CONVERSATION_EVENTS_OLDEST_SQL,
  ConversationEventFeed,
  conversationEventsPageSql,
  conversationEventsTailSql,
  decodeConversationEventCursor,
  encodeConversationEventCursor,
  getEventsAfter,
  isCursorBeforeRetention,
  readConversationEventsAfter,
  readConversationEventsTail,
  readMaxEventRowid,
  readOldestRetainedRowid,
} from "@src/readers/conversation-events.js";
import { T0Writer } from "@src/writers/t0.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // A sibling test may have already loaded SQLite.
  }
}

const CONV = "conv-a";
const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function freshDb(): Database {
  const db = new Database(":memory:");
  databases.push(db);
  loadSqliteVec(db);
  applySchema(db, { embeddingDim: 384 });
  return db;
}

interface Row {
  id: string;
  session?: string | null;
  type?: string;
  ts?: string;
  ingest?: string;
  payload?: unknown;
}

function insert(db: Database, row: Row): number {
  const ts = row.ts ?? "2026-12-01T00:00:00.000Z";
  db.prepare(
    `INSERT INTO t0_events (event_id, ts, ingest_ts, source, source_detail, user_id, machine_id,
       session_id, event_type, lane, payload_json)
     VALUES (?, ?, ?, 'agentchat', 'seat-a', 'u', 'm', ?, ?, 'local', ?)`,
  ).run(
    row.id,
    ts,
    row.ingest ?? ts,
    row.session === undefined ? CONV : row.session,
    row.type ?? "agent-response",
    typeof row.payload === "string" ? row.payload : JSON.stringify(row.payload ?? {}),
  );
  return db
    .query<{ r: number }, [string]>("SELECT rowid AS r FROM t0_events WHERE event_id = ?")
    .get(row.id)!.r;
}

function plan(db: Database, sql: string, params: (string | number)[]): string {
  return db
    .query<{ detail: string }, (string | number)[]>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => row.detail)
    .join(" | ");
}

describe("conversation event cursor", () => {
  test("encodes a rowid as 20 zero-padded digits and decodes it back", () => {
    expect(encodeConversationEventCursor(42)).toBe("00000000000000000042");
    expect(decodeConversationEventCursor("00000000000000000042")).toBe(42);
    expect(decodeConversationEventCursor("00000000000000000000")).toBe(0);
  });

  test.each(["42", "x0000000000000000042", "99999999999999999999"])(
    "rejects a malformed or unsafe cursor %s",
    (cursor) => {
      expect(decodeConversationEventCursor(cursor)).toBeNull();
    },
  );
});

describe("readConversationEventsAfter", () => {
  test("returns rows after the cursor in insertion order", () => {
    const db = freshDb();
    const a = insert(db, { id: "a" });
    const b = insert(db, { id: "b" });
    insert(db, { id: "other", session: "conv-b" });
    const c = insert(db, { id: "c" });

    const batch = readConversationEventsAfter(db, CONV, { after: a, limit: 10 });

    expect(batch.events.map((event) => event.event_id)).toEqual(["b", "c"]);
    expect(batch.events.map((event) => event.cursor)).toEqual([
      encodeConversationEventCursor(b),
      encodeConversationEventCursor(c),
    ]);
    expect(batch.lastRowid).toBe(c);
    expect(batch.hasMore).toBe(false);
  });

  test("a late row with an older ts is still returned after the cursor", () => {
    const db = freshDb();
    const first = insert(db, { id: "first", ts: "2026-12-01T10:00:00.000Z" });
    insert(db, { id: "late", ts: "2026-12-01T09:00:00.000Z" });

    const batch = readConversationEventsAfter(db, CONV, { after: first, limit: 10 });

    expect(batch.events.map((event) => event.event_id)).toEqual(["late"]);
  });

  test("applies the types filter before the limit and reports has_more", () => {
    const db = freshDb();
    insert(db, { id: "t1", type: "agent-thought" });
    insert(db, { id: "r1" });
    insert(db, { id: "t2", type: "agent-thought" });
    insert(db, { id: "r2" });
    insert(db, { id: "r3" });

    const first = readConversationEventsAfter(db, CONV, { limit: 2, types: ["agent-response"] });
    expect(first.events.map((event) => event.event_id)).toEqual(["r1", "r2"]);
    expect(first.hasMore).toBe(true);

    const second = readConversationEventsAfter(db, CONV, {
      after: first.lastRowid ?? 0,
      limit: 2,
      types: ["agent-response"],
    });
    expect(second.events.map((event) => event.event_id)).toEqual(["r3"]);
    expect(second.hasMore).toBe(false);
  });

  test("maps the row fields and takes handoff_id from the payload", () => {
    const db = freshDb();
    insert(db, {
      id: "with-handoff",
      ts: "2026-12-01T10:00:00.000Z",
      ingest: "2026-12-01T10:00:01.000Z",
      payload: { handoff_id: "h-1", text: "hi" },
    });
    insert(db, { id: "malformed", payload: "{not json" });

    const [withHandoff, malformed] = readConversationEventsAfter(db, CONV, { limit: 10 }).events;

    expect(withHandoff).toEqual({
      cursor: expect.stringMatching(/^\d{20}$/) as unknown as string,
      event_id: "with-handoff",
      event_type: "agent-response",
      ts: "2026-12-01T10:00:00.000Z",
      ingest_ts: "2026-12-01T10:00:01.000Z",
      handoff_id: "h-1",
      source: "agentchat",
      source_detail: "seat-a",
      payload: { handoff_id: "h-1", text: "hi" },
    });
    expect(malformed?.payload).toBeNull();
    expect(malformed?.handoff_id).toBeNull();
  });
});

describe("readConversationEventsTail", () => {
  test("scans forward from a rowid and keeps only the conversation's rows", () => {
    const db = freshDb();
    const a = insert(db, { id: "a" });
    insert(db, { id: "noise", session: "conv-b" });
    insert(db, { id: "b", type: "agent-thought" });
    insert(db, { id: "c" });

    expect(
      readConversationEventsTail(db, CONV, { after: a, limit: 10 }).events.map((e) => e.event_id),
    ).toEqual(["b", "c"]);
    expect(
      readConversationEventsTail(db, CONV, {
        after: a,
        limit: 10,
        types: ["agent-response"],
      }).events.map((e) => e.event_id),
    ).toEqual(["c"]);
    const limited = readConversationEventsTail(db, CONV, { after: a, limit: 1 });
    expect(limited.events.map((e) => e.event_id)).toEqual(["b"]);
    expect(limited.hasMore).toBe(true);
  });
});

describe("retention markers", () => {
  test("oldest retained rowid follows pruning and the max rowid covers every session", () => {
    const db = freshDb();
    expect(readOldestRetainedRowid(db, CONV)).toBeNull();
    expect(readMaxEventRowid(db)).toBe(0);
    const a = insert(db, { id: "a" });
    const b = insert(db, { id: "b" });
    const other = insert(db, { id: "other", session: "conv-b" });

    expect(readOldestRetainedRowid(db, CONV)).toBe(a);
    db.run("DELETE FROM t0_events WHERE event_id = 'a'");
    expect(readOldestRetainedRowid(db, CONV)).toBe(b);
    expect(readMaxEventRowid(db)).toBe(other);
  });

  test("a cursor is before retention only when it precedes the oldest retained row", () => {
    expect(isCursorBeforeRetention(undefined, 5)).toBe(false);
    expect(isCursorBeforeRetention(0, 5)).toBe(false);
    expect(isCursorBeforeRetention(4, 5)).toBe(true);
    expect(isCursorBeforeRetention(5, 5)).toBe(false);
    expect(isCursorBeforeRetention(9, 5)).toBe(false);
    expect(isCursorBeforeRetention(4, null)).toBe(true);
  });
});

describe("getEventsAfter", () => {
  test("composes the page with next_cursor, has_more and oldest_retained_cursor", () => {
    const db = freshDb();
    const a = insert(db, { id: "a" });
    const b = insert(db, { id: "b" });
    insert(db, { id: "c" });

    const page = getEventsAfter(db, CONV, { limit: 2 });

    expect(page.events.map((event) => event.event_id)).toEqual(["a", "b"]);
    expect(page.next_cursor).toBe(encodeConversationEventCursor(b));
    expect(page.has_more).toBe(true);
    expect(page.oldest_retained_cursor).toBe(encodeConversationEventCursor(a));
    expect(page.gap).toBeUndefined();
  });

  test("an empty page echoes after as next_cursor, or null without one", () => {
    const db = freshDb();
    const a = insert(db, { id: "a" });

    expect(getEventsAfter(db, CONV, { after: a, limit: 5 })).toEqual({
      events: [],
      next_cursor: encodeConversationEventCursor(a),
      has_more: false,
      oldest_retained_cursor: encodeConversationEventCursor(a),
    });
    expect(getEventsAfter(db, "unknown", { limit: 5 })).toEqual({
      events: [],
      next_cursor: null,
      has_more: false,
      oldest_retained_cursor: null,
    });
  });

  test("an after older than the oldest retained row sets gap and answers from that row", () => {
    const db = freshDb();
    const a = insert(db, { id: "a" });
    insert(db, { id: "b" });
    const c = insert(db, { id: "c" });
    db.run("DELETE FROM t0_events WHERE event_id IN ('a', 'b')");

    const page = getEventsAfter(db, CONV, { after: a, limit: 5 });

    expect(page.gap).toBe(true);
    expect(page.events.map((event) => event.event_id)).toEqual(["c"]);
    expect(page.oldest_retained_cursor).toBe(encodeConversationEventCursor(c));
  });
});

describe("rowid stability", () => {
  test("the rowid of a new row is greater than every delivered cursor after pruning", () => {
    const db = freshDb();
    for (let i = 0; i < 6; i += 1) {
      insert(db, {
        id: `old-${String(i)}`,
        ingest: `2026-10-0${String(i + 1)}T00:00:00.000Z`,
      });
    }
    const delivered = getEventsAfter(db, CONV, { limit: 100 }).events.map((event) =>
      Number(event.cursor),
    );
    // Retention deletes by ascending ingest_ts; prune the oldest rows.
    db.run("DELETE FROM t0_events WHERE ingest_ts < '2026-10-05T00:00:00.000Z'");

    new T0Writer(db).write({
      event_id: "new-row",
      ts: "2026-09-01T00:00:00.000Z",
      ingest_ts: "2026-12-01T00:00:00.000Z",
      source: "agentchat",
      source_detail: null,
      project_id: null,
      user_id: "u",
      machine_id: "m",
      session_id: CONV,
      event_type: "agent-response",
      lane: "local",
      provider: null,
      model: null,
      tokens_in: null,
      tokens_out: null,
      cost_usd: null,
      latency_ms: null,
      request_id: null,
      payload_json: {},
      payload_summary: null,
      origin: null,
    });
    const after = getEventsAfter(db, CONV, {
      after: Math.max(...delivered),
      limit: 100,
    }).events;

    expect(after.map((event) => event.event_id)).toEqual(["new-row"]);
    expect(Number(after[0]?.cursor)).toBeGreaterThan(Math.max(...delivered));
  });
});

describe("ConversationEventFeed", () => {
  test("catches up in batches, then tails new rows exactly once", () => {
    const db = freshDb();
    for (let i = 0; i < 5; i += 1) insert(db, { id: `backlog-${String(i)}` });
    const feed = new ConversationEventFeed(db, CONV, { batchSize: 2 });

    const caughtUp: string[] = [];
    for (let i = 0; i < 3; i += 1) caughtUp.push(...feed.next().events.map((e) => e.event_id));
    expect(caughtUp).toEqual(["backlog-0", "backlog-1", "backlog-2", "backlog-3", "backlog-4"]);
    expect(feed.next().events).toEqual([]);

    insert(db, { id: "live-0" });
    insert(db, { id: "noise", session: "conv-b" });
    insert(db, { id: "live-1", ts: "2026-01-01T00:00:00.000Z" });
    insert(db, { id: "live-2" });
    const live = [...feed.next().events, ...feed.next().events, ...feed.next().events];
    expect(live.map((e) => e.event_id)).toEqual(["live-0", "live-1", "live-2"]);
    expect(feed.next().events).toEqual([]);
  });

  test("after catch-up the tail starts at the table's newest row, not the conversation's", () => {
    const db = freshDb();
    insert(db, { id: "a" });
    for (let i = 0; i < 50; i += 1) insert(db, { id: `other-${String(i)}`, session: "conv-b" });
    const feed = new ConversationEventFeed(db, CONV, { batchSize: 10 });

    expect(feed.next().events.map((e) => e.event_id)).toEqual(["a"]);
    expect(feed.highWaterMark).toBe(readMaxEventRowid(db));

    const c = insert(db, { id: "c" });
    expect(feed.next().events.map((e) => e.event_id)).toEqual(["c"]);
    expect(feed.highWaterMark).toBe(c);
  });

  test("resumes after the cursor and reports a cursor older than retention", () => {
    const db = freshDb();
    const a = insert(db, { id: "a" });
    const b = insert(db, { id: "b" });
    insert(db, { id: "c" });

    expect(new ConversationEventFeed(db, CONV, { after: a, batchSize: 10 }).next()).toMatchObject({
      events: [{ event_id: "b" }, { event_id: "c" }],
    });

    db.run("DELETE FROM t0_events WHERE event_id IN ('a', 'b')");
    const step = new ConversationEventFeed(db, CONV, { after: b, batchSize: 10 }).next();
    expect(step.resync).toEqual({ oldest: readOldestRetainedRowid(db, CONV) });
    expect(step.events.map((e) => e.event_id)).toEqual(["c"]);
  });

  test("filters by type in both phases", () => {
    const db = freshDb();
    insert(db, { id: "t", type: "agent-thought" });
    insert(db, { id: "r" });
    const feed = new ConversationEventFeed(db, CONV, { batchSize: 10, types: ["agent-response"] });
    expect(feed.next().events.map((e) => e.event_id)).toEqual(["r"]);
    insert(db, { id: "t-live", type: "agent-thought" });
    insert(db, { id: "r-live" });
    expect(feed.next().events.map((e) => e.event_id)).toEqual(["r-live"]);
  });
});

describe("query plans", () => {
  test("the page read walks the conversation in the session index, then sorts by rowid", () => {
    const db = freshDb();
    for (const sql of [conversationEventsPageSql(false), conversationEventsPageSql(true)]) {
      const params = sql.includes("json_each") ? [CONV, 0, '["a"]', 5] : [CONV, 0, 5];
      const detail = plan(db, sql, params);
      expect(detail).toContain("COVERING INDEX t0_by_session_type_ts");
      expect(detail).not.toMatch(/SCAN t0_events\b/);
      // rowid is not a seekable column of this index: every entry of the
      // conversation is visited and sorted, so a page costs O(conversation).
      expect(detail).toContain("USE TEMP B-TREE FOR ORDER BY");
    }
  });

  test("the oldest-retained read seeks the session index", () => {
    const detail = plan(freshDb(), CONVERSATION_EVENTS_OLDEST_SQL, [CONV]);
    expect(detail).toContain("COVERING INDEX t0_by_session_type_ts (session_id=?)");
  });

  test("the live tail read and the max rowid read use the rowid b-tree", () => {
    const db = freshDb();
    for (const sql of [conversationEventsTailSql(false), conversationEventsTailSql(true)]) {
      const params = sql.includes("json_each") ? [0, CONV, '["a"]', 5] : [0, CONV, 5];
      expect(plan(db, sql, params)).toContain("USING INTEGER PRIMARY KEY (rowid>?)");
    }
    expect(plan(db, CONVERSATION_EVENTS_MAX_ROWID_SQL, [])).not.toMatch(/SCAN t0_events\b/);
  });
});
