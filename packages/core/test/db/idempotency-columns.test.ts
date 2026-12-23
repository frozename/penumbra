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

const HANDOFF_COLUMNS = [
  "idempotency_key",
  "idempotency_request_hash",
  "idempotency_response_json",
];
const TASK_COLUMNS = ["idempotency_key", "idempotency_request_hash"];
const INDEXES = ["handoffs_idempotency_key", "tasks_idempotency_key"];
const BUILD_SHA = "e".repeat(40);

function freshDb(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  return db;
}

function idempotencyColumnsOf(db: Database, table: string): string[] {
  return db
    .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
    .all(table)
    .map((row) => row.name)
    .filter((name) => name.startsWith("idempotency_"))
    .sort();
}

function indexInfo(db: Database, name: string): { sql: string | null; unique: number } | null {
  const sql = db
    .query<
      { sql: string | null },
      [string]
    >("SELECT sql FROM sqlite_master WHERE type='index' AND name=?")
    .get(name);
  if (sql === null) return null;
  const table = name.startsWith("handoffs") ? "handoffs" : "tasks";
  const list = db
    .query<{ name: string; unique: number }, [string]>(
      'SELECT name, "unique" FROM pragma_index_list(?)',
    )
    .all(table)
    .find((row) => row.name === name);
  return { sql: sql.sql, unique: list?.unique ?? 0 };
}

function insertHandoff(db: Database, id: string, key: string | null): void {
  db.run(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, triggered_by_event_id, idempotency_key)
     VALUES (?, '2026-12-01T00:00:00Z', ?, 'user', 'a', 'm', 'approved', ?, ?)`,
    [id, `c-${id}`, `e-${id}`, key],
  );
}

function insertTask(db: Database, id: string, key: string | null): void {
  db.run(
    `INSERT INTO tasks (id, created_at, updated_at, created_by_kind, created_by_id, kind, priority, prompt, eligibility, requires_review, status, idempotency_key)
     VALUES (?, 1, 1, 'human', 'op', 'work', 'normal', 'p', '{}', 0, 'open', ?)`,
    [id, key],
  );
}

test("fresh schema has the key columns and unique partial indexes", () => {
  const db = freshDb();
  applySchema(db, { embeddingDim: 384 });
  expect(idempotencyColumnsOf(db, "handoffs")).toEqual(HANDOFF_COLUMNS);
  expect(idempotencyColumnsOf(db, "tasks")).toEqual(TASK_COLUMNS);
  const handoffs = indexInfo(db, "handoffs_idempotency_key");
  expect(handoffs?.unique).toBe(1);
  expect(handoffs?.sql).toMatch(
    /ON handoffs\s*\(idempotency_key\)\s*WHERE idempotency_key IS NOT NULL/,
  );
  const tasks = indexInfo(db, "tasks_idempotency_key");
  expect(tasks?.unique).toBe(1);
  expect(tasks?.sql).toMatch(/ON tasks\s*\(idempotency_key\)\s*WHERE idempotency_key IS NOT NULL/);
});

test("a key is unique per table while unkeyed rows stay unconstrained", () => {
  const db = freshDb();
  applySchema(db, { embeddingDim: 384 });
  insertHandoff(db, "h1", "key-0123456789abcdef");
  insertHandoff(db, "h2", null);
  insertHandoff(db, "h3", null);
  expect(() => {
    insertHandoff(db, "h4", "key-0123456789abcdef");
  }).toThrow(/UNIQUE constraint failed: handoffs\.idempotency_key/);

  insertTask(db, "t1", "key-0123456789abcdef");
  insertTask(db, "t2", null);
  insertTask(db, "t3", null);
  expect(() => {
    insertTask(db, "t4", "key-0123456789abcdef");
  }).toThrow(/UNIQUE constraint failed: tasks\.idempotency_key/);
});

test("applying the schema twice is a no-op", () => {
  const db = freshDb();
  applySchema(db, { embeddingDim: 384 });
  const read = (): { name: string; sql: string | null }[] =>
    db
      .query<
        { name: string; sql: string | null },
        []
      >("SELECT name, sql FROM sqlite_master ORDER BY name")
      .all();
  const before = read();
  applySchema(db, { embeddingDim: 384 });
  expect(read()).toEqual(before);
  expect(idempotencyColumnsOf(db, "handoffs")).toEqual(HANDOFF_COLUMNS);
});

test("a store at the previous schema gains the columns through the gated migration", () => {
  const db = freshDb();
  migrate(db, { embeddingDim: 384 });
  for (const index of INDEXES) db.run(`DROP INDEX ${index}`);
  for (const column of HANDOFF_COLUMNS) db.run(`ALTER TABLE handoffs DROP COLUMN ${column}`);
  for (const column of TASK_COLUMNS) db.run(`ALTER TABLE tasks DROP COLUMN ${column}`);
  db.run("UPDATE db_meta SET value=? WHERE key='schema_version'", [String(SCHEMA_VERSION - 1)]);

  expect(() => {
    migrate(db, {
      embeddingDim: 384,
      migrationGate: { env: {}, resolveBuildCommit: () => BUILD_SHA },
    });
  }).toThrow(/PENUMBRA_ALLOW_MIGRATE/);
  expect(idempotencyColumnsOf(db, "handoffs")).toEqual([]);

  migrate(db, {
    embeddingDim: 384,
    migrationGate: {
      env: { PENUMBRA_ALLOW_MIGRATE: BUILD_SHA },
      resolveBuildCommit: () => BUILD_SHA,
    },
  });
  expect(idempotencyColumnsOf(db, "handoffs")).toEqual(HANDOFF_COLUMNS);
  expect(idempotencyColumnsOf(db, "tasks")).toEqual(TASK_COLUMNS);
  for (const index of INDEXES) expect(indexInfo(db, index)?.unique).toBe(1);
});

test("existing rows keep null keys", () => {
  const db = freshDb();
  migrate(db, { embeddingDim: 384 });
  db.run(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, triggered_by_event_id)
     VALUES ('h1', '2026-12-01T00:00:00Z', 'c1', 'user', 'a', 'm', 'pending', 'e1')`,
  );
  expect(
    db
      .query<
        Record<string, string | null>,
        []
      >("SELECT idempotency_key, idempotency_request_hash, idempotency_response_json FROM handoffs WHERE handoff_id='h1'")
      .get(),
  ).toEqual({
    idempotency_key: null,
    idempotency_request_hash: null,
    idempotency_response_json: null,
  });
});
