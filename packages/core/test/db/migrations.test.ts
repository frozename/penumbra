import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  assertSchemaNotNewer,
  migrate,
  migrateSchema49To50,
  migrateSchema50To51,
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
const RUNBOOK_50_TO_51 = `${RUNBOOK}#schema-50-to-51-cutover`;
const window = (runbook: string, named: string): string =>
  ` Schema changes go through ${runbook}; set PENUMBRA_ALLOW_MIGRATE=${named} only inside that window.`;

function storeStampedAt(version: number): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.run("UPDATE db_meta SET value=? WHERE key='schema_version'", [String(version)]);
  return db;
}

function hasTable(db: Database, name: string): boolean {
  return (
    db
      .query<
        { name: string },
        [string]
      >("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(name) !== null
  );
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

test("the migration step table holds the 49 to 50 and 50 to 51 steps and their runbook anchors", () => {
  expect(
    MIGRATION_STEPS.map(({ from, to, runbookAnchor }) => ({ from, to, runbookAnchor })),
  ).toEqual([
    { from: 49, to: 50, runbookAnchor: "schema-49-to-50-cutover" },
    { from: 50, to: 51, runbookAnchor: "schema-50-to-51-cutover" },
  ]);
  expect(MIGRATION_STEPS.at(-1)?.to).toBe(SCHEMA_VERSION);
  const runbook = readFileSync(resolve(import.meta.dir, "../../../..", RUNBOOK), "utf8");
  expect(runbook.split("\n")).toContain("## Schema 49 to 50 cutover");
  expect(runbook.split("\n")).toContain("## Schema 50 to 51 cutover");
});

test("migrate without a gate refuses a schema-49 store with the 49 to 50 anchor, byte for byte", () => {
  const db = storeStampedAt(49);
  expect(
    messageOf(() => {
      migrate(db, { embeddingDim: 384 });
    }),
  ).toBe(
    `refusing schema_version 49 -> 51 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK_49_TO_50, "<this build's full commit>")}`,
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
    `refusing schema_version 48 -> 51 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK, "<this build's full commit>")}`,
  );
  expect(
    messageOf(() => {
      migrate(db, {
        embeddingDim: 384,
        migrationGate: { env: {}, resolveBuildCommit: () => BUILD_SHA },
      });
    }),
  ).toBe(
    `refusing schema_version 48 -> 51 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK, BUILD_SHA)}`,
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
  const prefix = "refusing schema_version 49 -> 51 migration: ";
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
  expect(stampedVersion(db)).toBe("51");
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

  const current = storeStampedAt(51);
  current.run("DROP TABLE shadow_pairs");
  current.run("DROP TABLE registered_projects");
  migrate(current, { embeddingDim: 384, migrationGate: gate });
  expect(hasShadowPairs(current)).toBe(true);
  expect(hasTable(current, "registered_projects")).toBe(true);
  expect(stampedVersion(current)).toBe("51");
});

const matchingGate = {
  env: { PENUMBRA_ALLOW_MIGRATE: BUILD_SHA },
  resolveBuildCommit: (): string => BUILD_SHA,
};

function handoffColumns(db: Database): string[] {
  return db
    .query<{ name: string }, []>("SELECT name FROM pragma_table_info('handoffs')")
    .all()
    .map((row) => row.name);
}

// A real schema-50 store: stamped 50, without the 51 table and column.
function schema50Store(): Database {
  const db = storeStampedAt(50);
  db.run("DROP TABLE registered_projects");
  db.run("ALTER TABLE handoffs DROP COLUMN workspace_context_json");
  return db;
}

test("schema 51 is current", () => {
  expect(SCHEMA_VERSION).toBe(51);
});

test("migrate refuses a schema-50 store without the gate and names the 50 to 51 anchor", () => {
  const db = schema50Store();
  expect(
    messageOf(() => {
      migrate(db, { embeddingDim: 384 });
    }),
  ).toBe(
    `refusing schema_version 50 -> 51 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK_50_TO_51, "<this build's full commit>")}`,
  );
  expect(
    messageOf(() => {
      migrate(db, {
        embeddingDim: 384,
        migrationGate: {
          env: { PENUMBRA_ALLOW_MIGRATE: OTHER_SHA },
          resolveBuildCommit: () => BUILD_SHA,
        },
      });
    }),
  ).toBe(
    `refusing schema_version 50 -> 51 migration: PENUMBRA_ALLOW_MIGRATE=${OTHER_SHA} does not match this build (${BUILD_SHA}).${window(RUNBOOK_50_TO_51, "<this build's full commit>")}`,
  );
  expect(stampedVersion(db)).toBe("50");
  expect(hasTable(db, "registered_projects")).toBe(false);
  expect(handoffColumns(db)).not.toContain("workspace_context_json");
});

test("migrate applies 50 to 51 with a matching commit and existing rows read NULL", () => {
  const db = schema50Store();
  db.run(
    `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status)
     VALUES ('h-old', '2026-12-31T00:00:00Z', 'c1', 'a', 'b', 'm', 'pending')`,
  );
  migrate(db, { embeddingDim: 384, migrationGate: matchingGate });
  expect(stampedVersion(db)).toBe("51");
  expect(hasTable(db, "registered_projects")).toBe(true);
  const row = db
    .query<
      { workspace_context_json: string | null },
      []
    >("SELECT workspace_context_json FROM handoffs WHERE handoff_id='h-old'")
    .get();
  expect(row).toEqual({ workspace_context_json: null });
});

test("migrateSchema50To51 refuses without the gate, then applies with a matching commit", () => {
  const db = schema50Store();
  expect(
    messageOf(() => {
      migrateSchema50To51(db, { env: {}, resolveBuildCommit: () => BUILD_SHA });
    }),
  ).toBe(
    `refusing schema_version 50 -> 51 migration: PENUMBRA_ALLOW_MIGRATE is not set.${window(RUNBOOK_50_TO_51, BUILD_SHA)}`,
  );
  expect(stampedVersion(db)).toBe("50");
  migrateSchema50To51(db, matchingGate);
  expect(stampedVersion(db)).toBe("51");
  expect(hasTable(db, "registered_projects")).toBe(true);
  expect(handoffColumns(db)).toContain("workspace_context_json");
  expect(
    messageOf(() => {
      migrateSchema50To51(db, matchingGate);
    }),
  ).toBe("refusing schema_version 51 -> 51 migration: expected schema 50");
});

test("migrate chains 49 to 51 under one gate", () => {
  const db = schema50Store();
  db.run("DROP TABLE shadow_pairs");
  db.run("UPDATE db_meta SET value='49' WHERE key='schema_version'");
  migrate(db, { embeddingDim: 384, migrationGate: matchingGate });
  expect(stampedVersion(db)).toBe("51");
  expect(hasTable(db, "shadow_pairs")).toBe(true);
  expect(hasTable(db, "registered_projects")).toBe(true);
  expect(handoffColumns(db)).toContain("workspace_context_json");
});

test("a fresh store stamps 51", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  expect(stampedVersion(db)).toBe("51");
  expect(hasTable(db, "registered_projects")).toBe(true);
  expect(handoffColumns(db)).toContain("workspace_context_json");
});

test("a schema-51 store is refused by a build that only knows schema 50", () => {
  // assertSchemaNotNewer reads this build's SCHEMA_VERSION; a schema-52 stamp
  // stands in for the schema-51 store a schema-50 build would see.
  const db = storeStampedAt(SCHEMA_VERSION + 1);
  expect(() => {
    assertSchemaNotNewer(db);
  }).toThrow(
    `schema_version ${String(SCHEMA_VERSION + 1)} is newer than this build supports (${String(SCHEMA_VERSION)})`,
  );
  expect(
    messageOf(() => {
      migrate(db, { embeddingDim: 384, migrationGate: matchingGate });
    }),
  ).toMatch(/refusing to migrate/);
});

test("each step re-applied to a store already past it is a no-op", () => {
  const db = storeStampedAt(51);
  for (const step of MIGRATION_STEPS) {
    step.apply(db);
    step.apply(db);
  }
  expect(stampedVersion(db)).toBe("51");
  expect(hasTable(db, "shadow_pairs")).toBe(true);
  expect(hasTable(db, "registered_projects")).toBe(true);
});

test("the 49 to 50 step succeeds on a schema-49-stamped store that already has the 50 objects", () => {
  const db = storeStampedAt(49);
  migrateSchema49To50(db, matchingGate);
  expect(stampedVersion(db)).toBe("50");
  // A re-run after a partial cutover: the stamp went back to 49, the objects stayed.
  db.run("UPDATE db_meta SET value='49' WHERE key='schema_version'");
  migrateSchema49To50(db, matchingGate);
  expect(stampedVersion(db)).toBe("50");
});

test("the 49 to 50 step adds the schema-50 columns and indexes a schema-49 store lacks", () => {
  const db = storeStampedAt(49);
  db.run("DROP INDEX handoffs_by_attr_session");
  db.run("DROP INDEX handoffs_by_attr_run");
  db.run("ALTER TABLE handoffs DROP COLUMN attribution_session");
  db.run("DROP INDEX handoffs_idempotency_key");
  db.run("ALTER TABLE handoffs DROP COLUMN idempotency_key");
  db.run("DROP TABLE shadow_pairs");
  migrateSchema49To50(db, matchingGate);
  expect(stampedVersion(db)).toBe("50");
  expect(handoffColumns(db)).toContain("attribution_session");
  expect(handoffColumns(db)).toContain("idempotency_key");
  const indexes = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='index'")
    .all()
    .map((row) => row.name);
  for (const name of [
    "handoffs_by_attr_session",
    "handoffs_by_attr_run",
    "handoffs_idempotency_key",
  ]) {
    expect(indexes).toContain(name);
  }
  expect(hasTable(db, "shadow_pairs")).toBe(true);
});

test("the 50 to 51 step succeeds on a schema-50-stamped store that already has the 51 objects", () => {
  const db = storeStampedAt(50);
  migrateSchema50To51(db, matchingGate);
  expect(stampedVersion(db)).toBe("51");
  db.run("UPDATE db_meta SET value='50' WHERE key='schema_version'");
  migrateSchema50To51(db, matchingGate);
  expect(stampedVersion(db)).toBe("51");
});

test("the 49 to 50 step re-applied alone to a schema-51 store leaves the stamp at 51", () => {
  const db = storeStampedAt(51);
  const step = MIGRATION_STEPS.find((s) => s.from === 49 && s.to === 50);
  expect(step).toBeDefined();
  step?.apply(db);
  expect(stampedVersion(db)).toBe("51");
});

test("a step that fails part way rolls back its objects and its stamp and leaves no open transaction", () => {
  const db = schema50Store();
  // The step's DDL runs first; the stamp write is its last statement, so this
  // aborts the step after the 51 table and column were already created.
  db.run(
    `CREATE TRIGGER refuse_stamp_update BEFORE UPDATE ON db_meta
     WHEN NEW.key = 'schema_version'
     BEGIN SELECT RAISE(ABORT, 'stamp refused'); END`,
  );
  expect(
    messageOf(() => {
      migrateSchema50To51(db, matchingGate);
    }),
  ).toMatch(/stamp refused/);
  expect(db.inTransaction).toBe(false);
  expect(stampedVersion(db)).toBe("50");
  expect(hasTable(db, "registered_projects")).toBe(false);
  expect(handoffColumns(db)).not.toContain("workspace_context_json");
  // Recoverable as designed: once the cause is gone, the same step applies cleanly.
  db.run("DROP TRIGGER refuse_stamp_update");
  migrateSchema50To51(db, matchingGate);
  expect(stampedVersion(db)).toBe("51");
  expect(hasTable(db, "registered_projects")).toBe(true);
  expect(handoffColumns(db)).toContain("workspace_context_json");
});
