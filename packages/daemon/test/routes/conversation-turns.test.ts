import { ConversationTurnResponseSchema, type HandoffContinuation } from "@penumbra/api-contract";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";

import { probeBranch } from "@src/routes/chains-branch-precheck.js";
import { chainStartFromInput } from "@src/routes/chains.js";
import { continuationsFor } from "@src/routes/conversation-continuation.js";
import { createDispatchEventsRetentionWorker } from "@src/workers/dispatch-events-retention.js";

import {
  type AttributionDaemon,
  MAESTRO_AGENT,
  startAttributionDaemon,
} from "../helpers/attribution-daemon.js";

const ON = { PENUMBRA_CHAIN_CONTINUE_ENABLED: "1" };
const KEY = "turn-5d2c9a7e41b04f8e";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function open(env: Record<string, string> = ON): AttributionDaemon {
  daemon = startAttributionDaemon({ flag: false, env });
  return daemon;
}

async function startPrior(
  d: AttributionDaemon,
): Promise<{ conversation_id: string; handoff_id: string }> {
  const res = await d.call("POST", "/chains/start", {
    initial_agent: MAESTRO_AGENT,
    message: "Add the index.",
    task_class: "STANDARD",
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { conversation_id: string; handoff_id: string };
}

function finish(
  d: AttributionDaemon,
  handoffId: string,
  opts: {
    workerId?: string;
    session?: { session_id: string; load_session?: boolean; posted_by?: string };
  } = {},
): void {
  const workerId = opts.workerId ?? "w-1";
  d.services.db
    .query("UPDATE handoffs SET status = 'completed', worker_id = ? WHERE handoff_id = ?")
    .run(workerId, handoffId);
  if (opts.session === undefined) return;
  const { posted_by, ...meta } = opts.session;
  d.services.dispatchEventLog.record({
    handoff_id: handoffId,
    worker_id: posted_by ?? workerId,
    source: "worker",
    kind: "acp.session.start",
    ts: "2026-12-01T12:00:00.000Z",
    meta: { adapter: "stdio-acp", ...meta },
  });
}

async function turn(
  d: AttributionDaemon,
  conversationId: string,
  body: unknown,
  opts: { bearer?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await d.call(
    "POST",
    `/conversations/${encodeURIComponent(conversationId)}/turns`,
    body,
    opts.bearer,
    opts.headers,
  );
  const text = await res.text();
  let parsed: Record<string, unknown> = { text };
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}

function handoffCount(d: AttributionDaemon, conversationId: string): number {
  return (
    d.services.db
      .query<
        { n: number },
        [string]
      >("SELECT COUNT(*) AS n FROM handoffs WHERE conversation_id = ?")
      .get(conversationId)?.n ?? 0
  );
}

function errorCode(body: Record<string, unknown>): unknown {
  return (body.error as { code?: unknown } | undefined)?.code;
}

describe("POST /conversations/:id/turns", () => {
  test("answers 404 like an unknown route while PENUMBRA_CHAIN_CONTINUE_ENABLED is off", async () => {
    const d = open({});
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    const res = await turn(d, prior.conversation_id, { message: "Now the tests." });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ text: "not found" });
    expect(handoffCount(d, prior.conversation_id)).toBe(1);
  });

  test("refuses an unknown conversation, an invalid body and a worker credential", async () => {
    const d = open();
    expect(errorCode((await turn(d, "conv-missing", { message: "m" })).body)).toBe("not_found");
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    for (const body of [
      { message: "" },
      { message: "m", initial_agent: "other" },
      { resume: "x" },
    ]) {
      const res = await turn(d, prior.conversation_id, body);
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe("validation_error");
    }
    const bearer = await d.workerToken("w-turn");
    const res = await turn(d, prior.conversation_id, { message: "m" }, { bearer });
    expect(res.status).toBe(403);
    expect(errorCode(res.body)).toBe("shared_token_required");
    expect(handoffCount(d, prior.conversation_id)).toBe(1);
  });

  test("refuses a conversation with a handoff in flight", async () => {
    const d = open();
    const prior = await startPrior(d);
    const res = await turn(d, prior.conversation_id, { message: "Now the tests." });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "conversation_active",
      active_handoff_id: prior.handoff_id,
    });
  });

  test("refuses a conversation that belongs to a workflow dispatch", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    d.services.db
      .query("UPDATE handoffs SET dispatch_kind = 'workflow' WHERE handoff_id = ?")
      .run(prior.handoff_id);
    const res = await turn(d, prior.conversation_id, { message: "Now the tests." });
    expect(res.status).toBe(409);
    expect(errorCode(res.body)).toBe("conversation_not_continuable");
  });

  test("plans a resume when the prior session supports session/load and presents it on the row", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id, { session: { session_id: "sess-1", load_session: true } });
    const priorRow = d.services.handoffReader.get(prior.handoff_id);

    const res = await turn(d, prior.conversation_id, { message: "Now the tests." });
    expect(res.status).toBe(201);
    const body = ConversationTurnResponseSchema.parse(res.body);
    expect(body.conversation_id).toBe(prior.conversation_id);
    expect(body.continuation).toEqual({
      continues_handoff_id: prior.handoff_id,
      resume: "prefer",
      planned: "resume",
      agent_session_id: "sess-1",
      reason: null,
      branch_base: priorRow?.branch_name ?? null,
    });

    const row = d.services.handoffReader.get(body.handoff_id);
    expect(row?.to_agent).toBe(MAESTRO_AGENT);
    expect(row?.message).toContain("Now the tests.");
    expect(row?.branch_base).toBe(priorRow?.branch_name ?? null);

    const expected = {
      v: 1,
      continues_handoff_id: prior.handoff_id,
      resume: "prefer",
      agent: MAESTRO_AGENT,
      agent_session_id: "sess-1",
      planned: "resume",
      reason: null,
    };
    const single = (await (await d.call("GET", `/handoffs/${body.handoff_id}`)).json()) as {
      handoff: Record<string, unknown>;
    };
    expect(single.handoff.continuation).toEqual(expected);
    const list = (await (
      await d.call(
        "GET",
        `/handoffs?status=approved,completed&conversation_id=${prior.conversation_id}`,
      )
    ).json()) as { handoffs: Record<string, unknown>[] };
    const byId = new Map(list.handoffs.map((h) => [h.handoff_id, h]));
    expect(byId.get(body.handoff_id)?.continuation).toEqual(expected);
    expect(byId.get(prior.handoff_id)?.continuation).toBeUndefined();
  });

  test("plans a replay when the session cannot be loaded, and refuses it under require", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id, { session: { session_id: "sess-2", load_session: false } });

    const refused = await turn(d, prior.conversation_id, { message: "m", resume: "require" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: "resume_unsupported",
      reason: "agent_without_session_load",
    });
    expect(handoffCount(d, prior.conversation_id)).toBe(1);

    const res = await turn(d, prior.conversation_id, { message: "m" });
    expect(res.status).toBe(201);
    expect(ConversationTurnResponseSchema.parse(res.body).continuation).toMatchObject({
      planned: "replay",
      agent_session_id: null,
      reason: "agent_without_session_load",
    });
  });

  test("a plan made for another seat than routing picks is re-planned for the routed seat", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    const plan: HandoffContinuation = {
      v: 1,
      continues_handoff_id: prior.handoff_id,
      resume: "prefer",
      agent: "seat-gone",
      agent_session_id: "sess-1",
      planned: "resume",
      reason: null,
    };
    const start = (continuation: HandoffContinuation): Promise<Response> =>
      chainStartFromInput({ initial_agent: MAESTRO_AGENT, message: "m" }, d.services, {
        continuation,
      });

    const res = await start(plan);
    expect(res.status).toBe(200);
    const { handoff_id } = (await res.json()) as { handoff_id: string };
    expect(continuationsFor(d.services, [handoff_id]).get(handoff_id)).toEqual({
      ...plan,
      agent: MAESTRO_AGENT,
      agent_session_id: null,
      planned: "replay",
      reason: "agent_changed",
    });

    const before = d.services.db
      .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM handoffs")
      .get()?.n;
    const refused = await start({ ...plan, resume: "require" });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: unknown }).error).toMatchObject({
      code: "resume_unsupported",
      reason: "agent_changed",
    });
    expect(
      d.services.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM handoffs").get()?.n,
    ).toBe(before);
  });

  test("resume never replays even when a loadable session exists", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id, { session: { session_id: "sess-3", load_session: true } });
    const res = await turn(d, prior.conversation_id, { message: "m", resume: "never" });
    expect(res.status).toBe(201);
    expect(ConversationTurnResponseSchema.parse(res.body).continuation).toMatchObject({
      resume: "never",
      planned: "replay",
      agent_session_id: null,
      reason: "resume_not_requested",
    });
  });

  test("ignores a session start that the holding worker did not post", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id, {
      workerId: "w-holder",
      session: { session_id: "sess-spoof", load_session: true, posted_by: "w-other" },
    });
    const res = await turn(d, prior.conversation_id, { message: "m" });
    expect(res.status).toBe(201);
    expect(ConversationTurnResponseSchema.parse(res.body).continuation).toMatchObject({
      planned: "replay",
      agent_session_id: null,
      reason: "no_agent_session",
    });
  });

  test("a second follow-up waits for the first turn to finish", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    const [a, b] = await Promise.all([
      turn(d, prior.conversation_id, { message: "first follow-up" }),
      turn(d, prior.conversation_id, { message: "second follow-up" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(handoffCount(d, prior.conversation_id)).toBe(2);
  });

  test("an Idempotency-Key replays the turn instead of starting another", async () => {
    const d = open({ ...ON, PENUMBRA_START_IDEMPOTENCY: "on" });
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    const headers = { "Idempotency-Key": KEY };
    const first = await turn(d, prior.conversation_id, { message: "m" }, { headers });
    expect(first.status).toBe(201);
    const again = await turn(d, prior.conversation_id, { message: "m" }, { headers });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      handoff_id: first.body.handoff_id,
      continuation: first.body.continuation,
      idempotent: true,
    });
    const other = await turn(d, prior.conversation_id, { message: "other" }, { headers });
    expect(errorCode(other.body)).toBe("idempotency_key_reuse");
    expect(handoffCount(d, prior.conversation_id)).toBe(2);
  });

  test("a rebuilt replay keeps its continuation once dispatch-events retention has passed the turn", async () => {
    const d = open({ ...ON, PENUMBRA_START_IDEMPOTENCY: "on" });
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    const headers = { "Idempotency-Key": KEY };
    const first = await turn(d, prior.conversation_id, { message: "m" }, { headers });
    expect(first.status).toBe(201);
    const handoffId = first.body.handoff_id as string;
    // The daemon stopped after the chain start committed and before it stored
    // the response, and the retry comes after the retention window.
    d.services.db
      .query("UPDATE handoffs SET idempotency_response_json = NULL WHERE handoff_id = ?")
      .run(handoffId);
    const aged = new Date(d.services.clock().getTime() - 40 * 24 * 60 * 60 * 1000).toISOString();
    d.services.db.query("UPDATE dispatch_events SET ts = ?").run(aged);
    await createDispatchEventsRetentionWorker({ services: d.services, retentionDays: 1 }).tick();
    const warn = spyOn(d.services.log, "warn");
    try {
      const again = await turn(d, prior.conversation_id, { message: "m" }, { headers });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ handoff_id: handoffId, idempotent: true });
      expect(again.body.continuation).toEqual(first.body.continuation);
      expect(warn.mock.calls.map(([fields]) => fields)).not.toContainEqual(
        expect.objectContaining({ event: "start_idempotency.replay_without_continuation" }),
      );
    } finally {
      warn.mockRestore();
    }
    expect(handoffCount(d, prior.conversation_id)).toBe(2);
  });

  // A row whose dispatch.continuation event was pruned before the event was
  // exempt from retention has no plan left to rebuild.
  test("a rebuilt replay whose continuation event is gone answers without one and logs it", async () => {
    const d = open({ ...ON, PENUMBRA_START_IDEMPOTENCY: "on" });
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    const headers = { "Idempotency-Key": KEY };
    const first = await turn(d, prior.conversation_id, { message: "m" }, { headers });
    expect(first.status).toBe(201);
    const handoffId = first.body.handoff_id as string;
    d.services.db
      .query("UPDATE handoffs SET idempotency_response_json = NULL WHERE handoff_id = ?")
      .run(handoffId);
    d.services.db
      .query("DELETE FROM dispatch_events WHERE handoff_id = ? AND kind = 'dispatch.continuation'")
      .run(handoffId);
    const warn = spyOn(d.services.log, "warn");
    try {
      const again = await turn(d, prior.conversation_id, { message: "m" }, { headers });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ handoff_id: handoffId, idempotent: true });
      expect(again.body.continuation).toBeUndefined();
      expect(warn.mock.calls.map(([fields]) => fields)).toContainEqual({
        event: "start_idempotency.replay_without_continuation",
        handoff_id: handoffId,
      });
    } finally {
      warn.mockRestore();
    }
    expect(handoffCount(d, prior.conversation_id)).toBe(2);
  });

  test("shadow mode does not log a missing continuation for a replay it never sends", async () => {
    const d = open({ ...ON, PENUMBRA_START_IDEMPOTENCY: "shadow" });
    const prior = await startPrior(d);
    finish(d, prior.handoff_id);
    const headers = { "Idempotency-Key": KEY };
    const first = await turn(d, prior.conversation_id, { message: "m" }, { headers });
    expect(first.status).toBe(201);
    const handoffId = first.body.handoff_id as string;
    finish(d, handoffId);
    d.services.db
      .query("UPDATE handoffs SET idempotency_response_json = NULL WHERE handoff_id = ?")
      .run(handoffId);
    d.services.db
      .query("DELETE FROM dispatch_events WHERE handoff_id = ? AND kind = 'dispatch.continuation'")
      .run(handoffId);
    const warn = spyOn(d.services.log, "warn");
    try {
      const again = await turn(d, prior.conversation_id, { message: "m" }, { headers });
      expect(again.status).toBe(201);
      expect(again.body.handoff_id).not.toBe(handoffId);
      expect(warn.mock.calls.map(([fields]) => fields)).not.toContainEqual(
        expect.objectContaining({ event: "start_idempotency.replay_without_continuation" }),
      );
    } finally {
      warn.mockRestore();
    }
    const shadow = d.services.db
      .query<
        { meta_json: string },
        [string]
      >("SELECT meta_json FROM dispatch_events WHERE handoff_id = ? AND kind = 'start.idempotency_shadow'")
      .get(handoffId);
    expect(JSON.parse(shadow?.meta_json ?? "null")).toMatchObject({ decision: "replay" });
    expect(handoffCount(d, prior.conversation_id)).toBe(3);
  });

  test("an Idempotency-Key used on another conversation is a reuse, not a replay", async () => {
    const d = open({ ...ON, PENUMBRA_START_IDEMPOTENCY: "on" });
    const a = await startPrior(d);
    finish(d, a.handoff_id);
    const b = await startPrior(d);
    finish(d, b.handoff_id);
    const headers = { "Idempotency-Key": KEY };
    expect((await turn(d, a.conversation_id, { message: "go on" }, { headers })).status).toBe(201);
    const onB = await turn(d, b.conversation_id, { message: "go on" }, { headers });
    expect(onB.status).toBe(409);
    expect(errorCode(onB.body)).toBe("idempotency_key_reuse");
    expect(handoffCount(d, b.conversation_id)).toBe(1);
  });

  describe("when the prior turn's branch is gone", () => {
    async function goneBranch(
      d: AttributionDaemon,
      opts: { started: boolean },
    ): Promise<{ conversation_id: string; handoff_id: string; branch: string }> {
      const repo = d.services.worktreeManager.mainRepoDir;
      expect(spawnSync("git", ["-C", repo, "init", "-q"]).status).toBe(0);
      const prior = await startPrior(d);
      finish(d, prior.handoff_id);
      if (opts.started) {
        d.services.db
          .query("UPDATE handoffs SET last_dispatch_started_at = ? WHERE handoff_id = ?")
          .run("2026-12-01T11:00:00.000Z", prior.handoff_id);
      }
      const branch = d.services.handoffReader.get(prior.handoff_id)?.branch_name ?? "";
      expect(branch).not.toBe("");
      return { ...prior, branch };
    }

    function expectDefaultBase(d: AttributionDaemon, res: { status: number; body: unknown }): void {
      expect(res.status).toBe(201);
      const body = ConversationTurnResponseSchema.parse(res.body);
      expect(body.continuation.branch_base).toBeNull();
      expect(d.services.handoffReader.get(body.handoff_id)?.branch_base ?? null).toBeNull();
    }

    test("refuses the turn when the work never landed", async () => {
      const d = open();
      const prior = await goneBranch(d, { started: true });
      const res = await turn(d, prior.conversation_id, { message: "m" });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: "prior_branch_missing",
        continues_handoff_id: prior.handoff_id,
        branch_name: prior.branch,
      });
      expect(handoffCount(d, prior.conversation_id)).toBe(1);
    });

    test("cuts the new worktree from the default base once the branch was landed", async () => {
      const d = open();
      const prior = await goneBranch(d, { started: true });
      d.services.db
        .query(
          `INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, session_id,
             event_type, lane, payload_json)
           VALUES ('evt-landed', ?1, ?1, 'mcp', 'penumbra', 'm', ?2, 'dispatch.landed', 'local', ?3)`,
        )
        .run(
          "2026-12-01T11:30:00.000Z",
          prior.conversation_id,
          JSON.stringify({ handoff_id: prior.handoff_id, branch: prior.branch }),
        );
      expectDefaultBase(d, await turn(d, prior.conversation_id, { message: "m" }));
    });

    test("cuts the new worktree from the default base once worktree-gc reaped it as landed", async () => {
      const d = open();
      const prior = await goneBranch(d, { started: true });
      d.services.dispatchEventLog.record({
        handoff_id: prior.handoff_id,
        source: "daemon",
        kind: "worktree.gc",
        ts: "2026-12-01T11:30:00.000Z",
        meta: { branch_name: prior.branch, branch_deleted: true, land_status: "landed" },
      });
      expectDefaultBase(d, await turn(d, prior.conversation_id, { message: "m" }));
    });

    test("cuts the new worktree from the default base when the prior turn never started", async () => {
      const d = open();
      const prior = await goneBranch(d, { started: false });
      expectDefaultBase(d, await turn(d, prior.conversation_id, { message: "m" }));
    });
  });

  test("the continuation event cannot be posted, and session starts bind to the holder", async () => {
    const d = open();
    const prior = await startPrior(d);
    finish(d, prior.handoff_id, { workerId: "w-holder" });
    const holder = await d.workerToken("w-holder");
    const other = await d.workerToken("w-other");
    const event = (kind: string, workerId: string): Record<string, unknown> => ({
      handoff_id: prior.handoff_id,
      worker_id: workerId,
      source: "worker",
      kind,
      ts: "2026-12-01T12:00:01.000Z",
      meta: { session_id: `s-${kind}-${workerId}` },
    });
    const post = (
      bearer: string | undefined,
      events: Record<string, unknown>[],
    ): Promise<Response> => d.call("POST", "/dispatch/events", { events }, bearer);
    const recorded = (kind: string): unknown[] =>
      d.services.db
        .query<{ meta_json: string }, [string, string]>(
          "SELECT meta_json FROM dispatch_events WHERE handoff_id = ? AND kind = ? ORDER BY id",
        )
        .all(prior.handoff_id, kind)
        .map((row) => (JSON.parse(row.meta_json) as { session_id: unknown }).session_id);

    const continuation = await post(undefined, [event("dispatch.continuation", "w-holder")]);
    expect(continuation.status).toBe(403);
    expect(((await continuation.json()) as Record<string, unknown>).error).toMatchObject({
      code: "continuation_event_forbidden",
    });

    const spoofed = await post(other, [
      event("agent.thought", "w-other"),
      event("acp.session.start", "w-holder"),
      event("acp.session.start", "w-other"),
    ]);
    expect(spoofed.status).toBe(200);
    expect(await spoofed.json()).toEqual({
      recorded: 1,
      refused: [
        { index: 1, code: "session_event_forbidden" },
        { index: 2, code: "session_event_forbidden" },
      ],
    });
    expect(recorded("agent.thought")).toEqual(["s-agent.thought-w-other"]);
    expect(recorded("acp.session.start")).toEqual([]);

    expect((await post(holder, [event("acp.session.start", "w-holder")])).status).toBe(200);
    expect((await post(undefined, [event("acp.session.start", "w-any")])).status).toBe(200);
    expect(recorded("acp.session.start")).toEqual([
      "s-acp.session.start-w-holder",
      "s-acp.session.start-w-any",
    ]);
  });
});

describe("probeBranch", () => {
  const fail = (code: unknown) => (): Promise<unknown> =>
    Promise.reject(Object.assign(new Error("git"), { code }));

  test("only git's missing-ref exit counts as absent", async () => {
    expect(await probeBranch("/repo", "b", () => Promise.resolve())).toBe("present");
    expect(await probeBranch("/repo", "b", fail(1))).toBe("absent");
    expect(await probeBranch("/repo", "b", fail(128))).toBe("unknown");
    expect(await probeBranch("/repo", "b", fail("ENOENT"))).toBe("unknown");
    expect(await probeBranch(undefined, "b", () => Promise.resolve())).toBe("unknown");
  });
});
