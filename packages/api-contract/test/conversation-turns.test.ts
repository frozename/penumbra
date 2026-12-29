import {
  type AcpSessionContinueEventMeta,
  AcpSessionContinueEventMetaSchema,
  API_CONTRACT_VERSION,
  ConversationTurnRequestSchema,
  ConversationTurnResponseSchema,
  DispatchEventKindSchema,
  HandoffContinuationSchema,
  HandoffRowSchema,
  HealthResponseSchema,
} from "@penumbra/api-contract";
import { describe, expect, test } from "bun:test";

const CONTINUATION = {
  v: 1,
  continues_handoff_id: "h-prior",
  resume: "prefer",
  agent: "acp-seat-a",
  agent_session_id: "sess-1",
  planned: "resume",
  reason: null,
} as const;

describe("ConversationTurnRequestSchema", () => {
  test("defaults resume to prefer and accepts the three resume modes", () => {
    expect(ConversationTurnRequestSchema.parse({ message: "Now add tests." }).resume).toBe(
      "prefer",
    );
    for (const resume of ["require", "prefer", "never"] as const) {
      expect(ConversationTurnRequestSchema.parse({ message: "m", resume }).resume).toBe(resume);
    }
  });

  test("rejects an empty or blank message, unknown keys and an unknown resume mode", () => {
    for (const body of [
      {},
      { message: "" },
      { message: "   " },
      { message: "m", resume: "always" },
      { message: "m", initial_agent: "other" },
      { message: "m", conversation_id: "c2" },
    ]) {
      expect(ConversationTurnRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  test("caps the message at 100000 characters", () => {
    expect(ConversationTurnRequestSchema.safeParse({ message: "x".repeat(100_000) }).success).toBe(
      true,
    );
    expect(ConversationTurnRequestSchema.safeParse({ message: "x".repeat(100_001) }).success).toBe(
      false,
    );
  });
});

describe("HandoffContinuationSchema", () => {
  test("accepts a resume plan and a replay plan with a reason", () => {
    expect(HandoffContinuationSchema.safeParse(CONTINUATION).success).toBe(true);
    expect(
      HandoffContinuationSchema.safeParse({
        ...CONTINUATION,
        agent_session_id: null,
        planned: "replay",
        reason: "no_agent_session",
      }).success,
    ).toBe(true);
  });

  test("rejects an unknown plan, an unknown reason, an oversized session id and extra keys", () => {
    expect(HandoffContinuationSchema.safeParse({ ...CONTINUATION, planned: "fresh" }).success).toBe(
      false,
    );
    expect(
      HandoffContinuationSchema.safeParse({ ...CONTINUATION, reason: "because" }).success,
    ).toBe(false);
    expect(
      HandoffContinuationSchema.safeParse({ ...CONTINUATION, agent_session_id: "s".repeat(513) })
        .success,
    ).toBe(false);
    expect(
      HandoffContinuationSchema.safeParse({
        ...CONTINUATION,
        replay: { turns: [], omitted_turns: 0 },
      }).success,
    ).toBe(false);
  });

  test("handoff rows may carry a continuation", () => {
    const row = {
      handoff_id: "h2",
      ts: "2026-12-01T12:00:00.000Z",
      project_id: null,
      conversation_id: "c1",
      from_agent: "user",
      to_agent: "acp-seat-a",
      to_role: null,
      message: "Now add tests.",
      status: "approved",
      resolved_by: "chain-start",
      resolved_at: null,
      redirected_to: null,
      resolution_reason: null,
      triggered_by_event_id: null,
      chain_max_hops: null,
      chain_trust_mode: null,
      chain_task_type: null,
      use_worktree: 1,
      error_message: null,
      cancel_requested_at: null,
      worker_id: null,
      parent_handoff_id: null,
    };
    expect(HandoffRowSchema.parse({ ...row, continuation: CONTINUATION }).continuation).toEqual(
      CONTINUATION,
    );
    expect(HandoffRowSchema.parse(row).continuation).toBeUndefined();
  });
});

describe("conversation turn response and events", () => {
  test("the response is a chain start response with the continuation summary", () => {
    const parsed = ConversationTurnResponseSchema.parse({
      conversation_id: "c1",
      handoff_id: "h2",
      continuation: {
        continues_handoff_id: "h-prior",
        resume: "prefer",
        planned: "replay",
        agent_session_id: null,
        reason: "agent_without_session_load",
        branch_base: "feat/index",
      },
    });
    expect(parsed.continuation.planned).toBe("replay");
    expect(
      ConversationTurnResponseSchema.safeParse({ conversation_id: "c1", handoff_id: "h2" }).success,
    ).toBe(false);
  });

  test("the carrier and the adapter outcome are dispatch event kinds", () => {
    expect(DispatchEventKindSchema.safeParse("dispatch.continuation").success).toBe(true);
    expect(DispatchEventKindSchema.safeParse("acp.session.continue").success).toBe(true);
    expect(
      AcpSessionContinueEventMetaSchema.safeParse({
        adapter: "stdio-acp",
        outcome: "resumed",
        continues_handoff_id: "h-prior",
        session_id: "sess-1",
      }).success,
    ).toBe(true);
    expect(
      AcpSessionContinueEventMetaSchema.safeParse({
        adapter: "stdio-acp",
        outcome: "fresh",
        continues_handoff_id: "h-prior",
      }).success,
    ).toBe(false);
  });

  test("a replayed outcome reports what it replayed, left out and scanned out", () => {
    const replayed: AcpSessionContinueEventMeta = {
      adapter: "cli",
      outcome: "replayed",
      continues_handoff_id: "h-prior",
      reason: "adapter_without_session_load",
      replayed_turns: 4,
      omitted_turns: 2,
      scanned_out_turns: 1,
    };
    expect(AcpSessionContinueEventMetaSchema.parse(replayed)).toEqual(replayed);
    expect(
      AcpSessionContinueEventMetaSchema.safeParse({ ...replayed, scanned_out_turns: -1 }).success,
    ).toBe(false);
    const unread: AcpSessionContinueEventMeta = {
      ...replayed,
      replayed_turns: 0,
      replay_unavailable: true,
    };
    expect(AcpSessionContinueEventMetaSchema.parse(unread)).toEqual(unread);
  });

  test("health features report whether follow-up turns are served", () => {
    expect(
      HealthResponseSchema.parse({ status: "ok", features: { chain_continue: true } }).features
        ?.chain_continue,
    ).toBe(true);
    expect(
      HealthResponseSchema.safeParse({ status: "ok", features: { chain_continue: "1" } }).success,
    ).toBe(false);
  });

  test("the contract version is at least 0.4.0, the version that added chain_continue", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 4).toBe(true);
  });
});
