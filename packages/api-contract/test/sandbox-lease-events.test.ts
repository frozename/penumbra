import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
  DispatchEventKindSchema,
  HealthFeaturesSchema,
  PLATFORM_SUBSET,
  SANDBOX_LEASE_OUTCOMES,
  SandboxLeaseAcquiredEventMetaSchema,
  SandboxLeaseReleasedEventMetaSchema,
} from "../src/index.js";

const acquired = {
  lease_id: "lease-1",
  node: "node-a",
  class: "test",
  flavour: "linux-container",
  expires_at: 1_700_000_123,
};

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
    on_demand_review: false,
    on_demand_review_isolation: false,
    inference_scope: true,
    artifact_manifest: true,
    content_review: true,
  },
  contract: { version: API_CONTRACT_VERSION, features: [] },
};

describe("sandbox lease dispatch events", () => {
  test("sandbox.lease_acquired and sandbox.lease_released are dispatch event kinds", () => {
    expect(DispatchEventKindSchema.options).toContain("sandbox.lease_acquired");
    expect(DispatchEventKindSchema.options).toContain("sandbox.lease_released");
  });

  test("the acquired payload takes exactly the lease identity", () => {
    expect(SandboxLeaseAcquiredEventMetaSchema.parse(acquired)).toEqual(acquired);
    expect(SandboxLeaseAcquiredEventMetaSchema.safeParse({ ...acquired, extra: 1 }).success).toBe(
      false,
    );
    for (const key of Object.keys(acquired)) {
      const { [key]: _dropped, ...rest } = acquired as Record<string, unknown>;
      expect(SandboxLeaseAcquiredEventMetaSchema.safeParse(rest).success).toBe(false);
    }
  });

  test("the acquired payload bounds its strings and its expiry", () => {
    const bounded = (value: unknown): boolean =>
      SandboxLeaseAcquiredEventMetaSchema.safeParse({ ...acquired, lease_id: value }).success;
    expect(bounded("x".repeat(128))).toBe(true);
    expect(bounded("x".repeat(129))).toBe(false);
    expect(bounded("")).toBe(false);
    expect(bounded("line\nbreak")).toBe(false);
    expect(bounded("é")).toBe(false);
    expect(
      SandboxLeaseAcquiredEventMetaSchema.safeParse({ ...acquired, expires_at: 1.5 }).success,
    ).toBe(false);
    expect(
      SandboxLeaseAcquiredEventMetaSchema.safeParse({ ...acquired, expires_at: -1 }).success,
    ).toBe(false);
    expect(
      SandboxLeaseAcquiredEventMetaSchema.safeParse({ ...acquired, expires_at: "soon" }).success,
    ).toBe(false);
  });

  test("the released payload takes the lease id, an end state and an optional rc", () => {
    expect(SANDBOX_LEASE_OUTCOMES).toEqual(["released", "expired", "preempted"]);
    for (const outcome of SANDBOX_LEASE_OUTCOMES) {
      expect(SandboxLeaseReleasedEventMetaSchema.parse({ lease_id: "l", outcome })).toEqual({
        lease_id: "l",
        outcome,
      });
    }
    expect(
      SandboxLeaseReleasedEventMetaSchema.parse({ lease_id: "l", outcome: "released", rc: 1 }),
    ).toEqual({ lease_id: "l", outcome: "released", rc: 1 });
    const invalid = [
      { lease_id: "l", outcome: "active" },
      { lease_id: "l", outcome: "released", rc: 0.5 },
      { lease_id: "l", outcome: "released", rc: 2 ** 31 },
      { lease_id: "l", outcome: "released", extra: true },
      { outcome: "released" },
    ];
    for (const meta of invalid) {
      expect(SandboxLeaseReleasedEventMetaSchema.safeParse(meta).success).toBe(false);
    }
  });
});

describe("sandbox_lease_events contract feature", () => {
  test("is a contract feature name and a /health features key", () => {
    expect(CONTRACT_FEATURES).toContain("sandbox_lease_events");
    expect(HealthFeaturesSchema.parse({ sandbox_lease_events: true })).toEqual({
      sandbox_lease_events: true,
    });
    expect(HealthFeaturesSchema.safeParse({ sandbox_lease_events: "yes" }).success).toBe(false);
  });

  test("the contract version is at least 0.9.0, the version that added the lease events", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 9).toBe(true);
  });

  test("the /health subset requires features.sandbox_lease_events", () => {
    const health = PLATFORM_SUBSET.find((route) => route.id === "health");
    expect(health?.schema.safeParse(healthBody).success).toBe(false);
    expect(
      health?.schema.safeParse({
        ...healthBody,
        features: { ...healthBody.features, sandbox_lease_events: true },
      }).success,
    ).toBe(true);
  });
});
