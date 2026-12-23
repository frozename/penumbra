import { loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createT0RetentionWorker } from "@src/workers/t0-retention.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // Optional Homebrew SQLite is unavailable on non-local runners.
}

const NOW = "2026-04-23T12:00:00.000Z";
const IMPORTED_INGEST = "2026-01-01T00:00:00.000Z";
const FLAG = "PENUMBRA_CONVERSATION_EVENTS";

const databases: Database[] = [];
let previousFlag: string | undefined;
let flagSaved = false;

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  if (flagSaved) {
    if (previousFlag === undefined) Reflect.deleteProperty(process.env, FLAG);
    else process.env[FLAG] = previousFlag;
    flagSaved = false;
  }
});

function setFlag(value: string | undefined): void {
  if (!flagSaved) {
    previousFlag = process.env[FLAG];
    flagSaved = true;
  }
  if (value === undefined) Reflect.deleteProperty(process.env, FLAG);
  else process.env[FLAG] = value;
}

function setupDb(): Database {
  const db = new Database(":memory:");
  databases.push(db);
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return db;
}

function makeServices(db: Database): Services {
  const noop = (): void => undefined;
  return {
    db,
    clock: (): Date => new Date(NOW),
    log: { info: noop, warn: noop, error: noop },
  } as unknown as Services;
}

function insert(db: Database, id: string, session: string, ingestTs: string): number {
  db.run(
    `INSERT INTO t0_events(event_id, ts, ingest_ts, source, user_id, machine_id, session_id,
       event_type, lane, payload_json)
     VALUES(?, ?, ?, 'agentchat', 'u', 'm', ?, 'agent-response', 'local', '{}')`,
    [id, ingestTs, ingestTs, session],
  );
  return db
    .query<{ r: number }, [string]>("SELECT rowid AS r FROM t0_events WHERE event_id = ?")
    .get(id)!.r;
}

/** Rows of an ended session carried over by `penumbra import`: old ingest_ts, newest rowids. */
function importEndedSession(db: Database, count: number): number[] {
  db.run(
    `INSERT INTO t1_rollups(rollup_id, project_id, user_id, session_id, started_at, ended_at,
       n_events, lane_breakdown_json, provider_breakdown_json)
     VALUES('r-imported', 'p', 'u', 'imported', ?, ?, ?, '{}', '{}')`,
    [IMPORTED_INGEST, IMPORTED_INGEST, count],
  );
  return Array.from({ length: count }, (_, i) =>
    insert(db, `imported-${String(i)}`, "imported", IMPORTED_INGEST),
  );
}

function eventIds(db: Database): string[] {
  return db
    .query<{ event_id: string }, []>("SELECT event_id FROM t0_events ORDER BY rowid")
    .all()
    .map((row) => row.event_id);
}

describe("t0 retention keeps the table's newest row for conversation event cursors", () => {
  test("a new row after pruning imported rows gets a rowid above every rowid handed out", async () => {
    const db = setupDb();
    insert(db, "live-1", "conv", NOW);
    const imported = importEndedSession(db, 5);
    const highest = Math.max(...imported);

    await createT0RetentionWorker({
      services: makeServices(db),
      retentionDays: 30,
      keepNewestRow: true,
    }).tick();

    expect(eventIds(db)).toEqual(["live-1", "imported-4"]);
    expect(insert(db, "live-2", "conv", NOW)).toBeGreaterThan(highest);
  });

  test("the held row is pruned once a newer row exists", async () => {
    const db = setupDb();
    importEndedSession(db, 2);
    const worker = createT0RetentionWorker({
      services: makeServices(db),
      retentionDays: 30,
      keepNewestRow: true,
    });

    await worker.tick();
    expect(eventIds(db)).toEqual(["imported-1"]);

    insert(db, "live-1", "conv", NOW);
    await worker.tick();
    expect(eventIds(db)).toEqual(["live-1"]);
  });

  test("without the guard the newest rows are pruned and their rowids are reused", async () => {
    const db = setupDb();
    insert(db, "live-1", "conv", NOW);
    const imported = importEndedSession(db, 5);

    await createT0RetentionWorker({
      services: makeServices(db),
      retentionDays: 30,
      keepNewestRow: false,
    }).tick();

    expect(eventIds(db)).toEqual(["live-1"]);
    expect(insert(db, "live-2", "conv", NOW)).toBeLessThanOrEqual(Math.max(...imported));
  });

  test("follows PENUMBRA_CONVERSATION_EVENTS when not set explicitly", async () => {
    const on = setupDb();
    importEndedSession(on, 3);
    setFlag("1");
    await createT0RetentionWorker({ services: makeServices(on), retentionDays: 30 }).tick();
    expect(eventIds(on)).toEqual(["imported-2"]);

    const off = setupDb();
    importEndedSession(off, 3);
    setFlag(undefined);
    await createT0RetentionWorker({ services: makeServices(off), retentionDays: 30 }).tick();
    expect(eventIds(off)).toEqual([]);
  });
});
