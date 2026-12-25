import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import {
  insertLane,
  type LaneGateStatus,
  type RecentLaneFilter,
  recentLanes,
  recentLanesQuery,
} from "@src/db/lane-ledger.js";
import { migrate } from "@src/db/migrations.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { type TaskClass } from "@src/schemas/task-class.js";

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

function migratedDb(): Database {
  const db = new Database(":memory:");
  databases.push(db);
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return db;
}

interface SeedLane {
  lane_id: string;
  ts_opened: string;
  implementer_handoff: string;
  gate_status?: LaneGateStatus;
  task_class?: TaskClass;
  reviewer_handoff?: string;
}

function seed(db: Database, lane: SeedLane): void {
  const gate_status = lane.gate_status ?? "passed";
  insertLane(db, {
    lane_id: lane.lane_id,
    ts_opened: lane.ts_opened,
    ...(gate_status === "open" ? {} : { ts_closed: "2026-06-01T23:00:00.000Z" }),
    task_class: lane.task_class ?? "STANDARD",
    implementer_handoff: lane.implementer_handoff,
    gate_status,
  });
  if (lane.reviewer_handoff !== undefined) {
    db.run("UPDATE lane_ledger SET reviewer_handoff = ? WHERE lane_id = ?", [
      lane.reviewer_handoff,
      lane.lane_id,
    ]);
  }
}

function ids(db: Database, filter: RecentLaneFilter, limit = 50): string[] {
  return recentLanes(db, filter, limit).map((row) => row.lane_id);
}

function explain(db: Database, sql: string, params: string[]): string {
  return db
    .query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => row.detail)
    .join(" | ");
}

function planDetails(db: Database, filter: RecentLaneFilter): string {
  const { sql, params } = recentLanesQuery(filter, 50);
  return explain(db, sql, params);
}

const T1 = "2026-06-01T10:00:00.000Z";
const T2 = "2026-06-01T10:05:00.000Z";
const T3 = "2026-06-01T10:10:00.000Z";

describe("recentLanes handoff filter (#767)", () => {
  test("handoff_id returns only lanes whose implementer_handoff matches, newest first", () => {
    const db = migratedDb();
    seed(db, { lane_id: "lane-a1", ts_opened: T1, implementer_handoff: "handoff-a" });
    seed(db, { lane_id: "lane-b1", ts_opened: T2, implementer_handoff: "handoff-b" });
    seed(db, { lane_id: "lane-a2", ts_opened: T3, implementer_handoff: "handoff-a" });

    expect(ids(db, { handoff_id: "handoff-a" })).toEqual(["lane-a2", "lane-a1"]);
    expect(ids(db, { handoff_id: "handoff-b" })).toEqual(["lane-b1"]);
    expect(ids(db, { handoff_id: "handoff-none" })).toEqual([]);
  });

  test("handoff_id does not match reviewer_handoff", () => {
    const db = migratedDb();
    seed(db, {
      lane_id: "lane-reviewed",
      ts_opened: T1,
      implementer_handoff: "handoff-impl",
      reviewer_handoff: "handoff-review",
    });

    expect(ids(db, { handoff_id: "handoff-impl" })).toEqual(["lane-reviewed"]);
    expect(ids(db, { handoff_id: "handoff-review" })).toEqual([]);
  });

  test("handoff_id combines with gate_status, task_class and since_iso using AND", () => {
    const db = migratedDb();
    seed(db, {
      lane_id: "lane-a-failed",
      ts_opened: T1,
      implementer_handoff: "handoff-a",
      gate_status: "failed",
      task_class: "BOUNDARY",
    });
    seed(db, {
      lane_id: "lane-a-passed-old",
      ts_opened: T2,
      implementer_handoff: "handoff-a",
      gate_status: "passed",
      task_class: "STANDARD",
    });
    seed(db, {
      lane_id: "lane-a-passed-new",
      ts_opened: T3,
      implementer_handoff: "handoff-a",
      gate_status: "passed",
      task_class: "BOUNDARY",
    });
    seed(db, {
      lane_id: "lane-b-passed",
      ts_opened: T3,
      implementer_handoff: "handoff-b",
      gate_status: "passed",
      task_class: "BOUNDARY",
    });

    expect(ids(db, { handoff_id: "handoff-a", gate_status: "passed" })).toEqual([
      "lane-a-passed-new",
      "lane-a-passed-old",
    ]);
    expect(ids(db, { handoff_id: "handoff-a", task_class: "BOUNDARY" })).toEqual([
      "lane-a-passed-new",
      "lane-a-failed",
    ]);
    expect(ids(db, { handoff_id: "handoff-a", since_iso: T2 })).toEqual([
      "lane-a-passed-new",
      "lane-a-passed-old",
    ]);
    expect(
      ids(db, {
        handoff_id: "handoff-a",
        gate_status: "passed",
        task_class: "BOUNDARY",
        since_iso: T2,
      }),
    ).toEqual(["lane-a-passed-new"]);
    expect(ids(db, { handoff_id: "handoff-a" }, 1)).toEqual(["lane-a-passed-new"]);
  });
});

describe("recentLanes ordering and position (#767)", () => {
  test("rows that share ts_opened come back in lane_id DESC order", () => {
    const db = migratedDb();
    seed(db, { lane_id: "lane-m", ts_opened: T2, implementer_handoff: "handoff-1" });
    seed(db, { lane_id: "lane-z", ts_opened: T2, implementer_handoff: "handoff-2" });
    seed(db, { lane_id: "lane-a", ts_opened: T2, implementer_handoff: "handoff-3" });
    seed(db, { lane_id: "lane-new", ts_opened: T3, implementer_handoff: "handoff-4" });
    seed(db, { lane_id: "lane-old", ts_opened: T1, implementer_handoff: "handoff-5" });

    expect(ids(db, {})).toEqual(["lane-new", "lane-z", "lane-m", "lane-a", "lane-old"]);
  });

  test("before is an exclusive upper bound that splits rows sharing a timestamp", () => {
    const db = migratedDb();
    seed(db, { lane_id: "lane-m", ts_opened: T2, implementer_handoff: "handoff-1" });
    seed(db, { lane_id: "lane-z", ts_opened: T2, implementer_handoff: "handoff-2" });
    seed(db, { lane_id: "lane-a", ts_opened: T2, implementer_handoff: "handoff-3" });
    seed(db, { lane_id: "lane-new", ts_opened: T3, implementer_handoff: "handoff-4" });
    seed(db, { lane_id: "lane-old", ts_opened: T1, implementer_handoff: "handoff-5" });

    expect(ids(db, { before: { ts_opened: T3, lane_id: "lane-new" } })).toEqual([
      "lane-z",
      "lane-m",
      "lane-a",
      "lane-old",
    ]);
    expect(ids(db, { before: { ts_opened: T2, lane_id: "lane-m" } })).toEqual([
      "lane-a",
      "lane-old",
    ]);
    expect(ids(db, { before: { ts_opened: T2, lane_id: "lane-a" } })).toEqual(["lane-old"]);
    expect(ids(db, { before: { ts_opened: T1, lane_id: "lane-old" } })).toEqual([]);
    expect(ids(db, { before: { ts_opened: T2, lane_id: "lane-m" }, since_iso: T2 })).toEqual([
      "lane-a",
    ]);
  });

  test("a position is bound as data, never interpolated into the SQL", () => {
    const db = migratedDb();
    seed(db, { lane_id: "lane-a", ts_opened: T1, implementer_handoff: "handoff-1" });
    const hostile = "x'; DROP TABLE lane_ledger; --";

    const { sql, params } = recentLanesQuery(
      { handoff_id: hostile, before: { ts_opened: hostile, lane_id: hostile } },
      50,
    );
    expect(sql).not.toContain("DROP");
    expect(params.filter((param) => param === hostile)).toHaveLength(4);
    expect(
      ids(db, { handoff_id: hostile, before: { ts_opened: hostile, lane_id: hostile } }),
    ).toEqual([]);
    expect(ids(db, {})).toEqual(["lane-a"]);
  });
});

describe("recentLanesQuery SQL (#767)", () => {
  test("without the new filters only the lane_id tiebreak differs from the prior SQL", () => {
    expect(recentLanesQuery({}, 50)).toEqual({
      sql: "SELECT * FROM lane_ledger ORDER BY ts_opened DESC, lane_id DESC LIMIT ?",
      params: ["50"],
    });
    expect(
      recentLanesQuery({ gate_status: "passed", task_class: "STANDARD", since_iso: T1 }, 25),
    ).toEqual({
      sql: "SELECT * FROM lane_ledger WHERE gate_status = ? AND task_class = ? AND ts_opened >= ? ORDER BY ts_opened DESC, lane_id DESC LIMIT ?",
      params: ["passed", "STANDARD", T1, "25"],
    });
  });

  // competingIndex marks the filters that also name gate_status or task_class.
  // Without statistics the planner ranks the index on that column the same as
  // lane_ledger_by_implementer, and which of them it takes is not documented,
  // so those cases assert the plan only once statistics exist.
  const handoffFilters: [string, RecentLaneFilter, { competingIndex: boolean }][] = [
    ["handoff only", { handoff_id: "handoff-7" }, { competingIndex: false }],
    [
      "with gate_status",
      { handoff_id: "handoff-7", gate_status: "passed" },
      { competingIndex: true },
    ],
    [
      "with task_class",
      { handoff_id: "handoff-7", task_class: "STANDARD" },
      { competingIndex: true },
    ],
    ["with since_iso", { handoff_id: "handoff-7", since_iso: T1 }, { competingIndex: false }],
    [
      "with every filter and a position",
      {
        handoff_id: "handoff-7",
        gate_status: "passed",
        task_class: "STANDARD",
        since_iso: T1,
        before: { ts_opened: T3, lane_id: "lane-7" },
      },
      { competingIndex: true },
    ],
  ];

  test.each(handoffFilters)(
    "the handoff filter searches lane_ledger_by_implementer (%s)",
    (_label, filter, { competingIndex }) => {
      const db = migratedDb();
      const expected =
        "SEARCH lane_ledger USING INDEX lane_ledger_by_implementer (implementer_handoff=?";

      // Nothing runs ANALYZE, so where no other index qualifies this is the
      // plan a deployed database gets.
      if (!competingIndex) expect(planDetails(db, filter)).toContain(expected);

      // With statistics the choice is made on selectivity in every case: two
      // lanes per handoff against one status and one task class for the whole
      // ledger.
      db.transaction(() => {
        for (let i = 0; i < 400; i++) {
          seed(db, {
            lane_id: `lane-${String(i).padStart(4, "0")}`,
            ts_opened: new Date(Date.parse(T1) + i * 1000).toISOString(),
            implementer_handoff: `handoff-${String(Math.floor(i / 2))}`,
          });
        }
      })();
      db.run("ANALYZE");
      expect(planDetails(db, filter)).toContain(expected);
    },
  );

  const unindexedFilters: [string, RecentLaneFilter][] = [
    ["no filter", {}],
    ["since_iso only", { since_iso: T1 }],
    ["a position only", { before: { ts_opened: T3, lane_id: "lane-7" } }],
  ];

  test.each(unindexedFilters)(
    "without statistics and without a status, task-class or handoff filter the ledger is scanned and sorted (%s)",
    (_label, filter) => {
      const db = migratedDb();

      // Nothing runs ANALYZE, so this is the plan a deployed database gets.
      // With statistics the planner may search an index instead.
      expect(planDetails(db, filter)).toBe("SCAN lane_ledger | USE TEMP B-TREE FOR ORDER BY");
    },
  );
});
