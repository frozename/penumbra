import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";

import { applySchema } from "@src/db/schema.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { OUTPUT_TOKENS_ROLLUP_SQL, recentCost } from "@src/readers/cost.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // A sibling test may have already loaded SQLite.
  }
}

const ROLLUP_INDEX = "t0_events_usage_cost_rollup";

// The five payload expressions as they appear in the covering index. SQLite
// only treats the index as covering when the query's expressions match these
// verbatim (parsed-expression equality), so every payload read stays guarded
// by json_valid — the index build must also survive malformed rows.
const HANDOFF_KEY_EXPR = `CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.handoff_id'), event_id) ELSE event_id END`;
const USED_EXPR = `CASE WHEN json_valid(payload_json) THEN CAST(json_extract(payload_json, '$.used') AS INTEGER) END`;
const INPUT_EXPR = `CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_input') AS INTEGER), tokens_in, 0) ELSE COALESCE(tokens_in, 0) END`;
const CACHE_READ_EXPR = `CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_cache_read') AS INTEGER), 0) ELSE 0 END`;
const CACHE_WRITE_EXPR = `CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_cache_write') AS INTEGER), 0) ELSE 0 END`;
const GUARDED_FRAGMENTS = [
  HANDOFF_KEY_EXPR,
  USED_EXPR,
  INPUT_EXPR,
  CACHE_READ_EXPR,
  CACHE_WRITE_EXPR,
];

// The aggregation text the shipped reader must prepare. The group key is
// wrapped in MAX() because SQLite does not treat a bare expression in an
// aggregate query's result list as index-covered; the key is constant within
// each group, so MAX(group_key) = group_key.
const COVERING_ROLLUP_SQL = `
    SELECT
      MAX(${HANDOFF_KEY_EXPR}) AS handoff_key,
      provider,
      model,
      MAX(cost_usd) AS handoff_cost_usd,
      MAX(CASE WHEN lane = 'cloud' THEN cost_usd END) AS handoff_cost_usd_billed,
      MAX(CASE WHEN lane = 'cli-subscription' THEN cost_usd END) AS handoff_cost_usd_synth,
      MAX(${USED_EXPR}) AS handoff_tokens,
      SUM(${INPUT_EXPR}) AS handoff_input_tokens,
      SUM(${CACHE_READ_EXPR}) AS handoff_tokens_cache_read,
      SUM(${CACHE_WRITE_EXPR}) AS handoff_tokens_cache_write
    FROM t0_events
    WHERE event_type = 'usage-update'
      AND ts >= ?
      AND (? IS NULL OR project_id = ?)
    GROUP BY
      ${HANDOFF_KEY_EXPR},
      provider,
      model
  `;

// Unguarded query text, frozen as the result-equivalence oracle. Token counts
// are per-call / per-window increments, so they are summed per handoff; `used`
// and cost keep MAX.
const ORACLE_SQL = `
    SELECT
      COALESCE(json_extract(payload_json, '$.handoff_id'), event_id) AS handoff_key,
      provider,
      model,
      MAX(cost_usd) AS handoff_cost_usd,
      MAX(CASE WHEN lane = 'cloud' THEN cost_usd END) AS handoff_cost_usd_billed,
      MAX(CASE WHEN lane = 'cli-subscription' THEN cost_usd END) AS handoff_cost_usd_synth,
      MAX(CAST(json_extract(payload_json, '$.used') AS INTEGER)) AS handoff_tokens,
      SUM(COALESCE(CAST(json_extract(payload_json, '$.tokens_input') AS INTEGER), tokens_in, 0)) AS handoff_input_tokens,
      SUM(COALESCE(CAST(json_extract(payload_json, '$.tokens_cache_read') AS INTEGER), 0)) AS handoff_tokens_cache_read,
      SUM(COALESCE(CAST(json_extract(payload_json, '$.tokens_cache_write') AS INTEGER), 0)) AS handoff_tokens_cache_write
    FROM t0_events
    WHERE event_type = 'usage-update'
      AND ts >= ?
      AND (? IS NULL OR project_id = ?)
    GROUP BY handoff_key, provider, model
  `;

const SINCE = "2026-10-01T00:00:00.000Z";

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

function planDetails(db: Database, sql: string, params: (string | number | null)[]): string[] {
  return db
    .query<{ detail: string }, (string | number | null)[]>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => row.detail);
}

interface RollupRow {
  handoff_key: string;
  provider: string | null;
  model: string | null;
  handoff_cost_usd: number | null;
  handoff_cost_usd_billed: number | null;
  handoff_cost_usd_synth: number | null;
  handoff_tokens: number | null;
  handoff_input_tokens: number | null;
  handoff_tokens_cache_read: number | null;
  handoff_tokens_cache_write: number | null;
}

function runRollup(
  db: Database,
  sql: string,
  since: string,
  projectId: string | null,
): RollupRow[] {
  const rows = db.prepare(sql).all(since, projectId, projectId) as RollupRow[];
  const key = (r: RollupRow): string => `${r.handoff_key}${r.provider ?? ""}${r.model ?? ""}`;
  return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function insertT0(
  db: Database,
  row: {
    event_id: string;
    ts: string;
    event_type?: string;
    lane?: string;
    provider?: string | null;
    model?: string | null;
    tokens_in?: number | null;
    tokens_out?: number | null;
    cost_usd?: number | null;
    project_id?: string | null;
    payload_json: string;
  },
): void {
  db.prepare(
    `INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, event_type, lane, provider, model, tokens_in, tokens_out, cost_usd, project_id, payload_json)
     VALUES (?, ?, ?, 'agentchat', 'u', 'm', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.event_id,
    row.ts,
    row.ts,
    row.event_type ?? "usage-update",
    row.lane ?? "cloud",
    row.provider ?? null,
    row.model ?? null,
    row.tokens_in ?? null,
    row.tokens_out ?? null,
    row.cost_usd ?? null,
    row.project_id ?? null,
    row.payload_json,
  );
}

function seedRollupMatrix(db: Database): void {
  insertT0(db, {
    event_id: "e1",
    ts: "2026-10-05T01:00:00Z",
    provider: "anthropic",
    model: "claude",
    tokens_in: 100,
    cost_usd: 0.5,
    project_id: "pa",
    payload_json: JSON.stringify({
      handoff_id: "h1",
      used: 100,
      tokens_input: 100,
      tokens_cache_read: 40,
      tokens_cache_write: 5,
    }),
  });
  insertT0(db, {
    event_id: "e2",
    ts: "2026-10-05T02:00:00Z",
    provider: "anthropic",
    model: "claude",
    tokens_in: 150,
    cost_usd: 0.7,
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h1", used: 150, tokens_cache_read: 80 }),
  });
  insertT0(db, {
    event_id: "e3",
    ts: "2026-10-05T03:00:00Z",
    lane: "cli-subscription",
    provider: "openai",
    model: "gpt",
    cost_usd: 0.3,
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h2", used: 50, tokens_input: 20 }),
  });
  // No handoff_id in payload -> falls back to event_id as the group key.
  insertT0(db, {
    event_id: "e4",
    ts: "2026-10-05T04:00:00Z",
    provider: "anthropic",
    model: "haiku",
    cost_usd: 0.1,
    project_id: "pb",
    payload_json: JSON.stringify({ used: 10 }),
  });
  // Same handoff as e1/e2 but provider/model NULL -> a distinct group.
  insertT0(db, {
    event_id: "e5",
    ts: "2026-10-05T05:00:00Z",
    cost_usd: null,
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h1", used: 5 }),
  });
  // Out of window.
  insertT0(db, {
    event_id: "e6",
    ts: "2025-01-01T00:00:00Z",
    provider: "anthropic",
    model: "claude",
    cost_usd: 9.9,
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h-old", used: 10 }),
  });
  // Not a usage-update event even though the payload carries handoff_id.
  insertT0(db, {
    event_id: "e7",
    ts: "2026-10-05T06:00:00Z",
    event_type: "request",
    provider: "anthropic",
    model: "claude",
    cost_usd: 9.9,
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h-no", used: 10 }),
  });
  // 'null' is valid JSON: json_extract yields NULL, so the group key falls back
  // to event_id exactly like a missing $.handoff_id.
  insertT0(db, {
    event_id: "e8",
    ts: "2026-10-05T07:00:00Z",
    provider: "anthropic",
    model: "claude",
    tokens_in: 7,
    cost_usd: 0.02,
    project_id: "pb",
    payload_json: "null",
  });
}

test("the cost rollup aggregation is fully covered by the rollup index", () => {
  const db = freshDb();
  for (const projectId of [null, "pa"]) {
    const details = planDetails(db, COVERING_ROLLUP_SQL, [SINCE, projectId, projectId]);
    expect(details).not.toContain("SCAN t0_events");
    expect(details.join(" ")).toContain(`USING COVERING INDEX ${ROLLUP_INDEX}`);
  }
});

test("the covering plan survives ANALYZE on a populated store", () => {
  const db = freshDb();
  seedRollupMatrix(db);
  const insert = db.prepare(
    `INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, event_type, lane, provider, model, payload_json)
     VALUES (?, ?, ?, 'agentchat', 'u', 'm', 'usage-update', 'cloud', 'anthropic', 'claude', ?)`,
  );
  for (let i = 0; i < 200; i++) {
    insert.run(
      `bulk-${String(i)}`,
      `2026-10-05T08:${String(i % 60).padStart(2, "0")}:00Z`,
      "2026-10-05T08:00:00Z",
      `{"handoff_id":"h-bulk-${String(i % 7)}","used":${String(i)}}`,
    );
  }
  db.run("ANALYZE");
  for (const projectId of [null, "pa"]) {
    const details = planDetails(db, COVERING_ROLLUP_SQL, [SINCE, projectId, projectId]);
    expect(details).not.toContain("SCAN t0_events");
    expect(details.join(" ")).toContain(`USING COVERING INDEX ${ROLLUP_INDEX}`);
  }
});

test("covering rollup results equal the pre-change oracle", () => {
  const db = freshDb();
  seedRollupMatrix(db);
  for (const projectId of [null, "pa", "pb", "absent"]) {
    const oracle = runRollup(db, ORACLE_SQL, SINCE, projectId);
    const rolled = runRollup(db, COVERING_ROLLUP_SQL, SINCE, projectId);
    expect(rolled, `projectId=${String(projectId)}`).toEqual(oracle);
  }
});

test("recentCost totals over the rollup path match hand-computed expectations", () => {
  const db = freshDb();
  seedRollupMatrix(db);
  const out = recentCost(db, { since: SINCE }, () => new Date("2026-10-05T12:00:00Z"));
  // Per-(handoff, provider) groups take MAX(cost), then sum: (h1,anthropic)
  // max(0.5,0.7)=0.7, (h2,openai)=0.3, (e4,anthropic)=0.1, (e8,anthropic)=0.02,
  // (h1,null-provider) has null cost.
  expect(out.total_cost_usd).toBeCloseTo(1.12, 10);
  expect(out.handoff_count).toBe(5);
  expect(out.total_tokens_used).toBe(150 + 50 + 10 + 5);
  expect(out.total_cost_usd_billed).toBeCloseTo(0.7 + 0.1 + 0.02, 10);
  expect(out.total_cost_usd_synth).toBeCloseTo(0.3, 10);
  // Token counts are summed per handoff: (h1, anthropic/claude) e1 100 + e2
  // tokens_in fallback 150; cache read 40 + 80.
  // e8 (tokens_in 7) is its own handoff under the same model.
  const claude = out.by_provider_model.find((r) => r.model === "claude");
  expect(claude?.tokens_cache_read).toBe(40 + 80);
  expect(claude?.cache_read_pct).toBeCloseTo(120 / (120 + 100 + 150 + 7), 10);
});

test("malformed payloads group under event_id instead of aborting the read", () => {
  const db = freshDb();
  seedRollupMatrix(db);
  insertT0(db, {
    event_id: "e-mal",
    ts: "2026-10-05T09:00:00Z",
    provider: "anthropic",
    model: "claude",
    tokens_in: 3,
    cost_usd: 0.01,
    project_id: "pb",
    payload_json: "{",
  });
  // The oracle text aborts outright on malformed JSON; the guarded rewrite
  // keeps the event visible under its event_id with null aggregates.
  expect(() => runRollup(db, ORACLE_SQL, SINCE, null)).toThrow();
  const rolled = runRollup(db, COVERING_ROLLUP_SQL, SINCE, null);
  const mal = rolled.find((row) => row.handoff_key === "e-mal");
  expect(mal?.handoff_cost_usd).toBe(0.01);
  expect(mal?.handoff_tokens).toBeNull();
  expect(mal?.handoff_input_tokens).toBe(3);
});

test("the index builds over malformed payloads on re-apply", () => {
  const db = freshDb();
  db.run(`DROP INDEX IF EXISTS ${ROLLUP_INDEX}`);
  insertT0(db, {
    event_id: "e-mal",
    ts: "2026-10-05T09:00:00Z",
    payload_json: "{",
  });
  applySchema(db, { embeddingDim: 384 });
  const name = db
    .query<
      { name: string },
      [string]
    >("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(ROLLUP_INDEX)?.name;
  expect(name).toBe(ROLLUP_INDEX);
});

test("every guarded expression in the shipped query appears verbatim in the index", async () => {
  const db = freshDb();
  const indexSql = db
    .query<
      { sql: string },
      [string]
    >("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(ROLLUP_INDEX)?.sql;
  expect(indexSql).toBeDefined();
  const normalizedIndex = indexSql!.replaceAll(/\s+/g, " ");
  for (const fragment of GUARDED_FRAGMENTS) {
    expect(normalizedIndex).toContain(fragment.replaceAll(/\s+/g, " "));
  }

  const costSource = await Bun.file(resolve(import.meta.dir, "../../src/readers/cost.ts")).text();
  for (const fragment of GUARDED_FRAGMENTS) {
    expect(costSource.replaceAll(/\s+/g, " ")).toContain(fragment.replaceAll(/\s+/g, " "));
  }
  expect(costSource).toMatch(/\.prepare\(\s*PER_HANDOFF_COST_ROLLUP_SQL/);

  const { PER_HANDOFF_COST_ROLLUP_SQL } = await import("@src/readers/cost.js");
  expect(PER_HANDOFF_COST_ROLLUP_SQL.replaceAll(/\s+/g, " ")).toBe(
    COVERING_ROLLUP_SQL.replaceAll(/\s+/g, " "),
  );
});

// tokens_output is not a column of the covering rollup index (adding one would
// rebuild the index over the whole table at boot). recentCost reads it with a
// second range search over the same window, grouped by the same key.
function seedOutputMatrix(db: Database): void {
  seedRollupMatrix(db);
  // h1 anthropic/claude: per-call output 30 + 70.
  insertT0(db, {
    event_id: "o1",
    ts: "2026-10-05T08:00:00Z",
    provider: "anthropic",
    model: "claude",
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h1", used: 120, tokens_output: 30 }),
  });
  insertT0(db, {
    event_id: "o2",
    ts: "2026-10-05T08:30:00Z",
    provider: "anthropic",
    model: "claude",
    project_id: "pa",
    // No payload tokens_output: falls back to the tokens_out column.
    tokens_out: 70,
    payload_json: JSON.stringify({ handoff_id: "h1", used: 130 }),
  });
  // h2 openai/gpt: 11 output tokens.
  insertT0(db, {
    event_id: "o3",
    ts: "2026-10-05T08:40:00Z",
    lane: "cli-subscription",
    provider: "openai",
    model: "gpt",
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h2", used: 40, tokens_output: 11 }),
  });
  // A poller-style row with no handoff_id: keyed by its event_id.
  insertT0(db, {
    event_id: "o4",
    ts: "2026-10-05T08:50:00Z",
    provider: "anthropic",
    model: "haiku",
    project_id: "pb",
    tokens_out: 5,
    payload_json: JSON.stringify({ used: 9, tokens_output: 5 }),
  });
  // Malformed payload: keyed by event_id, output from the tokens_out column.
  insertT0(db, {
    event_id: "o5",
    ts: "2026-10-05T08:55:00Z",
    provider: "anthropic",
    model: "haiku",
    project_id: "pb",
    tokens_out: 2,
    payload_json: "{",
  });
  // A row is counted under one key only. This row's event_id ("h2") is also a
  // handoff key and its handoff_id ("o4") is another row's event_id key; it
  // belongs to key "o4" (handoff_id wins), never also to key "h2".
  insertT0(db, {
    event_id: "h2",
    ts: "2026-10-05T09:00:00Z",
    lane: "cli-subscription",
    provider: "openai",
    model: "gpt",
    project_id: "pb",
    payload_json: JSON.stringify({ handoff_id: "o4", used: 1, tokens_output: 100 }),
  });
  // Out of window on an in-window handoff: excluded like the rollup excludes it.
  insertT0(db, {
    event_id: "o7",
    ts: "2025-01-01T00:00:00Z",
    provider: "anthropic",
    model: "claude",
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h1", used: 1, tokens_output: 1000 }),
  });
  // Another project on an in-window handoff: excluded by a project filter.
  insertT0(db, {
    event_id: "o8",
    ts: "2026-10-05T09:10:00Z",
    provider: "anthropic",
    model: "claude",
    project_id: "pb",
    payload_json: JSON.stringify({ handoff_id: "h1", used: 1, tokens_output: 4000 }),
  });
  // Not a usage-update: never counted.
  insertT0(db, {
    event_id: "o9",
    ts: "2026-10-05T09:20:00Z",
    event_type: "request",
    provider: "anthropic",
    model: "claude",
    project_id: "pa",
    payload_json: JSON.stringify({ handoff_id: "h1", tokens_output: 50000 }),
  });
}

test("recentCost reports tokens_output per provider, model and in total", () => {
  const db = freshDb();
  seedOutputMatrix(db);
  const now = (): Date => new Date("2026-10-06T00:00:00Z");

  const all = recentCost(db, { since: SINCE }, now);
  // claude: h1 30 + 70 + 4000 (o8, project pb, unfiltered); gpt: o3 11 +
  // the row keyed "o4" 100; haiku: o4 5 + o5 2.
  const byModel = new Map(all.by_provider_model.map((r) => [r.model, r.tokens_output]));
  expect(byModel.get("claude")).toBe(30 + 70 + 4000);
  expect(byModel.get("gpt")).toBe(11 + 100);
  expect(byModel.get("haiku")).toBe(5 + 2);
  expect(byModel.get(null)).toBe(0);
  const byProvider = new Map(all.by_provider.map((r) => [r.provider, r.tokens_output]));
  expect(byProvider.get("anthropic")).toBe(30 + 70 + 4000 + 5 + 2);
  expect(byProvider.get("openai")).toBe(11 + 100);
  expect(all.total_tokens_output).toBe(30 + 70 + 4000 + 11 + 5 + 2 + 100);

  const pa = recentCost(db, { since: SINCE, projectId: "pa" }, now);
  expect(pa.total_tokens_output).toBe(30 + 70 + 11);
  expect(pa.by_provider_model.find((r) => r.model === "claude")?.tokens_output).toBe(100);

  const pb = recentCost(db, { since: SINCE, projectId: "pb" }, now);
  expect(pb.total_tokens_output).toBe(4000 + 5 + 2 + 100);

  const late = recentCost(db, { since: "2026-10-05T08:45:00Z" }, now);
  // Only o4, o5, the row keyed "o4" and o8 remain in the window.
  expect(late.total_tokens_output).toBe(5 + 2 + 100 + 4000);
});

test("tokens_output equals the full-scan oracle", () => {
  const db = freshDb();
  seedOutputMatrix(db);
  const now = (): Date => new Date("2026-10-06T00:00:00Z");
  for (const projectId of [null, "pa", "pb", "absent"]) {
    const oracle = db
      .query<{ total: number | null }, [string, string | null, string | null]>(
        `SELECT SUM(CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_output') AS INTEGER), tokens_out, 0) ELSE COALESCE(tokens_out, 0) END) AS total
         FROM t0_events
         WHERE event_type = 'usage-update' AND ts >= ? AND (? IS NULL OR project_id = ?)`,
      )
      .get(SINCE, projectId, projectId)?.total;
    const out = recentCost(db, { since: SINCE, projectId }, now);
    expect(out.total_tokens_output, `projectId=${String(projectId)}`).toBe(oracle ?? 0);
  }
});

function expectNoT0Scan(details: string[]): void {
  for (const detail of details) {
    expect(detail.startsWith("SCAN"), detail).toBe(false);
  }
}

test("the tokens_output query range-searches the window and never scans t0_events", () => {
  for (const populated of [false, true]) {
    const db = freshDb();
    if (populated) {
      seedOutputMatrix(db);
      const insert = db.prepare(
        `INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, event_type, lane, provider, model, payload_json)
         VALUES (?, ?, ?, 'agentchat', 'u', 'm', ?, 'cloud', 'anthropic', 'claude', ?)`,
      );
      for (let i = 0; i < 200; i++) {
        insert.run(
          `bulk-${String(i)}`,
          `2026-10-05T10:${String(i % 60).padStart(2, "0")}:00Z`,
          "2026-10-05T10:00:00Z",
          // Other event types dominate a real store; the plan must still
          // range-search the usage-update rows of the window.
          i % 4 === 0 ? "usage-update" : "request",
          `{"handoff_id":"h-bulk-${String(i % 7)}","used":${String(i)},"tokens_output":1}`,
        );
      }
      db.run("ANALYZE");
    }
    for (const projectId of [null, "pa"]) {
      const details = planDetails(db, OUTPUT_TOKENS_ROLLUP_SQL, [SINCE, projectId, projectId]);
      expectNoT0Scan(details);
      const search = details.find((d) => d.startsWith("SEARCH t0_events"));
      expect(search, details.join(" | ")).toBeDefined();
      expect(search).toMatch(/\(event_type=\? AND ts>\?\)/);
    }
  }
});

test("the shipped reader prepares the planned tokens_output statement", async () => {
  const costSource = await Bun.file(resolve(import.meta.dir, "../../src/readers/cost.ts")).text();
  expect(costSource).toMatch(/\(\s*OUTPUT_TOKENS_ROLLUP_SQL,?\s*\)/);
  // The group key must be the rollup's handoff-key expression verbatim, so a
  // row's tokens_output lands in the same group as the rest of its usage.
  const normalized = OUTPUT_TOKENS_ROLLUP_SQL.replaceAll(/\s+/g, " ");
  expect(normalized).toContain(`GROUP BY ${HANDOFF_KEY_EXPR}, provider, model`);
  expect(normalized).toContain(`MAX(${HANDOFF_KEY_EXPR}) AS handoff_key`);
});

test("tokens_output sums across models of one provider within one handoff", () => {
  const db = freshDb();
  const rows: [string, string, number][] = [
    ["m1", "sonnet", 40],
    ["m2", "sonnet", 60],
    ["m3", "haiku", 7],
  ];
  for (const [id, model, out] of rows) {
    insertT0(db, {
      event_id: id,
      ts: "2026-10-05T08:00:00Z",
      provider: "anthropic",
      model,
      project_id: "pa",
      payload_json: JSON.stringify({ handoff_id: "hx", used: 10, tokens_output: out }),
    });
  }
  const out = recentCost(db, { since: SINCE }, () => new Date("2026-10-06T00:00:00Z"));
  expect(out.by_provider.find((r) => r.provider === "anthropic")?.tokens_output).toBe(107);
  expect(out.by_provider_model.find((r) => r.model === "sonnet")?.tokens_output).toBe(100);
  expect(out.by_provider_model.find((r) => r.model === "haiku")?.tokens_output).toBe(7);
  expect(out.total_tokens_output).toBe(107);
  expect(out.handoff_count).toBe(1);
});
