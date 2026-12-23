import { describe, expect, test } from "bun:test";

import { type FleetCandidate, selectFleetPolicy } from "@src/routing/fleet-policy.js";

function candidate(seat: string, overrides: Partial<FleetCandidate> = {}): FleetCandidate {
  return {
    seat,
    provider: "local",
    resourceGroup: seat.startsWith("owner-b") ? "owner-b" : "owner-a",
    residency: "resident",
    queueMs: 0,
    switchMs: 0,
    prefillMs: 1_000,
    executionMs: 10_000,
    validationMs: 1_000,
    retryMs: 0,
    quality: { accepted: 8, attempted: 10 },
    ...overrides,
  };
}

const qwen = "owner-a-general-acp";
const deepseek = "owner-a-specialist-acp";
const inkling = "owner-b-general-acp";
const devin = "hosted-executor-acp";

describe("experimental fleet policy", () => {
  test("keeps an idle resident preferred profile and records cold switch cost", () => {
    const choice = selectFleetPolicy({
      mode: "resident_first",
      baseline: qwen,
      fresh: true,
      candidates: [candidate(qwen), candidate(deepseek, { residency: "cold", switchMs: 120_000 })],
    });
    expect(choice.selected).toBe(qwen);
    expect(choice.evaluations[1]?.expectedMs).toBe(132_000);
    expect(choice.evaluations[1]?.reasonCodes).toContain("switch_cost_included");
  });

  test("uses an idle alternative to avoid a preferred cold profile", () => {
    expect(
      selectFleetPolicy({
        mode: "resident_first",
        baseline: deepseek,
        fresh: true,
        candidates: [
          candidate(deepseek, { residency: "cold", switchMs: 120_000 }),
          candidate(qwen),
        ],
      }).selected,
    ).toBe(qwen);
  });

  test.each([
    [qwen, inkling],
    [inkling, qwen],
  ])("uses another physical host when %s is queued", (busy, other) => {
    expect(
      selectFleetPolicy({
        mode: "resident_first",
        baseline: busy,
        fresh: true,
        candidates: [candidate(busy, { queueMs: 80_000 }), candidate(other)],
      }).selected,
    ).toBe(other);
  });

  test("defers when both hosts miss the deadline and Devin lacks authorization", () => {
    const input = {
      mode: "resident_first" as const,
      baseline: qwen,
      fresh: true,
      deadlineMs: 30_000,
      candidates: [
        candidate(qwen, { queueMs: 45_000 }),
        candidate(inkling, { queueMs: 50_000 }),
        candidate(devin, { provider: "devin", resourceGroup: "hosted", hostedAllowed: false }),
      ],
    };
    expect(selectFleetPolicy(input)).toMatchObject({ selected: null, action: "defer" });
    const choice = selectFleetPolicy({
      ...input,
      candidates: [
        ...input.candidates.slice(0, 2),
        { ...input.candidates[2]!, hostedAllowed: true },
      ],
    });
    expect(choice.selected).toBe(devin);
    expect(choice.evaluations[2]?.reasonCodes).toContain("authorized_devin_escalation");
  });

  test("a feasible local candidate outranks Devin even when its local peer is busy", () => {
    expect(
      selectFleetPolicy({
        mode: "resident_first",
        baseline: qwen,
        deadlineMs: 40_000,
        fresh: true,
        candidates: [
          candidate(qwen, { queueMs: 45_000 }),
          candidate(inkling, { queueMs: 15_000 }),
          candidate(devin, { provider: "devin", resourceGroup: "hosted", hostedAllowed: true }),
        ],
      }).selected,
    ).toBe(inkling);
  });

  test.each([
    "missing_model_alias",
    "generation_unhealthy",
    "context_fit",
    "output_limit",
    "missing_tool_capability",
    "permission_mismatch",
    "quota_exhausted",
    "data_egress_prohibited",
    "switch_failed",
    "active_handoff",
    "protected_services",
  ])("preserves the %s exclusion", (reason) => {
    const choice = selectFleetPolicy({
      mode: "quality_adjusted",
      baseline: deepseek,
      fresh: true,
      candidates: [candidate(deepseek, { excluded: reason }), candidate(inkling)],
    });
    expect(choice.selected).toBe(inkling);
    expect(choice.evaluations[0]?.reasonCodes).toContain(reason);
  });

  test("keeps the baseline on stale observations", () => {
    const choice = selectFleetPolicy({
      mode: "resident_first",
      baseline: deepseek,
      fresh: false,
      candidates: [candidate(deepseek, { residency: "cold", switchMs: 80_000 }), candidate(qwen)],
    });
    expect(choice).toMatchObject({ selected: deepseek, action: "baseline" });
    expect(choice.evaluations[0]?.reasonCodes).toContain("stale_telemetry");
  });

  test("does not elevate an invalid baseline during stale observation", () => {
    const choice = selectFleetPolicy({
      mode: "resident_first",
      baseline: devin,
      fresh: false,
      candidates: [candidate(devin, { provider: "devin" }), candidate(qwen)],
    });
    expect(choice).toMatchObject({ selected: null, action: "defer" });
    expect(choice.evaluations[0]?.reasonCodes).toContain("hosted_authorization_required");
  });

  test("quality mode keeps the baseline when a competing seat has no evidence", () => {
    expect(
      selectFleetPolicy({
        mode: "quality_adjusted",
        baseline: qwen,
        fresh: true,
        candidates: [candidate(qwen), candidate(inkling, { quality: undefined, executionMs: 1 })],
      }),
    ).toMatchObject({ selected: qwen, action: "baseline" });
  });

  test("quality mode shrinks small samples and applies a material improvement guard", () => {
    const input = {
      mode: "quality_adjusted" as const,
      baseline: qwen,
      fresh: true,
      candidates: [
        candidate(qwen),
        candidate(inkling, { quality: { accepted: 1, attempted: 1 }, executionMs: 100 }),
      ],
    };
    const choice = selectFleetPolicy(input);
    expect(choice.selected).toBe(inkling);
    expect(choice.evaluations[1]?.acceptanceProbability).toBeCloseTo(5 / 9);
    expect(selectFleetPolicy(input)).toEqual(choice);
    expect(
      selectFleetPolicy({
        ...input,
        candidates: [candidate(qwen), candidate(inkling, { executionMs: 9_500 })],
      }).selected,
    ).toBe(qwen);
  });

  test("does not score malformed timing and acceptance evidence as instant or perfect", () => {
    const choice = selectFleetPolicy({
      mode: "quality_adjusted",
      baseline: qwen,
      fresh: true,
      candidates: [
        candidate(qwen, { executionMs: -1, quality: { attempted: 0, accepted: 1 } }),
        candidate(inkling),
      ],
    });
    expect(choice.selected).toBe(inkling);
    expect(choice.evaluations[0]?.reasonCodes).toContain("invalid_timing_evidence");
  });
});
