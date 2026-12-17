import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";

import { applySchema } from "@src/db/schema.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { recentCost } from "@src/readers/cost.js";
import {
  HANDOFF_TOKEN_USAGE_SQL,
  readHandoffTokenUsage,
} from "@src/readers/handoff-token-usage.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // A sibling test may have already loaded SQLite.
  }
}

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

function insertUsage(
  db: Database,
  eventId: string,
  payload: unknown,
  ts = "2026-10-06T14:00:00Z",
): void {
  db.prepare(
    `INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, event_type, lane, provider, model, payload_json)
     VALUES (?, ?, ?, 'agentchat', 'u', 'm', 'usage-update', 'cli-subscription', 'fixture', 'agentic', ?)`,
  ).run(eventId, ts, ts, typeof payload === "string" ? payload : JSON.stringify(payload));
}

// A three-call agentic loop: each ACP usage_update carries that call's own
// input and output counts, and `used` is the context occupancy snapshot.
function seedAgenticLoop(db: Database): void {
  insertUsage(db, "u0", {
    handoff_id: "h-loop",
    used: 600,
    tokens_input: 0,
    tokens_output: 0,
    tokens_cache_read: 4200,
  });
  insertUsage(db, "u1", {
    handoff_id: "h-loop",
    used: 1200,
    tokens_input: 1000,
    tokens_output: 200,
  });
  insertUsage(db, "u2", {
    handoff_id: "h-loop",
    used: 1700,
    tokens_input: 1400,
    tokens_output: 300,
  });
  insertUsage(db, "u3", {
    handoff_id: "h-loop",
    used: 2100,
    tokens_input: 1800,
    tokens_output: 50,
  });
  insertUsage(db, "other", { handoff_id: "h-other", used: 9, tokens_input: 9, tokens_output: 9 });
}

test("per-call input and output tokens are summed per handoff", () => {
  const db = freshDb();
  seedAgenticLoop(db);
  expect(readHandoffTokenUsage(db, "h-loop")).toEqual({
    rows: 4,
    tokens_input: 4200,
    tokens_output: 550,
    tokens_cache_read: 4200,
    tokens_cache_write: 0,
  });
  expect(readHandoffTokenUsage(db, "h-missing")).toEqual({
    rows: 0,
    tokens_input: 0,
    tokens_output: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
  });
});

test("malformed payloads do not abort the read", () => {
  const db = freshDb();
  seedAgenticLoop(db);
  insertUsage(db, "bad", "{");
  expect(readHandoffTokenUsage(db, "h-loop").tokens_input).toBe(4200);
});

test("the per-handoff read seeks the usage-update handoff index", () => {
  const detail = freshDb()
    .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${HANDOFF_TOKEN_USAGE_SQL}`)
    .all("h-loop")
    .map((row) => row.detail)
    .join(" ");
  expect(detail).toContain("t0_events_usage_update_handoff");
});

test("the cost rollup sums per-call input tokens instead of keeping the largest call", () => {
  const db = freshDb();
  seedAgenticLoop(db);
  const out = recentCost(
    db,
    { since: "2026-10-01T00:00:00Z" },
    () => new Date("2026-10-07T00:00:00Z"),
  );
  const row = out.by_provider_model.find((r) => r.provider === "fixture");
  // cache_read_pct = cache_read / (cache_read + input). Summed input is
  // 4200 + 9; keeping only the largest call (1800) would give 4200 / 6000.
  expect(row?.cache_read_pct).toBeCloseTo(4200 / (4200 + 4200 + 9), 10);
  // `used` is an occupancy snapshot and keeps MAX per handoff.
  expect(out.total_tokens_used).toBe(2100 + 9);
});
