import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { migrate } from "@src/db/migrations.js";
import { applySchema, SCHEMA_VERSION } from "@src/db/schema.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // already loaded by a sibling test file
  }
}

const ATTRIBUTION_COLUMNS = ["attribution_json", "attribution_run", "attribution_session"];
const ATTRIBUTION_INDEXES = [
  "handoffs_by_attr_session",
  "tasks_by_attr_session",
  "handoffs_by_attr_run",
  "tasks_by_attr_run",
];
const BUILD_SHA = "c".repeat(40);

function columnsOf(db: Database, table: string): string[] {
  return db
    .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
    .all(table)
    .map((row) => row.name);
}

function attributionColumnsOf(db: Database, table: string): string[] {
  return columnsOf(db, table)
    .filter((name) => name.startsWith("attribution_"))
    .sort();
}

function indexSql(db: Database, name: string): string | null {
  return (
    db
      .query<
        { sql: string | null },
        [string]
      >("SELECT sql FROM sqlite_master WHERE type='index' AND name=?")
      .get(name)?.sql ?? null
  );
}

function freshDb(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  return db;
}

test("fresh schema has the new columns and indexes", () => {
  const db = freshDb();
  applySchema(db, { embeddingDim: 384 });
  for (const table of ["handoffs", "tasks"]) {
    expect(attributionColumnsOf(db, table)).toEqual(ATTRIBUTION_COLUMNS);
  }
  expect(indexSql(db, "handoffs_by_attr_session")).toMatch(
    /ON handoffs\s*\(attribution_session, ts\)\s*WHERE attribution_session IS NOT NULL/,
  );
  expect(indexSql(db, "tasks_by_attr_session")).toMatch(
    /ON tasks\s*\(attribution_session, created_at\)\s*WHERE attribution_session IS NOT NULL/,
  );
  expect(indexSql(db, "handoffs_by_attr_run")).toMatch(
    /ON handoffs\s*\(attribution_run, ts\)\s*WHERE attribution_run IS NOT NULL/,
  );
  expect(indexSql(db, "tasks_by_attr_run")).toMatch(
    /ON tasks\s*\(attribution_run, created_at\)\s*WHERE attribution_run IS NOT NULL/,
  );
});

test("a run-only filter is served by the run index", () => {
  const db = freshDb();
  applySchema(db, { embeddingDim: 384 });
  const plan = (sql: string): string =>
    db
      .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`)
      .all("run_1")
      .map((row) => row.detail)
      .join("\n");
  expect(plan("SELECT conversation_id FROM handoffs WHERE attribution_run = ?")).toContain(
    "USING INDEX handoffs_by_attr_run",
  );
  expect(plan("SELECT id FROM tasks WHERE attribution_run = ?")).toContain(
    "USING INDEX tasks_by_attr_run",
  );
});

test("applying the schema twice is a no-op", () => {
  const db = freshDb();
  applySchema(db, { embeddingDim: 384 });
  const before = db
    .query<
      { name: string; sql: string | null },
      []
    >("SELECT name, sql FROM sqlite_master ORDER BY name")
    .all();
  applySchema(db, { embeddingDim: 384 });
  const after = db
    .query<
      { name: string; sql: string | null },
      []
    >("SELECT name, sql FROM sqlite_master ORDER BY name")
    .all();
  expect(after).toEqual(before);
  expect(columnsOf(db, "handoffs").filter((c) => c.startsWith("attribution_"))).toHaveLength(3);
});

test("a store created at the previous schema gains the columns through the gated migration", () => {
  const db = freshDb();
  migrate(db, { embeddingDim: 384 });
  for (const index of ATTRIBUTION_INDEXES) db.run(`DROP INDEX ${index}`);
  for (const table of ["handoffs", "tasks"]) {
    for (const column of ATTRIBUTION_COLUMNS) db.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  const previous = String(SCHEMA_VERSION - 1);
  db.run("UPDATE db_meta SET value=? WHERE key='schema_version'", [previous]);

  expect(() => {
    migrate(db, {
      embeddingDim: 384,
      migrationGate: { env: {}, resolveBuildCommit: () => BUILD_SHA },
    });
  }).toThrow(/PENUMBRA_ALLOW_MIGRATE/);
  expect(columnsOf(db, "handoffs")).not.toContain("attribution_json");

  migrate(db, {
    embeddingDim: 384,
    migrationGate: {
      env: { PENUMBRA_ALLOW_MIGRATE: BUILD_SHA },
      resolveBuildCommit: () => BUILD_SHA,
    },
  });
  for (const table of ["handoffs", "tasks"]) {
    expect(attributionColumnsOf(db, table)).toEqual(ATTRIBUTION_COLUMNS);
  }
  for (const index of ATTRIBUTION_INDEXES) expect(indexSql(db, index)).not.toBeNull();
  expect(
    db.query<{ value: string }, []>("SELECT value FROM db_meta WHERE key='schema_version'").get()
      ?.value,
  ).toBe(String(SCHEMA_VERSION));
});

test("existing rows keep a null attribution", () => {
  const db = freshDb();
  migrate(db, { embeddingDim: 384 });
  db.run(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, triggered_by_event_id)
     VALUES ('h1', '2026-12-01T00:00:00Z', 'c1', 'user', 'a', 'm', 'pending', 'e1')`,
  );
  expect(
    db
      .query<
        { attribution_json: string | null; attribution_session: string | null },
        []
      >("SELECT attribution_json, attribution_session FROM handoffs WHERE handoff_id='h1'")
      .get(),
  ).toEqual({ attribution_json: null, attribution_session: null });
});
