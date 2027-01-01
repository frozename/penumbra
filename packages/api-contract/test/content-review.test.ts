import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  CONTENT_REVIEW_MAX_BYTES,
  CONTENT_REVIEW_REFUSAL_CODES,
  ContentReviewRefusalSchema,
  ContentReviewTargetSchema,
  CONTRACT_FEATURES,
  HealthFeaturesSchema,
  OnDemandContentReviewRequestSchema,
  OnDemandReviewRequestSchema,
  PLATFORM_SUBSET,
} from "../src/index.js";

const SHA = "c".repeat(64);

const healthBody = {
  status: "ok",
  build: { source: "git", commit: "0123456789abcdef0123456789abcdef01234567", schemaVersion: 50 },
  features: {
    attribution: true,
    start_idempotency: "on",
    chain_continue: true,
    expiring_credit_withhold: true,
    isolation_requirement: true,
    on_demand_review: true,
    on_demand_review_isolation: true,
    inference_scope: true,
    sandbox_lease_events: true,
    artifact_manifest: true,
  },
  contract: { version: API_CONTRACT_VERSION, features: [] },
};

describe("content review target", () => {
  test("is a content kind naming one lower-case sha256", () => {
    expect(ContentReviewTargetSchema.parse({ kind: "content", sha256: SHA })).toEqual({
      kind: "content",
      sha256: SHA,
    });
    for (const bad of [
      { kind: "content", sha256: SHA.toUpperCase() },
      { kind: "content", sha256: "c".repeat(63) },
      { kind: "content", sha256: SHA, path: "outputs/x" },
      { kind: "patch", sha256: SHA },
      { sha256: SHA },
    ]) {
      expect(ContentReviewTargetSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("the content request takes the patch request's other fields", () => {
    const body = {
      implementer_handoff: "h-1",
      target: { kind: "content" as const, sha256: SHA },
      inference_scope: "local_only" as const,
      isolation_requirement: "t1_required" as const,
    };
    expect(OnDemandContentReviewRequestSchema.parse(body)).toEqual(body);
    expect(
      OnDemandContentReviewRequestSchema.safeParse({ ...body, content: "inline" }).success,
    ).toBe(false);
  });

  test("the patch request schema still refuses a content target", () => {
    expect(
      OnDemandReviewRequestSchema.safeParse({
        implementer_handoff: "h-1",
        target: { kind: "content", sha256: SHA },
      }).success,
    ).toBe(false);
  });

  test("inlines at most 24 KiB", () => {
    expect(CONTENT_REVIEW_MAX_BYTES).toBe(24 * 1024);
  });

  test("adds three typed refusals", () => {
    expect(CONTENT_REVIEW_REFUSAL_CODES).toEqual([
      "content_not_in_manifest",
      "content_too_large",
      "blob_changed",
    ]);
    expect(
      ContentReviewRefusalSchema.safeParse({
        error: { code: "content_too_large", message: "x" },
      }).success,
    ).toBe(true);
    expect(
      ContentReviewRefusalSchema.safeParse({ error: { code: "not_eligible", message: "x" } })
        .success,
    ).toBe(false);
  });
});

describe("content_review contract feature", () => {
  test("is a contract feature name and a /health features key", () => {
    expect(CONTRACT_FEATURES).toContain("content_review");
    expect(HealthFeaturesSchema.parse({ content_review: false })).toEqual({
      content_review: false,
    });
    expect(HealthFeaturesSchema.safeParse({ content_review: "on" }).success).toBe(false);
  });

  test("the contract version is at least 0.11.0, the version that added the content review", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 11).toBe(true);
  });

  test("the /health subset requires features.content_review", () => {
    const health = PLATFORM_SUBSET.find((route) => route.id === "health");
    expect(health?.schema.safeParse(healthBody).success).toBe(false);
    expect(
      health?.schema.safeParse({
        ...healthBody,
        features: { ...healthBody.features, content_review: true },
      }).success,
    ).toBe(true);
  });

  test("the content review start is in the platform subset, gated by content_review", () => {
    const gated = PLATFORM_SUBSET.filter((route) => route.features.includes("content_review"));
    expect(gated.map((route) => [route.id, route.method, route.path, route.status])).toEqual([
      ["reviews.create.content", "POST", "/reviews", 201],
    ]);
    expect(gated[0]?.features).toEqual([
      "on_demand_review",
      "on_demand_review_isolation",
      "inference_scope",
      "artifact_manifest",
      "content_review",
    ]);
    const answer = {
      lane_id: "l",
      reviewer_handoff: "h",
      reviewer_agent: "s",
      conversation_id: "c",
    };
    expect(gated[0]?.schema.safeParse(answer).success).toBe(true);
  });
});
