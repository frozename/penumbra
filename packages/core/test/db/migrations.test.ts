import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  assertSchemaNotNewer,
  migrate,
  migrateSchema49To50,
  MIGRATION_STEPS,
} from "@src/db/migrations.js";
import { SCHEMA_VERSION } from "@src/db/schema.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded in this process
}

test("migrate applies schema and records version on a fresh db", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const v = db
    .query<{ value: string }, [string]>("SELECT value FROM db_meta WHERE key=?")
    .get("schema_version");
  expect(v?.value).toBe(String(SCHEMA_VERSION));
});

test("migrate is idempotent", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  migrate(db, { embeddingDim: 384 });
  const tables = db
    .query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type=?")
    .all("table").length;
  expect(tables).toBeGreaterThan(5);
});

test("migrate rejects a mismatched embedding dim on a non-empty db", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  expect(() => {
    migrate(db, { embeddingDim: 1536 });
  }).toThrow(/embedding_dim/);
});

test("migrate backfills legacy t2_memory_verification_events columns and index", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  db.run(`
    CREATE TABLE db_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE t2_memories (
      memory_id TEXT PRIMARY KEY,
      project_id TEXT,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      source_session_ids TEXT NOT NULL DEFAULT '[]',
      window_start TEXT NOT NULL,
      window_end TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      compressed_from TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE t2_memory_verification_events (
      event_id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      verifier_actor TEXT NOT NULL,
      claimed_by TEXT,
      reason TEXT,
      session_id TEXT,
      verified_at TEXT NOT NULL
    );
  `);

  migrate(db, { embeddingDim: 384 });

  const cols = db
    .query<{ name: string }, []>(`PRAGMA table_info(t2_memory_verification_events)`)
    .all()
    .map((row) => row.name);
  expect(cols).toContain("basis");
  expect(cols).toContain("basis_type");
  expect(cols).toContain("basis_detail");

  const idx = db
    .query<{ name: string }, []>(
      `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='t2_memory_verification_events'`,
    )
    .all()
    .map((row) => row.name);
  expect(idx).toContain("t2_memory_verification_events_basis_type");
});

test("migrate creates long_lived_pending_actions.meta_json", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });

  const row = db
    .query<{ name: string; type: string; notnull: number }, []>(
      "PRAGMA table_info('long_lived_pending_actions')",
    )
    .all()
    .find((column) => column.name === "meta_json");
  expect(row).toBeDefined();
  expect(row?.name).toBe("meta_json");
  expect(row?.type).toBe("TEXT");
  expect(row?.notnull).toBe(0);
});

test("migrate refuses a db stamped with a newer schema_version", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const newer = SCHEMA_VERSION + 1;
  db.run("UPDATE db_meta SET value=? WHERE key='schema_version'", [String(newer)]);

  expect(() => {
    migrate(db, { embeddingDim: 384 });
  }).toThrow(`schema_version ${String(newer)} is newer than this build supports`);

  const stamped = db
    .query<{ value: string }, [string]>("SELECT value FROM db_meta WHERE key=?")
    .get("schema_version");
  expect(stamped?.value).toBe(String(newer));
});

test("assertSchemaNotNewer accepts a fresh db with no db_meta table", () => {
  const db = new Database(":memory:");
  expect(() => {
    assertSchemaNotNewer(db);
  }).not.toThrow();
});

const BUILD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const RUNBOOK = "docs/operations/schema-49-cutover.md";
const RUNBOOK_49_TO_50 = `${RUNBOOK}#schema-49-to-50-cutover`;
const window = (runbook: string, named: string): string =>
  ` Schema changes go through ${runbook}; set PENUMBRA_ALLOW_MIGRATE=${named} only inside that window.`;

function storeStampedAt(version: number): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.run("UPDATE db_meta SET value=? WHERE key='schema_version'", [String(version)]);
  return db;
}

function stampedVersion(db: Database): string | undefined {
  return db
    .query<{ value: string }, [string]>("SELECT value FROM db_meta WHERE key=?")
    .get("schema_version")?.value;
}

function messageOf(fn: () => void): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  return undefined;
}

test("the migration step table holds the single 49 to 50 step and its runbook anchor", () => {
  expect(
    MIGRATION_STEPS.map(({ from, to, runbookAnchor }) => ({ from, to, runbookAnchor })),
  ).toEqual([{ from: 49, to: 50, runbookAnchor: "schema-49-to-50-cutover" }]);
  expect(MIGRATION_STEPS.at(-1)?.to).toBe(SCHEMA_VERSION);
  const runbook = readFileSync(resolve(import.meta.dir, "../../../..", RUNBOOK), "utf8");
  expect(runbook.split("\n")).toContain("## Schema 49 to 50 cutover");
});

test("migrate without a gate refuses a schema-49 store with the 49 to 50 anchor, byte for byte", () => {
  const db = storeStampedAt(49);
  expect(
    messageOf(() => {
      migrate(db, { embeddingDim: 384 });
    }),
  ).toBe(
    `refusing schema_version 49 -> 50 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK_49_TO_50, "<this build's full commit>")}`,
  );
  expect(stampedVersion(db)).toBe("49");
});

test("migrate refuses a store with no step of its own with the bare runbook, byte for byte", () => {
  const db = storeStampedAt(48);
  expect(
    messageOf(() => {
      migrate(db, { embeddingDim: 384 });
    }),
  ).toBe(
    `refusing schema_version 48 -> 50 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK, "<this build's full commit>")}`,
  );
  expect(
    messageOf(() => {
      migrate(db, {
        embeddingDim: 384,
        migrationGate: { env: {}, resolveBuildCommit: () => BUILD_SHA },
      });
    }),
  ).toBe(
    `refusing schema_version 48 -> 50 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK, BUILD_SHA)}`,
  );
  expect(stampedVersion(db)).toBe("48");
});

test("the migrate commit gate keeps its exact refusal text for a schema-49 store", () => {
  const db = storeStampedAt(49);
  const run = (env: Record<string, string>, commit: string | null): string | undefined =>
    messageOf(() => {
      migrate(db, {
        embeddingDim: 384,
        migrationGate: { env, resolveBuildCommit: () => commit },
      });
    });
  const prefix = "refusing schema_version 49 -> 50 migration: ";
  expect(run({}, BUILD_SHA)).toBe(
    `${prefix}PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK_49_TO_50, BUILD_SHA)}`,
  );
  expect(run({ PENUMBRA_ALLOW_MIGRATE: BUILD_SHA }, null)).toBe(
    `${prefix}this build's commit could not be determined (no BUILD_COMMIT stamp and git rev-parse HEAD failed).${window(RUNBOOK_49_TO_50, "<this build's full commit>")}`,
  );
  expect(run({ PENUMBRA_ALLOW_MIGRATE: OTHER_SHA }, BUILD_SHA)).toBe(
    `${prefix}PENUMBRA_ALLOW_MIGRATE=${OTHER_SHA} does not match this build (${BUILD_SHA}).${window(RUNBOOK_49_TO_50, "<this build's full commit>")}`,
  );
  expect(stampedVersion(db)).toBe("49");
  migrate(db, {
    embeddingDim: 384,
    migrationGate: {
      env: { PENUMBRA_ALLOW_MIGRATE: BUILD_SHA },
      resolveBuildCommit: () => BUILD_SHA,
    },
  });
  expect(stampedVersion(db)).toBe("50");
});

test("migrateSchema49To50 keeps its exact refusal text", () => {
  const gate = { env: {}, resolveBuildCommit: (): string => BUILD_SHA };
  const current = storeStampedAt(50);
  expect(
    messageOf(() => {
      migrateSchema49To50(current, gate);
    }),
  ).toBe("refusing schema_version 50 -> 50 migration: expected schema 49");
  expect(
    messageOf(() => {
      migrateSchema49To50(new Database(":memory:"), gate);
    }),
  ).toBe("refusing schema_version undefined -> 50 migration: expected schema 49");
  const old = storeStampedAt(49);
  expect(
    messageOf(() => {
      migrateSchema49To50(old, gate);
    }),
  ).toBe(
    `refusing schema_version 49 -> 50 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK_49_TO_50, BUILD_SHA)}`,
  );
  expect(stampedVersion(old)).toBe("49");
});

test("migrate applies every step on fresh and current stores without consulting the gate", () => {
  const hasShadowPairs = (db: Database): boolean =>
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'").get() !==
    null;
  const gate = {
    env: {},
    resolveBuildCommit: (): string | null => {
      throw new Error("the gate must not be consulted");
    },
  };
  const fresh = new Database(":memory:");
  loadSqliteVec(fresh);
  migrate(fresh, { embeddingDim: 384, migrationGate: gate });
  expect(hasShadowPairs(fresh)).toBe(true);
  expect(stampedVersion(fresh)).toBe(String(SCHEMA_VERSION));

  const current = storeStampedAt(50);
  current.run("DROP TABLE shadow_pairs");
  migrate(current, { embeddingDim: 384, migrationGate: gate });
  expect(hasShadowPairs(current)).toBe(true);
  expect(stampedVersion(current)).toBe("50");
});
