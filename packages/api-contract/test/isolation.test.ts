import {
  ChainStartRequestSchema,
  DispatchEventKindSchema,
  DispatchEventSchema,
  HandoffRowSchema,
  IsolationRequirementEventMetaSchema,
  IsolationRequirementSchema,
  IsolationStateSchema,
  SandboxBlockedEventMetaSchema,
  SandboxRefusedEventMetaSchema,
} from "@penumbra/api-contract";
import { describe, expect, test } from "bun:test";

describe("#713 isolation contracts", () => {
  test("isolation_requirement accepts exactly none and t1_required", () => {
    expect(IsolationRequirementSchema.safeParse("none").success).toBe(true);
    expect(IsolationRequirementSchema.safeParse("t1_required").success).toBe(true);
    expect(IsolationRequirementSchema.safeParse("host_required").success).toBe(false);
    expect(IsolationRequirementSchema.safeParse(undefined).success).toBe(false);
  });

  test("isolation_state carries the two additive blocked markers", () => {
    expect(IsolationStateSchema.safeParse("blocked_isolation").success).toBe(true);
    expect(IsolationStateSchema.safeParse("blocked_isolation_timeout").success).toBe(true);
    expect(IsolationStateSchema.safeParse("failed").success).toBe(false);
  });

  test("chain start accepts an optional isolation_requirement and stays optional", () => {
    const base = { initial_agent: "executor", message: "run the suite" };
    expect(ChainStartRequestSchema.safeParse(base).success).toBe(true);
    expect(
      ChainStartRequestSchema.safeParse({ ...base, isolation_requirement: "t1_required" }).success,
    ).toBe(true);
    expect(
      ChainStartRequestSchema.safeParse({ ...base, isolation_requirement: "whatever" }).success,
    ).toBe(false);
  });

  test("handoff rows parse the additive requirement field", () => {
    const row = {
      handoff_id: "h-1",
      ts: "2026-12-16T00:00:00Z",
      project_id: null,
      conversation_id: "c-1",
      from_agent: "user",
      to_agent: "executor",
      to_role: null,
      message: "m",
      status: "dispatched",
      resolved_by: null,
      resolved_at: null,
      redirected_to: null,
      resolution_reason: null,
      triggered_by_event_id: null,
      chain_max_hops: null,
      chain_trust_mode: null,
      chain_task_type: null,
      use_worktree: null,
      error_message: null,
      cancel_requested_at: null,
      worker_id: null,
      parent_handoff_id: null,
    };
    const withoutIsolation = HandoffRowSchema.safeParse(row);
    expect(withoutIsolation.success).toBe(true);
    const withIsolation = HandoffRowSchema.safeParse({
      ...row,
      isolation_requirement: "t1_required",
    });
    expect(withIsolation.success).toBe(true);
    expect(
      HandoffRowSchema.safeParse({ ...row, isolation_requirement: "t2_required" }).success,
    ).toBe(false);
  });

  test("the dispatch-event kinds include the sandbox markers and the requirement carrier", () => {
    expect(DispatchEventKindSchema.safeParse("sandbox.refused").success).toBe(true);
    expect(DispatchEventKindSchema.safeParse("sandbox.blocked").success).toBe(true);
    expect(DispatchEventKindSchema.safeParse("dispatch.isolation_requirement").success).toBe(true);
    expect(DispatchEventKindSchema.safeParse("sandbox.fallback").success).toBe(false);
  });
});

describe("#713 event fixtures", () => {
  const refusedFixture = {
    handoff_id: "h-713",
    worker_id: "w-1",
    source: "worker",
    kind: "sandbox.refused",
    ts: "2026-12-16T00:00:00Z",
    meta: { reason: "defer:operator pause retry_after_ms=20000", retry_after_ms: 20_000 },
  };
  const blockedFixture = {
    handoff_id: "h-713",
    worker_id: "w-1",
    source: "worker",
    kind: "sandbox.blocked",
    ts: "2026-12-16T00:00:01Z",
    meta: { reason: "no_build_class_offered" },
  };

  test("a sandbox.refused event validates as a dispatch event and as its meta contract", () => {
    const event = DispatchEventSchema.safeParse(refusedFixture);
    expect(event.success).toBe(true);
    const meta = SandboxRefusedEventMetaSchema.safeParse(refusedFixture.meta);
    expect(meta.success).toBe(true);
    expect(SandboxRefusedEventMetaSchema.safeParse({ reason: "not_run" }).success).toBe(true);
    expect(SandboxRefusedEventMetaSchema.safeParse({ retry_after_ms: 5 }).success).toBe(false);
    expect(
      SandboxRefusedEventMetaSchema.safeParse({ reason: "x", retry_after_ms: -1 }).success,
    ).toBe(false);
  });

  test("the requirement carrier meta contract accepts exactly one requirement", () => {
    expect(
      IsolationRequirementEventMetaSchema.safeParse({ requirement: "t1_required" }).success,
    ).toBe(true);
    expect(IsolationRequirementEventMetaSchema.safeParse({ requirement: "none" }).success).toBe(
      true,
    );
    expect(IsolationRequirementEventMetaSchema.safeParse({}).success).toBe(false);
    expect(IsolationRequirementEventMetaSchema.safeParse({ requirement: "host" }).success).toBe(
      false,
    );
  });

  test("a sandbox.blocked event validates as a dispatch event and as its meta contract", () => {
    const event = DispatchEventSchema.safeParse(blockedFixture);
    expect(event.success).toBe(true);
    expect(SandboxBlockedEventMetaSchema.safeParse(blockedFixture.meta).success).toBe(true);
    expect(SandboxBlockedEventMetaSchema.safeParse({ reason: "" }).success).toBe(false);
    expect(
      SandboxBlockedEventMetaSchema.safeParse({
        reason: "remote_disabled",
        state: "blocked_isolation_timeout",
      }).success,
    ).toBe(true);
    expect(SandboxBlockedEventMetaSchema.safeParse({ reason: "x", state: "failed" }).success).toBe(
      false,
    );
  });
});
