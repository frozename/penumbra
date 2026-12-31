import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  ChainStartRequestSchema,
  CONTRACT_FEATURES,
  ExpiringCreditSchema,
  FileTaskRequestSchema,
  HandoffRowSchema,
  HealthFeaturesSchema,
  PLATFORM_SUBSET,
} from "../src/index.js";

const start = { initial_agent: "executor", message: "do it" };
const filing = {
  prompt: "do it",
  kind: "orchestrate" as const,
  created_by_kind: "human" as const,
  created_by_id: "operator",
};

const NOT_WITHHOLD: unknown[] = [
  "prefer",
  "boost",
  "WITHHOLD",
  "withhold ",
  "",
  true,
  false,
  null,
  0,
  ["withhold"],
  { mode: "withhold" },
];

describe("expiring_credit request field", () => {
  test("the field defines exactly one value", () => {
    expect(ExpiringCreditSchema.safeParse("withhold").success).toBe(true);
    for (const value of NOT_WITHHOLD) {
      expect(ExpiringCreditSchema.safeParse(value).success).toBe(false);
    }
  });

  test("chain start accepts withhold and keeps it", () => {
    const parsed = ChainStartRequestSchema.safeParse({ ...start, expiring_credit: "withhold" });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.expiring_credit).toBe("withhold");
  });

  test("chain start rejects every other value", () => {
    for (const value of NOT_WITHHOLD) {
      const parsed = ChainStartRequestSchema.safeParse({ ...start, expiring_credit: value });
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.path).toEqual(["expiring_credit"]);
    }
  });

  test("chain start without the field parses as before", () => {
    const parsed = ChainStartRequestSchema.safeParse(start);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(start);
  });

  test("the task file request accepts withhold and rejects every other value", () => {
    const accepted = FileTaskRequestSchema.safeParse({ ...filing, expiring_credit: "withhold" });
    expect(accepted.success).toBe(true);
    expect(accepted.data?.expiring_credit).toBe("withhold");
    for (const value of NOT_WITHHOLD) {
      expect(FileTaskRequestSchema.safeParse({ ...filing, expiring_credit: value }).success).toBe(
        false,
      );
    }
    expect(FileTaskRequestSchema.safeParse(filing).data).toEqual(filing);
  });

  test("a handoff row presents a stored withhold", () => {
    const row = HandoffRowSchema.parse({
      handoff_id: "h-1",
      ts: "2026-12-20T12:00:00.000Z",
      project_id: null,
      conversation_id: "c-1",
      from_agent: "user",
      to_agent: "alpha",
      to_role: "executor",
      message: "do it",
      status: "approved",
      resolved_by: null,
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
      expiring_credit: "withhold",
    });
    expect(row.expiring_credit).toBe("withhold");
  });
});

describe("expiring_credit_withhold contract feature", () => {
  test("is a contract feature name and a /health features key", () => {
    expect(CONTRACT_FEATURES).toContain("expiring_credit_withhold");
    expect(HealthFeaturesSchema.parse({ expiring_credit_withhold: true })).toEqual({
      expiring_credit_withhold: true,
    });
    expect(HealthFeaturesSchema.safeParse({ expiring_credit_withhold: "yes" }).success).toBe(false);
  });
});

describe("platform subset", () => {
  test("the contract version is at least 0.5.0, the version that added the credit withhold", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 5).toBe(true);
  });

  test("the /health subset requires features.expiring_credit_withhold", () => {
    const health = PLATFORM_SUBSET.find((route) => route.id === "health");
    const body = {
      status: "ok",
      build: {
        source: "git",
        commit: "0123456789abcdef0123456789abcdef01234567",
        schemaVersion: 50,
      },
      features: { attribution: true, start_idempotency: "on", chain_continue: true },
      contract: { version: API_CONTRACT_VERSION, features: [] },
    };
    expect(health?.schema.safeParse(body).success).toBe(false);
    expect(
      health?.schema.safeParse({
        ...body,
        features: {
          ...body.features,
          expiring_credit_withhold: true,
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
