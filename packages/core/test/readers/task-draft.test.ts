import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { migrate } from "@src/db/migrations.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { TaskDraftReader } from "@src/readers/task-draft.js";
import { canonicalizeTaskDraftId } from "@src/schemas/task-draft.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // already loaded
}

function freshDb(): Database {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 4 });
  return db;
}

function insertDraft(
  db: Database,
  input: {
    event_id: string;
    ts: string;
    ingest_ts: string;
    project_id: string | null;
    event_type:
      | "task_draft"
      | "task_draft_refining"
      | "task_draft_promoted"
      | "task_draft_stale"
      | "task_draft_duplicate"
      | "task_draft_escalation";
    draft_id: string;
    payload: unknown;
  },
): void {
  db.run(
    `INSERT INTO t0_events(event_id, ts, ingest_ts, source, project_id, user_id, machine_id, event_type, lane, payload_json)
     VALUES (?, ?, ?, 'mcp', ?, 'u', 'm', ?, 'unknown', ?)`,
    [
      input.event_id,
      input.ts,
      input.ingest_ts,
      input.project_id,
      input.event_type,
      JSON.stringify(input.payload),
    ],
  );
}

function insertT0Event(
  db: Database,
  input: {
    event_id: string;
    ts: string;
    ingest_ts: string;
    project_id: string | null;
    event_type: string;
    payload: unknown;
  },
): void {
  db.run(
    `INSERT INTO t0_events(event_id, ts, ingest_ts, source, project_id, user_id, machine_id, event_type, lane, payload_json)
     VALUES (?, ?, ?, 'mcp', ?, 'u', 'm', ?, 'unknown', ?)`,
    [
      input.event_id,
      input.ts,
      input.ingest_ts,
      input.project_id,
      input.event_type,
      JSON.stringify(input.payload),
    ],
  );
}

const capturedLongLivedTickStatusPayloads = [
  {
    tick_id: "8fde299d-1006-4edf-a866-121ee4a5eabf",
    status: "tick_start",
  },
  {
    tick_id: "6441b4e4-83da-4a5f-8cf4-fd49cea27654",
    status: "idle",
    reason: "no pending drafts, state tools unavailable",
    drafts_pending: 0,
    task_pending_total: 7,
  },
] as const;

describe("TaskDraftReader.listPending", () => {
  let db: Database;
  let reader: TaskDraftReader;

  beforeEach(() => {
    db = freshDb();
    reader = new TaskDraftReader({ db });
  });

  test("returns drafts with only task_draft latest event", () => {
    insertDraft(db, {
      event_id: "e1",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "11111111-1111-4111-8111-111111111111",
      payload: {
        draft_id: "11111111-1111-4111-8111-111111111111",
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    expect(
      reader
        .listPending({ latest_event_type: "task_draft", project_id: "p1" })
        .map((r) => r.event_id),
    ).toEqual(["e1"]);
    expect(
      reader
        .listPending({ latest_event_type: "task_draft", project_id: "any-project" })
        .map((r) => r.event_id),
    ).toEqual([]);
  });

  test("skips drafts whose latest event is refining", () => {
    const draftId = "22222222-2222-4222-8222-222222222222";
    insertDraft(db, {
      event_id: "e1",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "e2",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft_refining",
      draft_id: draftId,
      payload: { draft_id: draftId },
    });

    expect(reader.listPending({ latest_event_type: "task_draft", project_id: "p1" })).toEqual([]);
  });

  test("escalation queries short-circuit to empty with warn", () => {
    const draftId = "33333333-3333-4333-8333-333333333333";
    insertDraft(db, {
      event_id: "e1",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "e2",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft_escalation",
      draft_id: draftId,
      payload: { draft_id: draftId, escalation_reason: "x" },
    });

    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]): void => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      expect(reader.listPending({ latest_event_type: "task_draft", project_id: "p1" })).toEqual([]);
      expect(
        reader.listPending({ latest_event_type: "task_draft_escalation", project_id: "p1" }),
      ).toEqual([]);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/escalation surface awaits dedicated reader/);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("warns at most once per event_id for a chronically malformed payload", () => {
    // A draft whose payload fails TaskDraftPayloadSchema (missing prompt +
    // affects_projects). It is skipped on every listPending call; without dedupe
    // it re-logs the same ZodError indefinitely (the observed ~1.5k-line spam).
    insertDraft(db, {
      event_id: "bad-1",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "77777777-7777-4777-8777-777777777777",
      payload: {
        draft_id: "77777777-7777-4777-8777-777777777777",
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]): void => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      reader.listPending({ latest_event_type: "task_draft", project_id: "p1" });
      reader.listPending({ latest_event_type: "task_draft", project_id: "p1" });
      reader.listPending({ latest_event_type: "task_draft", project_id: "p1" });
    } finally {
      console.warn = originalWarn;
    }
    const skipWarns = warnings.filter((w) => w.includes("skipped invalid payload"));
    expect(skipWarns).toHaveLength(1);
  });

  test("FIFO tie-break: equal ts ordered by ingest_ts ASC", () => {
    const draftIdA = "55555555-5555-4555-8555-555555555555";
    const draftIdB = "66666666-6666-4666-8666-666666666666";
    insertDraft(db, {
      event_id: "eB-late-ingest",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:02.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftIdB,
      payload: {
        draft_id: draftIdB,
        prompt: "B",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "eA-early-ingest",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftIdA,
      payload: {
        draft_id: draftIdA,
        prompt: "A",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    expect(
      reader
        .listPending({ latest_event_type: "task_draft", project_id: "p1" })
        .map((r) => r.event_id),
    ).toEqual(["eA-early-ingest", "eB-late-ingest"]);
  });

  test("skips promoted drafts", () => {
    const draftId = "44444444-4444-4444-8444-444444444444";
    insertDraft(db, {
      event_id: "e1",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "e2",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft_promoted",
      draft_id: draftId,
      payload: { draft_id: draftId, task_ids: ["t1"] },
    });

    expect(reader.listPending({ latest_event_type: "task_draft", project_id: "p1" })).toEqual([]);
  });

  test("a promotion ingested after a future-stamped draft hides the draft", () => {
    const draftId = "d5e417ec-0000-4000-8000-000000000001";
    insertDraft(db, {
      event_id: "draft-future-ts",
      ts: "2026-09-01T16:52:00.000Z",
      ingest_ts: "2026-09-01T16:42:53.041Z",
      project_id: "penumbra",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "future-stamped draft",
        affects_projects: ["penumbra"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "task-refiner-primary",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    expect(
      reader.listPending({ latest_event_type: "task_draft", project_id: "penumbra" }),
    ).toHaveLength(1);

    insertDraft(db, {
      event_id: "promotion-ingested-later",
      ts: "2026-09-01T16:45:00.013Z",
      ingest_ts: "2026-09-01T16:45:52.490Z",
      project_id: "penumbra",
      event_type: "task_draft_promoted",
      draft_id: draftId,
      payload: { draft_id: draftId, task_ids: ["task_x"] },
    });

    expect(
      reader.listPending({ latest_event_type: "task_draft", project_id: "penumbra" }),
    ).toHaveLength(0);
  });

  test("applies project_id filter and limit and orders FIFO", () => {
    insertDraft(db, {
      event_id: "a",
      ts: "2026-05-16T00:00:02.000Z",
      ingest_ts: "2026-05-16T00:00:03.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "55555555-5555-4555-8555-555555555555",
      payload: {
        draft_id: "55555555-5555-4555-8555-555555555555",
        prompt: "a",
        affects_projects: ["x"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "b",
      ts: "2026-05-16T00:00:01.000Z",
      ingest_ts: "2026-05-16T00:00:02.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "66666666-6666-4666-8666-666666666666",
      payload: {
        draft_id: "66666666-6666-4666-8666-666666666666",
        prompt: "b",
        affects_projects: ["x"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "c",
      ts: "2026-05-16T00:00:03.000Z",
      ingest_ts: "2026-05-16T00:00:04.000Z",
      project_id: "p2",
      event_type: "task_draft",
      draft_id: "77777777-7777-4777-8777-777777777777",
      payload: {
        draft_id: "77777777-7777-4777-8777-777777777777",
        prompt: "c",
        affects_projects: ["x"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    const out = reader.listPending({ latest_event_type: "task_draft", project_id: "p1", limit: 1 });
    expect(out).toHaveLength(1);
    expect(out[0]!.event_id).toBe("b");
  });

  test("skips corrupted payloads and keeps siblings", () => {
    insertDraft(db, {
      event_id: "bad",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "88888888-8888-4888-8888-888888888888",
      payload: { draft_id: "not-a-uuid", prompt: "bad" },
    });
    insertDraft(db, {
      event_id: "good",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "99999999-9999-4999-8999-999999999999",
      payload: {
        draft_id: "99999999-9999-4999-8999-999999999999",
        prompt: "ok",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    const out = reader.listPending({ latest_event_type: "task_draft", project_id: "p1" });
    expect(out.map((r) => r.event_id)).toEqual(["good"]);
  });

  test("ignores captured long-lived tick status telemetry while real drafts round-trip", () => {
    for (const [index, payload] of capturedLongLivedTickStatusPayloads.entries()) {
      insertT0Event(db, {
        event_id: `tick-status-${String(index + 1)}`,
        ts: "2026-08-18T12:00:00.008Z",
        ingest_ts: "2026-08-18T12:00:00.008Z",
        project_id: null,
        event_type: "long_lived.tick.status",
        payload,
      });
    }

    const draftId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    insertDraft(db, {
      event_id: "real-draft",
      ts: "2026-08-18T12:01:00.000Z",
      ingest_ts: "2026-08-18T12:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "real follow-up",
        affects_projects: ["p1"],
        evidence: { files: ["packages/core/src/readers/task-draft.ts"] },
        auto_ok: false,
        filed_by_agent: "task-refiner-primary",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    expect(reader.listPending({ latest_event_type: "task_draft", project_id: "p1" })).toEqual([
      {
        event_id: "real-draft",
        ts: "2026-08-18T12:01:00.000Z",
        project_id: "p1",
        draft_id: draftId,
        prompt: "real follow-up",
        affects_projects: ["p1"],
        evidence: { files: ["packages/core/src/readers/task-draft.ts"] },
        auto_ok: false,
        filed_by_agent: "task-refiner-primary",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    ]);
  });
});

describe("TaskDraftReader.getPromotionInfo", () => {
  let db: Database;
  let reader: TaskDraftReader;

  beforeEach(() => {
    db = freshDb();
    reader = new TaskDraftReader({ db });
  });

  test("returns earliest task_draft metadata and promotion state", () => {
    const draftId = "77777777-7777-4777-8777-777777777777";
    insertDraft(db, {
      event_id: "late-draft",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "later draft",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: false,
        filed_by_agent: "some-worker",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "early-draft",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:00.500Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "early draft",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "task-refiner-primary",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "promoted",
      ts: "2026-05-16T00:02:00.000Z",
      ingest_ts: "2026-05-16T00:02:01.000Z",
      project_id: "p1",
      event_type: "task_draft_promoted",
      draft_id: draftId,
      payload: { draft_id: draftId, task_ids: ["task-1"] },
    });

    expect(reader.getPromotionInfo(draftId)).toEqual({
      exists: true,
      auto_ok: true,
      filed_by_agent: "task-refiner-primary",
      already_promoted: true,
    });
  });

  test("returns exists false for unknown draft", () => {
    expect(reader.getPromotionInfo("88888888-8888-4888-8888-888888888888")).toEqual({
      exists: false,
      auto_ok: false,
      filed_by_agent: null,
      already_promoted: false,
    });
  });
});

// #713 r11: a legacy row may carry an uppercase draft id. Readers compare
// lower() on both sides and normalise the surfaced id, so one draft can never
// have two identities differing only in case.
describe("TaskDraftReader canonical draft ids", () => {
  let db: Database;
  let reader: TaskDraftReader;

  beforeEach(() => {
    db = freshDb();
    reader = new TaskDraftReader({ db });
  });

  test("a legacy uppercase draft row is found by its canonical id and read back lowercase", () => {
    const canonical = "abcdef12-3456-4abc-8def-0123456789ab";
    insertDraft(db, {
      event_id: "e1",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: canonical.toUpperCase(),
      payload: {
        draft_id: canonical.toUpperCase(),
        prompt: "legacy uppercase draft",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "task-refiner-primary",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    expect(reader.getPromotionInfo(canonical).exists).toBe(true);
    expect(reader.getPromotionInfo(canonical.toUpperCase()).exists).toBe(true);
    const pending = reader.listPending({ latest_event_type: "task_draft", project_id: "p1" });
    expect(pending.map((row) => row.draft_id)).toEqual([canonical]);
  });

  test("uppercase and lowercase variants of one id rank as the same draft", () => {
    const canonical = "abcdef12-3456-4abc-8def-0123456789ab";
    insertDraft(db, {
      event_id: "e1",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: canonical,
      payload: {
        draft_id: canonical,
        prompt: "original",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "task-refiner-primary",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "e2",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: canonical.toUpperCase(),
      payload: {
        draft_id: canonical.toUpperCase(),
        prompt: "uppercase variant",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: false,
        filed_by_agent: "some-worker",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    const pending = reader.listPending({ latest_event_type: "task_draft", project_id: "p1" });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.event_id).toBe("e2");
    expect(pending[0]?.draft_id).toBe(canonical);
  });
});

describe("TaskDraftReader.listStuckRefining", () => {
  let db: Database;
  let reader: TaskDraftReader;

  beforeEach(() => {
    db = freshDb();
    reader = new TaskDraftReader({ db });
  });

  test("returns stale refining drafts across projects and respects cutoff", () => {
    const oldDraft = "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const youngDraft = "aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const promotedDraft = "aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    const pendingDraft = "aaaaaaa4-aaaa-4aaa-8aaa-aaaaaaaaaaa4";

    insertDraft(db, {
      event_id: "old-refining",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: oldDraft,
      payload: {
        draft_id: oldDraft,
        prompt: "old",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "old-refining-latest",
      ts: "2026-05-16T00:10:00.000Z",
      ingest_ts: "2026-05-16T00:10:01.000Z",
      project_id: "p1",
      event_type: "task_draft_refining",
      draft_id: oldDraft,
      payload: { draft_id: oldDraft },
    });

    insertDraft(db, {
      event_id: "young-refining",
      ts: "2026-05-16T00:29:59.000Z",
      ingest_ts: "2026-05-16T00:29:59.500Z",
      project_id: "p2",
      event_type: "task_draft",
      draft_id: youngDraft,
      payload: {
        draft_id: youngDraft,
        prompt: "young",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "young-refining-latest",
      ts: "2026-05-16T00:30:00.000Z",
      ingest_ts: "2026-05-16T00:30:01.000Z",
      project_id: "p2",
      event_type: "task_draft_refining",
      draft_id: youngDraft,
      payload: { draft_id: youngDraft },
    });

    insertDraft(db, {
      event_id: "promoted",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p3",
      event_type: "task_draft",
      draft_id: promotedDraft,
      payload: {
        draft_id: promotedDraft,
        prompt: "done",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "promoted-latest",
      ts: "2026-05-16T00:10:00.000Z",
      ingest_ts: "2026-05-16T00:10:01.000Z",
      project_id: "p3",
      event_type: "task_draft_promoted",
      draft_id: promotedDraft,
      payload: { draft_id: promotedDraft, task_ids: ["t1"] },
    });

    insertDraft(db, {
      event_id: "pending",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p4",
      event_type: "task_draft",
      draft_id: pendingDraft,
      payload: {
        draft_id: pendingDraft,
        prompt: "pending",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    const out = reader.listStuckRefining({
      now: Date.parse("2026-05-16T01:00:00.000Z"),
      olderThanMs: 30 * 60 * 1000,
    });
    expect(out.map((r) => r.event_id)).toEqual(["old-refining-latest"]);
    expect(out[0]?.project_id).toBe("p1");
  });

  // #713 r12: the stuck decision must use the server-side ingest time, not
  // the caller-supplied ts. A forged far-future ts ages nothing: the row is
  // not stuck until its real ingest window has elapsed.
  test("a refining event with a forged far-future ts is not stuck before the real window elapses", () => {
    const draftId = "bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    insertDraft(db, {
      event_id: "forged-draft",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "real",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "forged-refining",
      ts: "2099-01-01T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:29:59.000Z",
      project_id: "p1",
      event_type: "task_draft_refining",
      draft_id: draftId,
      payload: { draft_id: draftId },
    });

    // The forged ts is 70+ years past any cutoff, yet the ingest time is
    // still inside the 30-minute window.
    const out = reader.listStuckRefining({
      now: Date.parse("2026-05-16T00:30:00.000Z"),
      olderThanMs: 30 * 60 * 1000,
    });
    expect(out.map((r) => r.event_id)).toEqual([]);

    // Once the real ingest window elapses, the same row becomes stuck.
    const later = reader.listStuckRefining({
      now: Date.parse("2026-05-16T00:59:59.000Z"),
      olderThanMs: 30 * 60 * 1000,
    });
    expect(later.map((r) => r.event_id)).toEqual(["forged-refining"]);
  });

  // ...and a forged far-past ts cannot pull a freshly-ingested row into the
  // stuck window early.
  test("a refining event with a forged far-past ts is not treated as stuck early", () => {
    const draftId = "bbbbbbb2-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
    insertDraft(db, {
      event_id: "epoch-draft",
      ts: "2026-05-16T00:28:00.000Z",
      ingest_ts: "2026-05-16T00:28:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "real",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "epoch-refining",
      ts: "1970-01-01T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:29:59.000Z",
      project_id: "p1",
      event_type: "task_draft_refining",
      draft_id: draftId,
      payload: { draft_id: draftId },
    });

    const out = reader.listStuckRefining({
      now: Date.parse("2026-05-16T00:30:00.000Z"),
      olderThanMs: 30 * 60 * 1000,
    });
    expect(out.map((r) => r.event_id)).toEqual([]);
  });
});

// #713 r12: the observations boundary canonicalizes parent_draft_id with the
// same shared helper as draft_id, so a stored payload never carries a
// mixed-case parent reference. The boundary's canonicalization is a
// draft_id-only edit in one function — this test fails when it drops the
// parent half, independently of the daemon observations tests.
test("the shared canonical id helper lowercases a parent draft id", () => {
  const upperParent = "CCCCCCCC-2222-4222-8222-222222222222";
  expect(canonicalizeTaskDraftId(upperParent)).toBe(upperParent.toLowerCase());
  const mixedOrigin = "DDDDdddd-3333-4333-8333-333333333333";
  expect(canonicalizeTaskDraftId(`draft:${mixedOrigin}`)).toBe(
    `draft:${mixedOrigin.toLowerCase()}`,
  );
});

describe("TaskDraftReader.listPendingEscalations", () => {
  let db: Database;
  let reader: TaskDraftReader;

  beforeEach(() => {
    db = freshDb();
    reader = new TaskDraftReader({ db });
  });

  test("returns escalations joined to original draft payload", () => {
    const draftId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    insertDraft(db, {
      event_id: "draft",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "original prompt",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "escalation",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft_escalation",
      draft_id: draftId,
      payload: { draft_id: draftId, escalation_reason: "needs review" },
    });

    const out = reader.listPendingEscalations({ project_id: "p1" });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      event_id: "escalation",
      ts: "2026-05-16T00:01:00.000Z",
      project_id: "p1",
      prompt: "original prompt",
      escalation_reason: "needs review",
      escalation_event_id: "escalation",
      escalation_ts: "2026-05-16T00:01:00.000Z",
    });
  });

  test("does not disclose original draft payload across project boundaries", () => {
    const draftId = "abababab-abab-4aba-8aba-abababababab";
    insertDraft(db, {
      event_id: "draft-a",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "project-a",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "secret-A",
        affects_projects: ["x"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "escalation-b",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "project-b",
      event_type: "task_draft_escalation",
      draft_id: draftId,
      payload: { draft_id: draftId, escalation_reason: "needs review" },
    });

    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]): void => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      expect(reader.listPendingEscalations({ project_id: "project-b" })).toEqual([]);
      expect(warnings).toHaveLength(0);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("does not return drafts whose latest event is refining or promoted", () => {
    const refiningId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    insertDraft(db, {
      event_id: "draft-refining",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: refiningId,
      payload: {
        draft_id: refiningId,
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "escalation-refining",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft_escalation",
      draft_id: refiningId,
      payload: { draft_id: refiningId, escalation_reason: "x" },
    });
    insertDraft(db, {
      event_id: "refining",
      ts: "2026-05-16T00:02:00.000Z",
      ingest_ts: "2026-05-16T00:02:01.000Z",
      project_id: "p1",
      event_type: "task_draft_refining",
      draft_id: refiningId,
      payload: { draft_id: refiningId },
    });

    const promotedId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    insertDraft(db, {
      event_id: "draft-promoted",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: promotedId,
      payload: {
        draft_id: promotedId,
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "escalation-promoted",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft_escalation",
      draft_id: promotedId,
      payload: { draft_id: promotedId, escalation_reason: "x" },
    });
    insertDraft(db, {
      event_id: "promoted",
      ts: "2026-05-16T00:02:00.000Z",
      ingest_ts: "2026-05-16T00:02:01.000Z",
      project_id: "p1",
      event_type: "task_draft_promoted",
      draft_id: promotedId,
      payload: { draft_id: promotedId, task_ids: ["t1"] },
    });

    expect(reader.listPendingEscalations({ project_id: "p1" })).toEqual([]);
  });

  test("skips drafts that were never escalated", () => {
    const draftId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    insertDraft(db, {
      event_id: "draft",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });

    expect(reader.listPendingEscalations({ project_id: "p1" })).toEqual([]);
  });

  test("skips malformed escalation payloads with warning", () => {
    const draftId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    insertDraft(db, {
      event_id: "draft",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: draftId,
      payload: {
        draft_id: draftId,
        prompt: "p",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "escalation",
      ts: "2026-05-16T00:01:00.000Z",
      ingest_ts: "2026-05-16T00:01:01.000Z",
      project_id: "p1",
      event_type: "task_draft_escalation",
      draft_id: draftId,
      payload: { draft_id: draftId, escalation_reason: "" },
    });

    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]): void => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      expect(reader.listPendingEscalations({ project_id: "p1" })).toEqual([]);
      expect(warnings.join("\n")).toMatch(/escalation/);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("applies project_id filter, limit, and FIFO order", () => {
    insertDraft(db, {
      event_id: "b-escalation",
      ts: "2026-05-16T00:00:02.000Z",
      ingest_ts: "2026-05-16T00:00:03.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      payload: {
        draft_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        prompt: "b",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "b",
      ts: "2026-05-16T00:00:03.000Z",
      ingest_ts: "2026-05-16T00:00:04.000Z",
      project_id: "p1",
      event_type: "task_draft_escalation",
      draft_id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
      payload: { draft_id: "ffffffff-ffff-4fff-8fff-ffffffffffff", escalation_reason: "b" },
    });
    insertDraft(db, {
      event_id: "a-escalation",
      ts: "2026-05-16T00:00:01.000Z",
      ingest_ts: "2026-05-16T00:00:02.000Z",
      project_id: "p1",
      event_type: "task_draft",
      draft_id: "99999999-9999-4999-8999-999999999998",
      payload: {
        draft_id: "99999999-9999-4999-8999-999999999998",
        prompt: "a",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "a",
      ts: "2026-05-16T00:00:01.000Z",
      ingest_ts: "2026-05-16T00:00:03.000Z",
      project_id: "p1",
      event_type: "task_draft_escalation",
      draft_id: "99999999-9999-4999-8999-999999999998",
      payload: { draft_id: "99999999-9999-4999-8999-999999999998", escalation_reason: "a" },
    });
    insertDraft(db, {
      event_id: "other-project-escalation",
      ts: "2026-05-16T00:00:00.000Z",
      ingest_ts: "2026-05-16T00:00:01.000Z",
      project_id: "p2",
      event_type: "task_draft",
      draft_id: "88888888-8888-4888-8888-888888888888",
      payload: {
        draft_id: "88888888-8888-4888-8888-888888888888",
        prompt: "c",
        affects_projects: ["a"],
        evidence: {},
        auto_ok: true,
        filed_by_agent: "agent",
        filed_via: "skill_inline",
        parent_draft_id: null,
      },
    });
    insertDraft(db, {
      event_id: "other-project",
      ts: "2026-05-16T00:00:01.000Z",
      ingest_ts: "2026-05-16T00:00:02.000Z",
      project_id: "p2",
      event_type: "task_draft_escalation",
      draft_id: "88888888-8888-4888-8888-888888888888",
      payload: { draft_id: "88888888-8888-4888-8888-888888888888", escalation_reason: "c" },
    });

    const out = reader.listPendingEscalations({ project_id: "p1", limit: 1 });
    expect(out).toHaveLength(1);
    expect(out[0]!.event_id).toBe("a");
  });

  test("escalation join reaches t0_events through an index, not a full table scan", () => {
    const sql = `WITH ranked AS (
        SELECT
          event_id, ts, ingest_ts, project_id, event_type, payload_json,
          json_extract(payload_json, '$.draft_id') AS draft_id,
          ROW_NUMBER() OVER (
            PARTITION BY json_extract(payload_json, '$.draft_id')
            ORDER BY ingest_ts DESC, ts DESC, event_id DESC
          ) AS rn
        FROM t0_events
        WHERE event_type IN (
          'task_draft','task_draft_refining','task_draft_promoted',
          'task_draft_stale','task_draft_duplicate','task_draft_escalation'
        )
      ),
      originals AS (
        SELECT
          event_id, ts, project_id, payload_json,
          json_extract(payload_json, '$.draft_id') AS draft_id,
          ROW_NUMBER() OVER (
            PARTITION BY json_extract(payload_json, '$.draft_id'), project_id
            ORDER BY ts ASC, ingest_ts ASC, event_id ASC
          ) AS rn
        FROM t0_events
        WHERE event_type = 'task_draft'
      )
      SELECT
        ranked.event_id AS escalation_event_id,
        ranked.ts AS escalation_ts,
        ranked.payload_json AS escalation_payload,
        ranked.project_id AS escalation_project_id,
        originals.event_id AS original_event_id,
        originals.ts AS original_ts,
        originals.project_id AS original_project_id,
        originals.payload_json AS original_payload
      FROM ranked
      JOIN originals
        ON originals.draft_id = ranked.draft_id
        AND originals.project_id = ranked.project_id
        AND originals.rn = 1
      WHERE ranked.rn = 1
        AND ranked.event_type = 'task_draft_escalation'
        AND ranked.project_id = ?
      ORDER BY ranked.ts ASC, ranked.ingest_ts ASC, ranked.event_id ASC
      LIMIT ?`;
    const planRows = db.query("EXPLAIN QUERY PLAN " + sql).all("p1", 1) as {
      detail: string;
    }[];
    const allDetail = planRows.map((row) => row.detail).join(" ");
    // The escalation LIST query must not full-scan the multi-GB t0_events base
    // table — it reaches t0_events through an index (the event_type filter picks
    // t0_by_type_ts). The draft_id index (t0_events_task_draft_id_lookup) serves
    // single-draft SEEKs elsewhere; this query scans many drafts and windows by
    // draft_id, so the planner correctly uses the event_type index, not that one.
    expect(allDetail).toContain("SEARCH t0_events USING INDEX");
    expect(allDetail).not.toMatch(/SCAN t0_events\b/);
  });
});
