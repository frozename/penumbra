import type { Attribution } from "@penumbra/api-contract";

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import {
  inheritHandoffAttribution,
  inheritTaskAttribution,
  readHandoffAttribution,
  readTaskAttribution,
} from "@src/attribution/index.js";
import { migrate } from "@src/db/migrations.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { TaskWriter } from "@src/tasks/writer.js";
import { HandoffWriter } from "@src/writers/handoff.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // already loaded by a sibling test file
  }
}

const ROOT_ATTRIBUTION: Attribution = {
  v: 1,
  workspace: "wsp_1",
  project: "prj_1",
  session: "ses_1",
  run: "run_1",
  task: "tsk_1",
  attempt: "att_1",
};
const OTHER_ATTRIBUTION: Attribution = { v: 1, workspace: "wsp_9", session: "ses_9" };

let db: Database;
let writer: HandoffWriter;
let clock = 0;

function nextTs(): string {
  clock += 1;
  return new Date(Date.UTC(2026, 11, 1, 0, 0, clock)).toISOString();
}

function insertHop(input: {
  handoff_id: string;
  conversation_id?: string;
  parent_handoff_id?: string | null;
  supplied?: Attribution | null;
}): Attribution | null {
  const conversation_id = input.conversation_id ?? "conv-1";
  const attribution = inheritHandoffAttribution(
    db,
    { parent_handoff_id: input.parent_handoff_id ?? null, conversation_id },
    input.supplied ?? null,
  );
  writer.create({
    handoff_id: input.handoff_id,
    ts: nextTs(),
    from: "a",
    to: "b",
    message: "m",
    conversation_id,
    triggered_by_event_id: `evt-${input.handoff_id}`,
    parent_handoff_id: input.parent_handoff_id ?? null,
    attribution,
  });
  return readHandoffAttribution(db, input.handoff_id);
}

beforeEach(() => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  writer = new HandoffWriter({ db });
  clock = 0;
});

describe("handoff attribution inheritance", () => {
  test("the root of a new conversation keeps the caller-supplied attribution", () => {
    expect(insertHop({ handoff_id: "root", supplied: ROOT_ATTRIBUTION })).toEqual(ROOT_ATTRIBUTION);
    expect(
      db
        .query<
          { attribution_session: string | null; attribution_run: string | null },
          []
        >("SELECT attribution_session, attribution_run FROM handoffs WHERE handoff_id='root'")
        .get(),
    ).toEqual({ attribution_session: "ses_1", attribution_run: "run_1" });
  });

  test("follow-on hop inherits from parent_handoff_id with attempt null", () => {
    insertHop({ handoff_id: "root", supplied: ROOT_ATTRIBUTION });
    expect(insertHop({ handoff_id: "hop-1", parent_handoff_id: "root" })).toEqual({
      ...ROOT_ATTRIBUTION,
      attempt: null,
    });
  });

  test("falls back to the conversation root", () => {
    insertHop({ handoff_id: "root", supplied: ROOT_ATTRIBUTION });
    db.run(
      `INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status, triggered_by_event_id, parent_handoff_id)
       VALUES ('legacy', ?, 'conv-1', 'a', 'b', 'm', 'pending', 'evt-legacy', 'root')`,
      [nextTs()],
    );
    expect(readHandoffAttribution(db, "legacy")).toBeNull();
    expect(insertHop({ handoff_id: "hop-1", parent_handoff_id: "legacy" })).toEqual({
      ...ROOT_ATTRIBUTION,
      attempt: null,
    });
    expect(insertHop({ handoff_id: "joined" })).toEqual({ ...ROOT_ATTRIBUTION, attempt: null });
  });

  test("a caller-supplied attribution on a follow-on hop does not override the parent's", () => {
    insertHop({ handoff_id: "root", supplied: ROOT_ATTRIBUTION });
    expect(
      insertHop({ handoff_id: "hop-1", parent_handoff_id: "root", supplied: OTHER_ATTRIBUTION }),
    ).toEqual({ ...ROOT_ATTRIBUTION, attempt: null });
    expect(insertHop({ handoff_id: "joined", supplied: OTHER_ATTRIBUTION })).toEqual({
      ...ROOT_ATTRIBUTION,
      attempt: null,
    });
  });

  test("every hop of a three-hop chain carries the attribution", () => {
    insertHop({ handoff_id: "root", supplied: ROOT_ATTRIBUTION });
    insertHop({ handoff_id: "hop-1", parent_handoff_id: "root", supplied: OTHER_ATTRIBUTION });
    insertHop({ handoff_id: "hop-2", parent_handoff_id: "hop-1", supplied: OTHER_ATTRIBUTION });
    const sessions = db
      .query<
        { handoff_id: string; attribution_session: string | null },
        []
      >("SELECT handoff_id, attribution_session FROM handoffs ORDER BY ts")
      .all();
    expect(sessions).toEqual([
      { handoff_id: "root", attribution_session: "ses_1" },
      { handoff_id: "hop-1", attribution_session: "ses_1" },
      { handoff_id: "hop-2", attribution_session: "ses_1" },
    ]);
  });

  test("an unattributed conversation stays unattributed", () => {
    expect(insertHop({ handoff_id: "root" })).toBeNull();
    expect(insertHop({ handoff_id: "hop-1", parent_handoff_id: "root" })).toBeNull();
    expect(
      db
        .query<
          { n: number },
          []
        >("SELECT COUNT(*) AS n FROM handoffs WHERE attribution_json IS NOT NULL OR attribution_session IS NOT NULL OR attribution_run IS NOT NULL")
        .get()?.n,
    ).toBe(0);
  });

  test("a stored envelope that no longer validates reads as null", () => {
    insertHop({ handoff_id: "root", supplied: ROOT_ATTRIBUTION });
    db.run(`UPDATE handoffs SET attribution_json='{"v":2}' WHERE handoff_id='root'`);
    expect(readHandoffAttribution(db, "root")).toBeNull();
    expect(insertHop({ handoff_id: "hop-1", parent_handoff_id: "root" })).toBeNull();
  });
});

describe("task attribution inheritance", () => {
  function fileTask(
    prompt: string,
    parent_task_id?: string,
    supplied?: Attribution | null,
  ): string {
    const tasks = new TaskWriter(db, { now: (): number => 1_000 });
    const attribution = inheritTaskAttribution(db, parent_task_id ?? null, supplied ?? null);
    return tasks.file(
      {
        prompt,
        created_by_kind: "human",
        created_by_id: "op",
        ...(parent_task_id === undefined ? {} : { parent_task_id }),
      },
      { attribution },
    ).task_id;
  }

  test("child task inherits from parent_task_id with task cleared", () => {
    const parent = fileTask("parent", undefined, ROOT_ATTRIBUTION);
    expect(readTaskAttribution(db, parent)).toEqual(ROOT_ATTRIBUTION);
    const child = fileTask("child", parent, OTHER_ATTRIBUTION);
    expect(readTaskAttribution(db, child)).toEqual({ ...ROOT_ATTRIBUTION, task: null });
    const grandchild = fileTask("grandchild", child);
    expect(readTaskAttribution(db, grandchild)).toEqual({ ...ROOT_ATTRIBUTION, task: null });
  });

  test("a child of an unattributed task keeps its own attribution", () => {
    const parent = fileTask("parent");
    expect(readTaskAttribution(db, parent)).toBeNull();
    const child = fileTask("child", parent, OTHER_ATTRIBUTION);
    expect(readTaskAttribution(db, child)).toEqual(OTHER_ATTRIBUTION);
  });
});

describe("review tasks the board files", () => {
  function reviewChildren(parentId: string): string[] {
    return db
      .query<{ id: string }, [string]>(
        "SELECT id FROM tasks WHERE parent_task_id = ? AND kind = 'review' ORDER BY rowid",
      )
      .all(parentId)
      .map((row) => row.id);
  }

  function completeForReview(tasks: TaskWriter): string {
    const parent = tasks.file(
      { prompt: "implement", created_by_kind: "human", created_by_id: "op", requires_review: true },
      { attribution: ROOT_ATTRIBUTION },
    ).task_id;
    const lease = tasks.lease({ task_id: parent, agent_id: "doer" });
    tasks.complete({
      task_id: parent,
      lease_id: lease.lease_id,
      result_summary: "implemented",
      result_artifacts: [{ type: "commit", ref: "abc123" }],
    });
    return parent;
  }

  test("the review task and its refile copy the parent's envelope with task cleared", () => {
    const tasks = new TaskWriter(db, { attributionEnabled: (): boolean => true });
    const parent = completeForReview(tasks);
    const [first] = reviewChildren(parent);
    if (first === undefined) throw new Error("expected a review task");
    expect(readTaskAttribution(db, first)).toEqual({ ...ROOT_ATTRIBUTION, task: null });

    const lease = tasks.lease({ task_id: first, agent_id: "reviewer-1" });
    tasks.fail({ task_id: first, lease_id: lease.lease_id, reason: "unclear" });
    const refiled = reviewChildren(parent).filter((id) => id !== first);
    expect(refiled).toHaveLength(1);
    expect(readTaskAttribution(db, refiled[0] ?? "")).toEqual({ ...ROOT_ATTRIBUTION, task: null });
  });

  test("with attribution off the board's review task stores nothing", () => {
    const tasks = new TaskWriter(db, { attributionEnabled: (): boolean => false });
    const parent = completeForReview(tasks);
    const [first] = reviewChildren(parent);
    if (first === undefined) throw new Error("expected a review task");
    expect(readTaskAttribution(db, first)).toBeNull();
  });
});
