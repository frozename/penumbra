import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { migrate } from "@src/db/migrations.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { HandoffEventBus } from "@src/events/handoff-events.js";
import {
  canonicalJson,
  capStartResponse,
  findStartKey,
  isStartKeyConflict,
  rebuildChainStartResponse,
  releaseTaskStartKey,
  START_RESPONSE_MAX_BYTES,
  type StartIdempotencyClaim,
  startRequestHash,
  storeStartResponse,
  withoutStartKeyColumns,
} from "@src/idempotency/index.js";
import { TaskEventBus } from "@src/tasks/event-bus.js";
import { TaskWriter } from "@src/tasks/writer.js";
import { HandoffWriter } from "@src/writers/handoff.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // already loaded by a sibling test file
  }
}

const CLAIM: StartIdempotencyClaim = {
  key: "key-0123456789abcdef",
  request_hash: "a".repeat(64),
};

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
});

function createApproved(
  writer: HandoffWriter,
  handoff_id: string,
  idempotency: StartIdempotencyClaim | null,
): void {
  writer.createApproved({
    handoff_id,
    ts: "2026-12-01T00:00:00.000Z",
    project_id: null,
    conversation_id: `conv-${handoff_id}`,
    from: "user",
    to: "executor",
    to_role: null,
    message: "m",
    triggered_by_event_id: `e-${handoff_id}`,
    resolved_by: "chain-start",
    resolved_at: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: true,
    parent_handoff_id: null,
    branch_name: `feat/${handoff_id}`,
    idempotency,
  });
}

function fileTask(writer: TaskWriter, idempotency?: StartIdempotencyClaim | null): string {
  return writer.file(
    { prompt: "p", created_by_kind: "human", created_by_id: "op" },
    idempotency === undefined ? {} : { idempotency },
  ).task_id;
}

function count(sql: string): number {
  return db.query<{ n: number }, []>(sql).get()?.n ?? 0;
}

describe("request hash", () => {
  test("canonical JSON sorts object keys at every depth and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalJson([2, 1])).toBe("[2,1]");
    expect(canonicalJson("s")).toBe('"s"');
  });

  test("the hash ignores key order but not values, keys or the route", () => {
    const body = { initial_agent: "executor", message: "m", attribution: { v: 1, session: "s" } };
    const reordered = {
      attribution: { session: "s", v: 1 },
      message: "m",
      initial_agent: "executor",
    };
    const hash = startRequestHash("chains.start", body);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(startRequestHash("chains.start", reordered)).toBe(hash);
    expect(startRequestHash("chains.start", { ...body, message: "other" })).not.toBe(hash);
    expect(startRequestHash("chains.start", { ...body, extra: true })).not.toBe(hash);
    expect(startRequestHash("tasks.file", body)).not.toBe(hash);
    expect(startRequestHash("maestro.sessions.adhoc", body)).not.toBe(
      startRequestHash("tasks.file", body),
    );
    expect(startRequestHash("conversations.turns", body)).not.toBe(hash);
    expect(startRequestHash("reviews", body)).not.toBe(hash);
  });
});

describe("handoff keys", () => {
  test("createApproved stores the claim and findStartKey reads it back", () => {
    const writer = new HandoffWriter({ db });
    createApproved(writer, "h1", CLAIM);
    createApproved(writer, "h2", null);
    expect(findStartKey(db, "chain_start", CLAIM.key)).toEqual({
      namespace: "chain_start",
      id: "h1",
      request_hash: CLAIM.request_hash,
      response_json: null,
    });
    expect(findStartKey(db, "chain_start", "key-ffffffffffffffff")).toBeNull();
    expect(findStartKey(db, "task_file", CLAIM.key)).toBeNull();
  });

  test("a duplicate key fails the insert before the row is emitted", () => {
    const events = new HandoffEventBus();
    const emitted: string[] = [];
    events.subscribe((row) => emitted.push(row.handoff_id));
    const writer = new HandoffWriter({ db, events });
    createApproved(writer, "h1", CLAIM);
    let thrown: unknown;
    try {
      createApproved(writer, "h2", { ...CLAIM, request_hash: "b".repeat(64) });
    } catch (err) {
      thrown = err;
    }
    expect(isStartKeyConflict(thrown)).toBe(true);
    expect(isStartKeyConflict(new Error("UNIQUE constraint failed: handoffs.handoff_id"))).toBe(
      false,
    );
    expect(emitted).toEqual(["h1"]);
    expect(count("SELECT COUNT(*) AS n FROM handoffs")).toBe(1);
  });

  test("storeStartResponse keeps the response for the keyed row only", () => {
    const writer = new HandoffWriter({ db });
    createApproved(writer, "h1", CLAIM);
    const response = { conversation_id: "conv-h1", handoff_id: "h1", branch_name: "feat/h1" };
    storeStartResponse(db, "h1", { ...CLAIM, key: "key-ffffffffffffffff" }, response);
    expect(findStartKey(db, "chain_start", CLAIM.key)).toMatchObject({ response_json: null });
    storeStartResponse(db, "h1", CLAIM, response);
    expect(findStartKey(db, "chain_start", CLAIM.key)).toMatchObject({
      response_json: JSON.stringify(response),
    });
  });

  test("a response over 8 KiB is stored without its unbounded fields", () => {
    const core = { conversation_id: "c", handoff_id: "h", branch_name: "b", lane_id: "l" };
    const small = { ...core, recalled_memories: [{ id: "m", title: "t", obs_type: "o" }] };
    expect(capStartResponse(small)).toBe(JSON.stringify(small));
    const huge = {
      ...core,
      recalled_memories: [{ id: "m", title: "t".repeat(START_RESPONSE_MAX_BYTES), obs_type: "o" }],
    };
    expect(capStartResponse(huge)).toBe(JSON.stringify(core));
    const hugeId = { conversation_id: "c".repeat(START_RESPONSE_MAX_BYTES), handoff_id: "h" };
    expect(capStartResponse(hugeId)).toBeNull();
  });

  test("rebuildChainStartResponse answers from the row when no response was stored", () => {
    const writer = new HandoffWriter({ db });
    createApproved(writer, "h1", CLAIM);
    expect(rebuildChainStartResponse(db, "h1")).toEqual({
      conversation_id: "conv-h1",
      handoff_id: "h1",
      branch_name: "feat/h1",
    });
    expect(rebuildChainStartResponse(db, "missing")).toBeNull();
  });

  test("the key lookup is served by the unique partial index", () => {
    const plan = (sql: string): string =>
      db
        .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(CLAIM.key)
        .map((row) => row.detail)
        .join("\n");
    expect(plan("SELECT handoff_id FROM handoffs WHERE idempotency_key = ?")).toContain(
      "USING INDEX handoffs_idempotency_key",
    );
    expect(plan("SELECT id FROM tasks WHERE idempotency_key = ?")).toContain(
      "USING INDEX tasks_idempotency_key",
    );
  });

  test("withoutStartKeyColumns drops the raw columns from a presented row", () => {
    expect(
      withoutStartKeyColumns({
        handoff_id: "h",
        idempotency_key: "k",
        idempotency_request_hash: "x",
        idempotency_response_json: "{}",
      }),
    ).toEqual({ handoff_id: "h" });
    expect(withoutStartKeyColumns({ handoff_id: "h" })).toEqual({ handoff_id: "h" });
  });
});

describe("task keys", () => {
  test("TaskWriter.file stores the claim inside the filing transaction", () => {
    const writer = new TaskWriter(db, { now: (): number => 1 });
    const taskId = fileTask(writer, CLAIM);
    const plain = fileTask(writer);
    expect(findStartKey(db, "task_file", CLAIM.key)).toEqual({
      namespace: "task_file",
      id: taskId,
      request_hash: CLAIM.request_hash,
    });
    expect(
      db
        .query<
          { k: string | null },
          [string]
        >("SELECT idempotency_key AS k FROM tasks WHERE id = ?")
        .get(plain)?.k,
    ).toBeNull();
  });

  test("a duplicate key rolls the filing back and publishes nothing", () => {
    const bus = new TaskEventBus();
    const published: string[] = [];
    bus.subscribe((event) => {
      published.push(event.task_id);
      return false;
    });
    const writer = new TaskWriter(db, { now: (): number => 1, bus });
    const first = fileTask(writer, CLAIM);
    let thrown: unknown;
    try {
      fileTask(writer, CLAIM);
    } catch (err) {
      thrown = err;
    }
    expect(isStartKeyConflict(thrown)).toBe(true);
    expect(count("SELECT COUNT(*) AS n FROM tasks")).toBe(1);
    expect(new Set(published)).toEqual(new Set([first]));
  });

  test("releaseTaskStartKey frees a key only for the matching request", () => {
    const writer = new TaskWriter(db, { now: (): number => 1 });
    fileTask(writer, CLAIM);
    releaseTaskStartKey(db, { ...CLAIM, request_hash: "b".repeat(64) });
    expect(findStartKey(db, "task_file", CLAIM.key)).not.toBeNull();
    releaseTaskStartKey(db, CLAIM);
    expect(findStartKey(db, "task_file", CLAIM.key)).toBeNull();
    expect(count("SELECT COUNT(*) AS n FROM tasks")).toBe(1);
  });
});
