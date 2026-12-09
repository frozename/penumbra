import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";

import { migrate } from "@src/db/migrations.js";
import {
  readShadowPairs,
  writeShadowPair,
  type WriteShadowPairInput,
} from "@src/db/shadow-pairs.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // ignore: fall back to bundled SQLite if Homebrew lib is unavailable
  }
}

const PAIR_ID = "shadow-pair-00000000-0000-4000-8000-000000000001";

let db: Database;

function shadowPairsColumns(): string[] {
  return db
    .query(`PRAGMA table_info(shadow_pairs)`)
    .all()
    .map((row) => (row as { name: string }).name)
    .sort();
}

function baseInput(): WriteShadowPairInput {
  return {
    pairId: PAIR_ID,
    createdAt: "2026-09-14T00:00:00.000Z",
    tag: "penumbra:reconcile:h1:tests",
    repo: "penumbra",
    class: "test",
    testhost: {
      rc: 0,
      verdict: "pass",
      failureSet: [],
      resultCounts: { pass: 4, fail: 0 },
      durationMs: 1000,
      cacheHit: true,
    },
    cell: {
      rc: 1,
      verdict: "fail",
      failureSet: ["computes cell overhead"],
      resultCounts: { pass: 3, fail: 1 },
      durationMs: 1500,
      cacheHit: false,
    },
  };
}

function rawInsert(overrides: Record<string, string | number | null>): void {
  const row: Record<string, string | number | null> = {
    pair_id: "raw-shadow-pair",
    created_at: "2026-09-14T00:00:00.000Z",
    tag: "penumbra:reconcile:h1:tests",
    repo: "penumbra",
    class: "test",
    testhost_rc: 0,
    testhost_verdict: "pass",
    testhost_defer_reason: null,
    testhost_duration_ms: 100,
    testhost_cache_hit: 1,
    testhost_failure_set_json: "[]",
    testhost_result_counts_json: "{}",
    cell_rc: 0,
    cell_verdict: "pass",
    cell_defer_reason: null,
    cell_duration_ms: 120,
    cell_cache_hit: 0,
    cell_failure_set_json: "[]",
    cell_result_counts_json: "{}",
    overhead_ms: 20,
    ...overrides,
  };
  const keys = Object.keys(row);
  db.prepare(
    `INSERT INTO shadow_pairs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
  ).run(...Object.values(row));
}

beforeEach(() => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
});

test("migrated schema exposes the shadow_pairs columns and indexes", () => {
  expect(shadowPairsColumns()).toEqual([
    "cell_cache_hit",
    "cell_defer_reason",
    "cell_duration_ms",
    "cell_failure_set_json",
    "cell_rc",
    "cell_result_counts_json",
    "cell_verdict",
    "class",
    "created_at",
    "overhead_ms",
    "pair_id",
    "repo",
    "tag",
    "testhost_cache_hit",
    "testhost_defer_reason",
    "testhost_duration_ms",
    "testhost_failure_set_json",
    "testhost_rc",
    "testhost_result_counts_json",
    "testhost_verdict",
  ]);
  const indexes = db
    .query(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'shadow_pairs' AND name IN ('idx_shadow_pairs_created_at', 'idx_shadow_pairs_tag')`,
    )
    .all()
    .map((row) => (row as { name: string }).name)
    .sort();
  expect(indexes).toEqual(["idx_shadow_pairs_created_at", "idx_shadow_pairs_tag"]);
});

test("writes and reads a pair round-trip including overhead", () => {
  writeShadowPair(db, baseInput());
  const rows = readShadowPairs(db);
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) throw new Error("expected a shadow pair row");
  expect(row.pairId).toBe(PAIR_ID);
  expect(row.createdAt).toBe("2026-09-14T00:00:00.000Z");
  expect(row.tag).toBe("penumbra:reconcile:h1:tests");
  expect(row.repo).toBe("penumbra");
  expect(row.class).toBe("test");
  expect(row.testhost).toEqual({
    rc: 0,
    verdict: "pass",
    deferReason: null,
    durationMs: 1000,
    cacheHit: true,
    failureSet: [],
    resultCounts: { pass: 4, fail: 0 },
  });
  expect(row.cell).toEqual({
    rc: 1,
    verdict: "fail",
    deferReason: null,
    durationMs: 1500,
    cacheHit: false,
    failureSet: ["computes cell overhead"],
    resultCounts: { pass: 3, fail: 1 },
  });
  expect(row.overheadMs).toBe(500);
});

test("a deferred cell side round-trips with null rc and empty normalized outputs", () => {
  const input = baseInput();
  input.cell = {
    rc: null,
    verdict: "not_run",
    deferReason: "defer:tcc_denied",
    failureSet: [],
    resultCounts: {},
    durationMs: 250,
  };
  writeShadowPair(db, input);
  const row = readShadowPairs(db)[0];
  if (row === undefined) throw new Error("expected a shadow pair row");
  expect(row.cell.verdict).toBe("not_run");
  expect(row.cell.rc).toBeNull();
  expect(row.cell.deferReason).toBe("defer:tcc_denied");
  expect(row.cell.cacheHit).toBeNull();
  expect(row.cell.failureSet).toEqual([]);
  expect(row.cell.resultCounts).toEqual({});
  expect(row.overheadMs).toBe(250 - 1000);
});

test("overhead stays null when either side has no duration", () => {
  const input = baseInput();
  input.testhost.durationMs = null;
  writeShadowPair(db, input);
  expect(readShadowPairs(db)[0]?.overheadMs).toBeNull();
});

test("CHECK constraints reject invalid classes, verdicts, durations, cache hits and not-run rc", () => {
  const violations: Record<string, string | number | null>[] = [
    { class: "fmt" },
    { cell_verdict: "flaky" },
    { cell_duration_ms: -1 },
    { cell_cache_hit: 2 },
    { cell_verdict: "not_run", cell_rc: 1 },
  ];
  for (const [index, override] of violations.entries()) {
    expect(() => {
      rawInsert({ ...override, pair_id: `raw-${String(index)}` });
    }).toThrow(/CHECK constraint failed|constraint failed/i);
  }
});

test("the writer rejects malformed input before touching the table", () => {
  const cases: { input: WriteShadowPairInput; error: ErrorConstructor }[] = [
    { input: { ...baseInput(), pairId: " " }, error: TypeError },
    { input: { ...baseInput(), tag: "" }, error: TypeError },
    {
      input: { ...baseInput(), class: "fmt" } as unknown as WriteShadowPairInput,
      error: TypeError,
    },
    {
      input: {
        ...baseInput(),
        cell: { ...baseInput().cell, verdict: "flaky" },
      } as unknown as WriteShadowPairInput,
      error: TypeError,
    },
    { input: { ...baseInput(), cell: { ...baseInput().cell, rc: 1.5 } }, error: RangeError },
    {
      input: { ...baseInput(), cell: { ...baseInput().cell, verdict: "not_run" } },
      error: TypeError,
    },
    { input: { ...baseInput(), cell: { ...baseInput().cell, durationMs: -5 } }, error: RangeError },
    {
      input: {
        ...baseInput(),
        testhost: { ...baseInput().testhost, resultCounts: { pass: -1 } },
      },
      error: RangeError,
    },
  ];
  for (const testCase of cases) {
    expect(() => {
      writeShadowPair(db, testCase.input);
    }).toThrow(testCase.error);
  }
  expect(readShadowPairs(db)).toEqual([]);
});

test("duplicate pair ids are rejected", () => {
  writeShadowPair(db, baseInput());
  expect(() => {
    writeShadowPair(db, baseInput());
  }).toThrow(/UNIQUE|constraint/i);
  expect(readShadowPairs(db)).toHaveLength(1);
});

test("the reader filters by repo, tag, class and since and orders newest first", () => {
  const first = baseInput();
  const second = baseInput();
  second.pairId = "shadow-pair-00000000-0000-4000-8000-000000000002";
  second.repo = "other-repo";
  second.tag = "penumbra:reconcile:h2:tests";
  second.class = "lint";
  second.createdAt = "2026-09-14T01:00:00.000Z";
  const third = baseInput();
  third.pairId = "shadow-pair-00000000-0000-4000-8000-000000000003";
  third.class = "typecheck";
  third.createdAt = "2026-09-14T02:00:00.000Z";
  for (const input of [first, second, third]) {
    writeShadowPair(db, input);
  }

  expect(readShadowPairs(db).map((row) => row.pairId)).toEqual([
    "shadow-pair-00000000-0000-4000-8000-000000000003",
    "shadow-pair-00000000-0000-4000-8000-000000000002",
    PAIR_ID,
  ]);
  expect(readShadowPairs(db, { repo: "other-repo" }).map((row) => row.pairId)).toEqual([
    "shadow-pair-00000000-0000-4000-8000-000000000002",
  ]);
  expect(readShadowPairs(db, { tag: "penumbra:reconcile:h1:tests" })).toHaveLength(2);
  expect(readShadowPairs(db, { class: "typecheck" }).map((row) => row.pairId)).toEqual([
    "shadow-pair-00000000-0000-4000-8000-000000000003",
  ]);
  expect(
    readShadowPairs(db, { sinceIso: "2026-09-14T01:30:00.000Z" }).map((row) => row.pairId),
  ).toEqual(["shadow-pair-00000000-0000-4000-8000-000000000003"]);
  expect(readShadowPairs(db, { limit: 2 })).toHaveLength(2);
});

test("re-applying the schema rebuilds a dropped shadow_pairs table", () => {
  db.run("DROP TABLE shadow_pairs");
  db.run("UPDATE db_meta SET value = '49' WHERE key = 'schema_version'");
  expect(shadowPairsColumns()).toEqual([]);

  migrate(db, { embeddingDim: 384 });

  expect(shadowPairsColumns().length).toBe(20);
  expect(
    db.query<{ value: string }, []>("SELECT value FROM db_meta WHERE key = 'schema_version'").get(),
  ).toEqual({ value: "49" });
});
