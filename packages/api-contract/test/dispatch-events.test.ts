import { describe, expect, it } from "bun:test";

import {
  DispatchEventKindSchema,
  DispatchEventsListResponseSchema,
  DispatchEventsStreamQuerySchema,
} from "../src/dispatch-events.js";

const rowWithId = {
  id: 42,
  handoff_id: "h-1",
  worker_id: "w-1",
  source: "worker",
  kind: "claim",
  ts: "2026-06-12T12:00:00.000Z",
  meta: null,
};

describe("dispatch event contract", () => {
  it("accepts legacy worktree_setup events from old workers and rows", () => {
    const parsed = DispatchEventsListResponseSchema.safeParse({
      events: [
        {
          handoff_id: "h-legacy",
          worker_id: "w-1",
          source: "worker",
          kind: "dispatch.worktree_setup",
          ts: "2026-06-12T12:00:00.000Z",
          meta: null,
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it("accepts recorded agent heartbeat events", () => {
    const parsed = DispatchEventsListResponseSchema.safeParse({
      events: [
        {
          handoff_id: "h-heartbeat",
          worker_id: "w-1",
          source: "worker",
          kind: "agent.heartbeat",
          ts: "2026-06-12T12:00:00.000Z",
          meta: null,
        },
      ],
    });

    expect(parsed.success).toBe(true);
  });

  it("DispatchEventKindSchema accepts the non-git workspace lifecycle events", () => {
    for (const kind of [
      "dispatch.workspace_ready",
      "dispatch.workspace_failed",
      "dispatch.workspace_closed",
    ]) {
      expect(DispatchEventKindSchema.safeParse(kind).success).toBe(true);
    }
  });

  it("DispatchEventKindSchema accepts claim.reoffer and claim.provider_cap_refused", () => {
    expect(DispatchEventKindSchema.safeParse("claim.reoffer").success).toBe(true);
    expect(DispatchEventKindSchema.safeParse("claim.provider_cap_refused").success).toBe(true);
  });

  it("DispatchEventKindSchema accepts claim.seat_cap_refused (#257)", () => {
    expect(DispatchEventKindSchema.safeParse("claim.seat_cap_refused").success).toBe(true);
  });

  it("DispatchEventKindSchema accepts claim.capacity_group_cap_refused", () => {
    expect(DispatchEventKindSchema.safeParse("claim.capacity_group_cap_refused").success).toBe(
      true,
    );
  });

  it("DispatchEventKindSchema accepts worker.recovery.drain_released", () => {
    expect(DispatchEventKindSchema.safeParse("worker.recovery.drain_released").success).toBe(true);
  });

  it("DispatchEventKindSchema accepts the watchdog live-session kinds", () => {
    expect(DispatchEventKindSchema.safeParse("watchdog.requeue_skipped_live").success).toBe(true);
    expect(DispatchEventKindSchema.safeParse("watchdog.readopted_live_prior_attempt").success).toBe(
      true,
    );
  });

  it("DispatchEventKindSchema accepts dream_p1_promotion_retry_exhausted", () => {
    expect(DispatchEventKindSchema.safeParse("dream_p1_promotion_retry_exhausted").success).toBe(
      true,
    );
  });

  it("DispatchEventKindSchema accepts dream_p1_input_skipped", () => {
    expect(DispatchEventKindSchema.safeParse("dream_p1_input_skipped").success).toBe(true);
  });

  it("DispatchEventKindSchema accepts agent.turn_retry (#322)", () => {
    expect(DispatchEventKindSchema.safeParse("agent.turn_retry").success).toBe(true);
  });

  it("DispatchEventKindSchema accepts the stdio-acp model selection kinds (#328)", () => {
    for (const kind of ["acp.model_selected", "acp.model_unavailable", "acp.model_select_failed"]) {
      expect(DispatchEventKindSchema.safeParse(kind).success).toBe(true);
    }
  });

  it("DispatchEventKindSchema accepts dispatch.capsule_shadow (#392)", () => {
    expect(DispatchEventKindSchema.safeParse("dispatch.capsule_shadow").success).toBe(true);
  });

  it("accepts rows that carry the dispatch_events id (#717)", () => {
    const parsed = DispatchEventsListResponseSchema.parse({ events: [rowWithId] });
    expect(parsed.events[0]?.id).toBe(42);
  });

  it("rejects a non-positive or fractional id (#717)", () => {
    for (const id of [0, -1, 1.5]) {
      expect(
        DispatchEventsListResponseSchema.safeParse({ events: [{ ...rowWithId, id }] }).success,
      ).toBe(false);
    }
  });

  it("stream query accepts after_id and coerces it from the query string (#717)", () => {
    expect(DispatchEventsStreamQuerySchema.parse({ after_id: "7" }).after_id).toBe(7);
    expect(DispatchEventsStreamQuerySchema.parse({ after_id: "0" }).after_id).toBe(0);
    expect(DispatchEventsStreamQuerySchema.safeParse({ after_id: "-1" }).success).toBe(false);
  });
});
