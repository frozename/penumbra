import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";

import { migrate, migrateSchema49To50 } from "@src/db/migrations.js";
import { SCHEMA_VERSION } from "@src/db/schema.js";
import {
  isReconcilerShardPilotTag,
  readShadowPairs,
  readShadowPairsInWindow,
  RECONCILER_SHARD_PILOT_TAG,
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
const BUILD_SHA = "a".repeat(40);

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
      outcome: "pass",
      failureSet: [],
      resultCounts: { pass: 4, fail: 0 },
      durationMs: 1000,
      cacheHit: true,
    },
    sandbox: {
      rc: 1,
      outcome: "fail",
      failureSet: ["computes sandbox overhead"],
      resultCounts: { pass: 3, fail: 1 },
      durationMs: 1500,
      cacheHit: false,
    },
  };
}

function rawInsert(overrides: Record<string, string | number | null>): void {
  const row: Record<string, string | number | null> = {
    pair_id: "raw-shadow-pair",
    normalization_version: 1,
    created_at: "2026-09-14T00:00:00.000Z",
    tag: "penumbra:reconcile:h1:tests",
    repo: "penumbra",
    class: "test",
    testhost_rc: 0,
    testhost_outcome: "pass",
    testhost_defer_reason: null,
    testhost_duration_ms: 100,
    testhost_cache_hit: 1,
    testhost_failure_set_json: "[]",
    testhost_result_counts_json: "{}",
    sandbox_rc: 0,
    sandbox_outcome: "pass",
    sandbox_defer_reason: null,
    sandbox_duration_ms: 120,
    sandbox_cache_hit: 0,
    sandbox_failure_set_json: "[]",
    sandbox_result_counts_json: "{}",
    ...overrides,
  };
  const keys = Object.keys(row);
  db.prepare(
    `INSERT INTO shadow_pairs (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
  ).run(...Object.values(row));
}

function schema49Store(): Database {
  const old = new Database(":memory:");
  loadSqliteVec(old);
  migrate(old, { embeddingDim: 384 });
  old.run("DROP TABLE shadow_pairs");
  old.run("UPDATE db_meta SET value='49' WHERE key='schema_version'");
  return old;
}

beforeEach(() => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
});

test("migrated schema exposes the shadow_pairs columns and indexes", () => {
  expect(shadowPairsColumns()).toEqual([
    "class",
    "created_at",
    "normalization_version",
    "pair_id",
    "repo",
    "sandbox_cache_hit",
    "sandbox_defer_reason",
    "sandbox_duration_ms",
    "sandbox_failure_set_json",
    "sandbox_outcome",
    "sandbox_output_truncated",
    "sandbox_rc",
    "sandbox_result_counts_json",
    "sandbox_skip_reason",
    "tag",
    "testhost_cache_hit",
    "testhost_defer_reason",
    "testhost_duration_ms",
    "testhost_failure_set_json",
    "testhost_outcome",
    "testhost_output_truncated",
    "testhost_rc",
    "testhost_result_counts_json",
    "testhost_skip_reason",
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
    outcome: "pass",
    deferReason: null,
    skipReason: null,
    outputTruncated: false,
    durationMs: 1000,
    cacheHit: true,
    failureSet: [],
    resultCounts: { pass: 4, fail: 0 },
  });
  expect(row.sandbox).toEqual({
    rc: 1,
    outcome: "fail",
    deferReason: null,
    skipReason: null,
    outputTruncated: false,
    durationMs: 1500,
    cacheHit: false,
    failureSet: ["computes sandbox overhead"],
    resultCounts: { pass: 3, fail: 1 },
  });
  expect(row.overhead_ms).toBe(500);
  expect(
    db.query("SELECT normalization_version FROM shadow_pairs WHERE pair_id=?").get(PAIR_ID),
  ).toEqual({ normalization_version: 1 });
});

test("a deferred sandbox side round-trips with null rc and empty normalized outputs", () => {
  const input = baseInput();
  input.sandbox = {
    rc: null,
    outcome: "not_run",
    deferReason: "defer:tcc_denied",
    failureSet: [],
    resultCounts: {},
    durationMs: 250,
  };
  writeShadowPair(db, input);
  const row = readShadowPairs(db)[0];
  if (row === undefined) throw new Error("expected a shadow pair row");
  expect(row.sandbox.outcome).toBe("not_run");
  expect(row.sandbox.rc).toBeNull();
  expect(row.sandbox.deferReason).toBe("defer:tcc_denied");
  expect(row.sandbox.cacheHit).toBeNull();
  expect(row.sandbox.failureSet).toEqual([]);
  expect(row.sandbox.resultCounts).toEqual({});
  expect(row.overhead_ms).toBeNull();
});

test("overhead stays null when either side has no duration", () => {
  const input = baseInput();
  input.testhost.durationMs = null;
  writeShadowPair(db, input);
  expect(readShadowPairs(db)[0]?.overhead_ms).toBeNull();
});

test("overhead stays null when the testhost side did not run", () => {
  const input = baseInput();
  input.testhost = {
    ...input.testhost,
    rc: null,
    outcome: "not_run",
    deferReason: "defer:tcc_denied",
    failureSet: [],
    resultCounts: {},
    durationMs: 1000,
  };
  writeShadowPair(db, input);
  const row = readShadowPairs(db)[0];
  if (row === undefined) throw new Error("expected a shadow pair row");
  expect(row.testhost.outcome).toBe("not_run");
  expect(row.sandbox.durationMs).not.toBeNull();
  expect(row.overhead_ms).toBeNull();
});

test("CHECK constraints reject invalid classes, outcomes, durations, cache hits and not-run rc", () => {
  const violations: Record<string, string | number | null>[] = [
    { class: "fmt" },
    { sandbox_outcome: "flaky" },
    { sandbox_duration_ms: -1 },
    { sandbox_cache_hit: 2 },
    { sandbox_outcome: "not_run", sandbox_rc: 1 },
    { testhost_failure_set_json: "{}" },
    { sandbox_result_counts_json: "[]" },
    { normalization_version: 0 },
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
    { input: { ...baseInput(), createdAt: "2026-02-30T00:00:00Z" }, error: TypeError },
    {
      input: { ...baseInput(), class: "fmt" } as unknown as WriteShadowPairInput,
      error: TypeError,
    },
    {
      input: {
        ...baseInput(),
        sandbox: { ...baseInput().sandbox, outcome: "flaky" },
      } as unknown as WriteShadowPairInput,
      error: TypeError,
    },
    { input: { ...baseInput(), sandbox: { ...baseInput().sandbox, rc: 1.5 } }, error: RangeError },
    {
      input: {
        ...baseInput(),
        sandbox: { ...baseInput().sandbox, rc: Number.MAX_SAFE_INTEGER + 1 },
      },
      error: RangeError,
    },
    {
      input: { ...baseInput(), sandbox: { ...baseInput().sandbox, outcome: "not_run" } },
      error: TypeError,
    },
    {
      input: { ...baseInput(), sandbox: { ...baseInput().sandbox, durationMs: -5 } },
      error: RangeError,
    },
    {
      input: {
        ...baseInput(),
        testhost: { ...baseInput().testhost, resultCounts: { pass: -1 } },
      },
      error: RangeError,
    },
    {
      input: {
        ...baseInput(),
        sandbox: { ...baseInput().sandbox, failureSet: ["ok", 1] },
      } as unknown as WriteShadowPairInput,
      error: TypeError,
    },
    {
      input: {
        ...baseInput(),
        testhost: { ...baseInput().testhost, resultCounts: [] },
      } as unknown as WriteShadowPairInput,
      error: TypeError,
    },
    {
      input: {
        ...baseInput(),
        sandbox: { ...baseInput().sandbox, resultCounts: new Date() },
      } as unknown as WriteShadowPairInput,
      error: TypeError,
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
  expect(() => readShadowPairs(db, { limit: 0 })).toThrow(/positive safe integer/);
  expect(() => readShadowPairs(db, { limit: Number.MAX_SAFE_INTEGER + 1 })).toThrow(
    /positive safe integer/,
  );
});

test("the reader validates parsed JSON shapes from rows", () => {
  rawInsert({ pair_id: "bad-failure-shape", sandbox_failure_set_json: '["ok", 1]' });
  expect(() => readShadowPairs(db)).toThrow(/array of strings/);
  db.run("DELETE FROM shadow_pairs");
  rawInsert({ pair_id: "bad-count-shape", sandbox_result_counts_json: '{"pass":"1"}' });
  expect(() => readShadowPairs(db)).toThrow(/non-negative safe integer/);
});

test("the reader uses pair_id as a stable timestamp tie-breaker", () => {
  const laterId = { ...baseInput(), pairId: "pair-b" };
  const earlierId = { ...baseInput(), pairId: "pair-a" };
  writeShadowPair(db, laterId);
  writeShadowPair(db, earlierId);
  expect(readShadowPairs(db).map((row) => row.pairId)).toEqual(["pair-a", "pair-b"]);
});

test("opens a schema-49 store without creating shadow_pairs and refuses reads and writes clearly", () => {
  const old = schema49Store();
  expect(
    old.query("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'").get(),
  ).toBeNull();
  expect(() => readShadowPairs(old)).toThrow(/gated schema 49 to 50 migration/);
  expect(() => {
    writeShadowPair(old, baseInput());
  }).toThrow(/gated schema 49 to 50 migration/);
});

test("the explicit gated 49 to 50 migration creates the shadow_pairs table", () => {
  const old = schema49Store();
  expect(
    old.query("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'").get(),
  ).toBeNull();
  migrateSchema49To50(old, {
    env: { PENUMBRA_ALLOW_MIGRATE: BUILD_SHA },
    resolveBuildCommit: () => BUILD_SHA,
  });
  expect(old.query("SELECT value FROM db_meta WHERE key='schema_version'").get()).toEqual({
    value: "50",
  });
  expect(
    old.query("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'").get(),
  ).toEqual({ name: "shadow_pairs" });
});

test("booting a schema-49 store creates shadow_pairs only through the migration gate", () => {
  const old = schema49Store();

  expect(() => {
    migrate(old, { embeddingDim: 384 });
  }).toThrow(/PENUMBRA_ALLOW_MIGRATE/);
  expect(
    old.query("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'").get(),
  ).toBeNull();

  migrate(old, {
    embeddingDim: 384,
    migrationGate: {
      env: { PENUMBRA_ALLOW_MIGRATE: BUILD_SHA },
      resolveBuildCommit: () => BUILD_SHA,
    },
  });
  expect(
    old.query("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'").get(),
  ).toEqual({ name: "shadow_pairs" });
  expect(
    old
      .query<{ value: string }, []>("SELECT value FROM db_meta WHERE key = 'schema_version'")
      .get(),
  ).toEqual({ value: String(SCHEMA_VERSION) });
});

test("round-trips skipped and truncated evidence independently of a protocol defer", () => {
  const input = baseInput();
  input.testhost = { ...input.testhost, rc: null, outcome: "not_run", outputTruncated: true };
  input.sandbox = {
    rc: null,
    outcome: "not_run",
    skipReason: "input_changed",
    failureSet: [],
    resultCounts: {},
  };
  writeShadowPair(db, input);
  expect(readShadowPairs(db)[0]).toMatchObject({
    testhost: { rc: null, outputTruncated: true },
    sandbox: { skipReason: "input_changed", deferReason: null },
  });
  expect(() => {
    writeShadowPair(db, {
      ...input,
      pairId: "invalid",
      sandbox: { ...input.sandbox, deferReason: "defer:occupied" },
    });
  }).toThrow(/skip reason/);
});

// Kills: interpolating repo names, truncating fractional seconds, and dropping rows tied at the start.
test("the window reader binds repo names and compares exact UTC instants", () => {
  const repo = "fixture' OR 1=1 --";
  const fixtures = [
    ["tied-b", "2026-09-14T00:00:00.000100Z", repo],
    ["tied-a", "2026-09-14T00:00:00.000100Z", repo],
    ["before", "2026-09-14T00:00:00Z", repo],
    ["until", "2026-09-14T00:00:00.00020Z", repo],
    ["inside", "2026-09-14T00:00:00.0001999Z", repo],
    ["unlisted", "2026-09-14T00:00:00.00015Z", "unlisted"],
  ] as const;
  for (const [pairId, createdAt, name] of fixtures) {
    writeShadowPair(db, { ...baseInput(), pairId, createdAt, repo: name });
  }
  const rows = readShadowPairsInWindow(db, [repo], {
    since: "2026-09-14T00:00:00.0001Z",
    until: "2026-09-14T00:00:00.0002Z",
  });
  expect(rows.map((row) => row.pairId)).toEqual(["inside", "tied-a", "tied-b"]);
  expect(rows[0]).toMatchObject({ testhost: { rc: 0 }, sandbox: { rc: 1 }, overhead_ms: 500 });
});

// Kills: sorting by raw timestamps, rounding to milliseconds, or omitting the pair_id tie-breaker.
test("the window reader orders mixed fractional precision by instant and pair id", () => {
  const fixtures = [
    ["1000", "2026-09-14T00:00:00.1000Z"],
    ["1001", "2026-09-14T00:00:00.1001Z"],
    ["1", "2026-09-14T00:00:00.1Z"],
  ] as const;
  for (const [pairId, createdAt] of fixtures) {
    writeShadowPair(db, { ...baseInput(), pairId, createdAt });
  }

  const window = {
    since: "2026-09-14T00:00:00.1Z",
    until: "2026-09-14T00:00:00.1002Z",
  };
  expect(readShadowPairsInWindow(db, ["penumbra"], window).map((row) => row.pairId)).toEqual([
    "1001",
    "1",
    "1000",
  ]);

  writeShadowPair(db, { ...baseInput(), pairId: "0", createdAt: "2026-09-14T00:00:00.10000Z" });
  expect(readShadowPairsInWindow(db, ["penumbra"], window).map((row) => row.pairId)).toEqual([
    "1001",
    "0",
    "1",
    "1000",
  ]);
});

test.each([
  "insufficient_slots",
  "slot_probe_failed",
  "preempted",
  "unsupported_scope",
  "duplicate_registration",
  "partial_results",
  "count_mismatch",
] as const)("the writer accepts the shard pilot skip reason %s on a not_run side", (reason) => {
  writeShadowPair(db, {
    ...baseInput(),
    tag: `${RECONCILER_SHARD_PILOT_TAG}:h1`,
    sandbox: {
      rc: null,
      outcome: "not_run",
      skipReason: reason,
      failureSet: [],
      resultCounts: {},
    },
  });
  expect(readShadowPairs(db)[0]?.sandbox.skipReason).toBe(reason);
});

test("isReconcilerShardPilotTag matches the exact tag or the tag followed by a colon", () => {
  expect(RECONCILER_SHARD_PILOT_TAG).toBe("reconciler-shard-pilot");
  expect(isReconcilerShardPilotTag("reconciler-shard-pilot")).toBe(true);
  expect(isReconcilerShardPilotTag("reconciler-shard-pilot:h1")).toBe(true);
  expect(isReconcilerShardPilotTag("reconciler-shard-pilot-x")).toBe(false);
  expect(isReconcilerShardPilotTag("penumbra:reconcile:h1:tests")).toBe(false);
  expect(isReconcilerShardPilotTag("x:reconciler-shard-pilot")).toBe(false);
});
