import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
  DispatchEventKindSchema,
  HealthFeaturesSchema,
  ON_DEMAND_REVIEW_REFUSAL_CODES,
  OnDemandReviewRefusalSchema,
  OnDemandReviewRequestSchema,
  OnDemandReviewResponseSchema,
  PLATFORM_SUBSET,
  REVIEW_REQUEST_EVENT,
} from "../src/index.js";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

const healthBody = {
  status: "ok",
  build: {
    source: "git",
    commit: "0123456789abcdef0123456789abcdef01234567",
    schemaVersion: 50,
  },
  features: {
    attribution: true,
    start_idempotency: "on",
    chain_continue: true,
    expiring_credit_withhold: true,
    isolation_requirement: true,
    sandbox_lease_events: true,
    artifact_manifest: true,
    content_review: true,
  },
  contract: { version: API_CONTRACT_VERSION, features: [] },
};

describe("POST /reviews request", () => {
  test("takes the implementer handoff and the target, with optional attribution and isolation", () => {
    const body = {
      implementer_handoff: "h-1",
      target: { base: BASE, head: HEAD },
      isolation_requirement: "t1_required" as const,
    };
    expect(OnDemandReviewRequestSchema.parse(body)).toEqual(body);
    expect(
      OnDemandReviewRequestSchema.safeParse({ implementer_handoff: "h-1", target: { base: BASE } })
        .success,
    ).toBe(false);
  });

  test("refuses unknown fields, a short sha and an unknown isolation value", () => {
    const target = { base: BASE, head: HEAD };
    for (const body of [
      { implementer_handoff: "h-1", target, content: "x" },
      { implementer_handoff: "h-1", target: { base: "abc", head: HEAD } },
      { implementer_handoff: "h-1", target, isolation_requirement: "t2" },
      { implementer_handoff: "", target },
    ]) {
      expect(OnDemandReviewRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe("POST /reviews answers", () => {
  test("201 names the lane, the reviewer handoff and agent, and the conversation", () => {
    const answer = {
      lane_id: "lane-1",
      reviewer_handoff: "h-2",
      reviewer_agent: "seat",
      conversation_id: "c-1",
    };
    expect(OnDemandReviewResponseSchema.parse(answer)).toEqual(answer);
  });

  test("the typed refusals are the six codes in check order, lane_closed with its gate", () => {
    expect(ON_DEMAND_REVIEW_REFUSAL_CODES).toEqual([
      "not_eligible",
      "lane_closed",
      "round_limit",
      "target_moved",
      "review_active",
      "no_independent_reviewer",
    ]);
    expect(
      OnDemandReviewRefusalSchema.safeParse({
        error: {
          code: "lane_closed",
          message: "closed",
          detail: { lane_id: "lane-1", gate_status: "review_debt" },
        },
      }).success,
    ).toBe(true);
    expect(
      OnDemandReviewRefusalSchema.safeParse({
        error: { code: "lane_closed", message: "x", detail: { lane_id: "l", gate_status: "open" } },
      }).success,
    ).toBe(false);
  });

  test("the reviewer choice is a daemon dispatch event kind", () => {
    expect(DispatchEventKindSchema.options).toContain(REVIEW_REQUEST_EVENT);
  });
});

describe("on_demand_review contract features", () => {
  test("are contract feature names and /health features keys", () => {
    expect(CONTRACT_FEATURES).toContain("on_demand_review");
    expect(CONTRACT_FEATURES).toContain("on_demand_review_isolation");
    expect(
      HealthFeaturesSchema.parse({ on_demand_review: false, on_demand_review_isolation: false }),
    ).toEqual({ on_demand_review: false, on_demand_review_isolation: false });
    expect(HealthFeaturesSchema.safeParse({ on_demand_review: "on" }).success).toBe(false);
  });
});

describe("platform subset", () => {
  test("the contract version is at least 0.7.0, the version that added the on-demand review route", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 7).toBe(true);
  });

  test("POST /reviews, its content start and its replay are gated by on_demand_review", () => {
    const gated = PLATFORM_SUBSET.filter((route) => route.features.includes("on_demand_review"));
    expect(gated.map((route) => [route.id, route.method, route.path, route.status])).toEqual([
      ["reviews.create", "POST", "/reviews", 201],
      ["reviews.create.content", "POST", "/reviews", 201],
      ["reviews.create.replay", "POST", "/reviews", 200],
    ]);
  });

  test("the POST /reviews starts, which take the field, are gated by on_demand_review_isolation", () => {
    const gated = PLATFORM_SUBSET.filter((route) =>
      route.features.includes("on_demand_review_isolation"),
    ).map((route) => route.id);
    expect(gated).toEqual(["reviews.create", "reviews.create.content"]);
  });

  test("the /health subset requires both on-demand review features", () => {
    const health = PLATFORM_SUBSET.find((route) => route.id === "health");
    const features = { ...healthBody.features, on_demand_review: true };
    expect(health?.schema.safeParse({ ...healthBody, features }).success).toBe(false);
    expect(
      health?.schema.safeParse({
        ...healthBody,
        features: { ...features, on_demand_review_isolation: true, inference_scope: true },
      }).success,
    ).toBe(true);
  });
});
