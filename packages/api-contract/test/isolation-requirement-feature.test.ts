import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
  HealthFeaturesSchema,
  PLATFORM_SUBSET,
} from "../src/index.js";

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
  },
  contract: { version: API_CONTRACT_VERSION, features: [] },
};

describe("isolation_requirement contract feature", () => {
  test("is a contract feature name and a /health features key", () => {
    expect(CONTRACT_FEATURES).toContain("isolation_requirement");
    expect(HealthFeaturesSchema.parse({ isolation_requirement: true })).toEqual({
      isolation_requirement: true,
    });
    expect(HealthFeaturesSchema.safeParse({ isolation_requirement: "yes" }).success).toBe(false);
  });
});

describe("platform subset", () => {
  test("the contract version is at least 0.6.0, the version that added the isolation requirement", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 6).toBe(true);
  });

  test("POST /chains/start, the route that takes the field, is gated by isolation_requirement", () => {
    const gated = PLATFORM_SUBSET.filter((route) =>
      route.features.includes("isolation_requirement"),
    ).map((route) => route.id);
    expect(gated).toEqual(["chains.start"]);
  });

  test("the /health subset requires features.isolation_requirement", () => {
    const health = PLATFORM_SUBSET.find((route) => route.id === "health");
    expect(health?.schema.safeParse(healthBody).success).toBe(false);
    expect(
      health?.schema.safeParse({
        ...healthBody,
        features: {
          ...healthBody.features,
          isolation_requirement: true,
          on_demand_review: false,
          on_demand_review_isolation: false,
          inference_scope: true,
          sandbox_lease_events: true,
          artifact_manifest: false,
          content_review: false,
        },
      }).success,
    ).toBe(true);
  });
});
