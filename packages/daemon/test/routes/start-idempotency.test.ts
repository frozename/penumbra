import { TaskWriter } from "@penumbra/core";
import { findStartKey, type StartIdempotencyClaim } from "@penumbra/core/idempotency";
import { afterEach, expect, test } from "bun:test";

import { startIdempotently } from "@src/routes/start-idempotency.js";

import { type AttributionDaemon, startAttributionDaemon } from "../helpers/attribution-daemon.js";

const KEY = "key-backstop-0000001";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function open(): AttributionDaemon {
  daemon = startAttributionDaemon({ flag: false, env: { PENUMBRA_START_IDEMPOTENCY: "on" } });
  return daemon;
}

function keyed(): Request {
  return new Request("http://x/chains/start", {
    method: "POST",
    headers: { "Idempotency-Key": KEY },
  });
}

function insertKeyedHandoff(
  d: AttributionDaemon,
  handoffId: string,
  claim: StartIdempotencyClaim,
): void {
  d.services.handoffWriter.createApproved({
    handoff_id: handoffId,
    ts: "2026-12-01T12:00:00.000Z",
    project_id: null,
    conversation_id: `conv-${handoffId}`,
    from: "user",
    to: "planner",
    to_role: null,
    message: "m",
    triggered_by_event_id: `e-${handoffId}`,
    resolved_by: "chain-start",
    resolved_at: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: false,
    parent_handoff_id: null,
    idempotency: claim,
  });
}

test("a duplicate that loses on the unique index answers from the winner's row", async () => {
  const d = open();
  const body = { initial_agent: "planner", message: "m" };
  const res = await startIdempotently(keyed(), d.services, "chains.start", body, (claim) => {
    if (claim === null) throw new Error("expected a claim");
    // Another start with the same key and body lands between this request's
    // lookup and its insert.
    insertKeyedHandoff(d, "h-winner", claim);
    insertKeyedHandoff(d, "h-loser", claim);
    return Promise.resolve(Response.json({ handoff_id: "h-loser" }));
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    conversation_id: "conv-h-winner",
    handoff_id: "h-winner",
    branch_name: null,
    idempotent: true,
  });
  const ids = d.services.db
    .query<{ handoff_id: string }, []>("SELECT handoff_id FROM handoffs")
    .all()
    .map((row) => row.handoff_id);
  expect(ids).toEqual(["h-winner"]);
});

test("a loser whose winner used a different body answers 409", async () => {
  const d = open();
  const res = await startIdempotently(keyed(), d.services, "chains.start", { a: 1 }, (claim) => {
    if (claim === null) throw new Error("expected a claim");
    insertKeyedHandoff(d, "h-winner", { ...claim, request_hash: "f".repeat(64) });
    insertKeyedHandoff(d, "h-loser", claim);
    return Promise.resolve(Response.json({}));
  });
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
    "idempotency_key_reuse",
  );
});

test("an error other than a key conflict propagates and stores nothing", async () => {
  const d = open();
  const run = startIdempotently(keyed(), d.services, "chains.start", {}, () =>
    Promise.reject(new Error("boom")),
  );
  let thrown: unknown;
  try {
    await run;
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toEqual(new Error("boom"));
  expect(findStartKey(d.services.db, "chain_start", KEY)).toBeNull();
});

test("a refused ad-hoc start releases the key its filed task took", async () => {
  const d = open();
  let taskId = "";
  const res = await startIdempotently(
    new Request("http://x/maestro/sessions/adhoc", {
      method: "POST",
      headers: { "Idempotency-Key": KEY },
    }),
    d.services,
    "maestro.sessions.adhoc",
    { message: "m" },
    (claim) => {
      taskId = new TaskWriter(d.services.db, { now: (): number => 1 }).file(
        { prompt: "p", created_by_kind: "human", created_by_id: "op" },
        { idempotency: claim },
      ).task_id;
      expect(findStartKey(d.services.db, "task_file", KEY)?.id).toBe(taskId);
      return Promise.resolve(
        Response.json({ error: { code: "orchestrate_failed" } }, { status: 502 }),
      );
    },
  );
  expect(res.status).toBe(502);
  expect(taskId).not.toBe("");
  expect(findStartKey(d.services.db, "task_file", KEY)).toBeNull();
});
