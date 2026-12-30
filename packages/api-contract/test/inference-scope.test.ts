import { describe, expect, test } from "bun:test";

import {
  API_CONTRACT_VERSION,
  ChainStartRequestSchema,
  CONTRACT_FEATURES,
  DispatchEventKindSchema,
  FileTaskRequestSchema,
  HandoffRowSchema,
  HealthFeaturesSchema,
  INFERENCE_SCOPE_EVENT_KIND,
  INFERENCE_SCOPE_REFUSAL_CODES,
  InferenceScopeEventMetaSchema,
  InferenceScopeSchema,
  OnDemandReviewRequestSchema,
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
    isolation_requirement: true,
    on_demand_review: true,
    on_demand_review_isolation: true,
    sandbox_lease_events: true,
    artifact_manifest: true,
    content_review: true,
  },
  contract: { version: API_CONTRACT_VERSION, features: [] },
};

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

describe("inference_scope request field", () => {
  test("is local_only or unrestricted and nothing else", () => {
    expect(InferenceScopeSchema.options).toEqual(["local_only", "unrestricted"]);
    expect(InferenceScopeSchema.safeParse("local").success).toBe(false);
  });

  test("POST /chains/start keeps the field instead of stripping it", () => {
    const parsed = ChainStartRequestSchema.parse({
      initial_agent: "executor",
      message: "m",
      inference_scope: "local_only",
    });
    expect(parsed.inference_scope).toBe("local_only");
    expect(
      ChainStartRequestSchema.safeParse({
        initial_agent: "executor",
        message: "m",
        inference_scope: "remote",
      }).success,
    ).toBe(false);
  });

  test("POST /tasks accepts the field on the filing body", () => {
    const parsed = FileTaskRequestSchema.parse({
      prompt: "p",
      kind: "orchestrate",
      created_by_kind: "human",
      created_by_id: "operator",
      inference_scope: "local_only",
    });
    expect(parsed.inference_scope).toBe("local_only");
  });

  test("POST /reviews accepts the field on its strict body", () => {
    const body = {
      implementer_handoff: "h-1",
      target: { base: SHA_A, head: SHA_B },
      inference_scope: "local_only" as const,
    };
    expect(OnDemandReviewRequestSchema.parse(body)).toEqual(body);
    expect(OnDemandReviewRequestSchema.safeParse({ ...body, inference_scope: "any" }).success).toBe(
      false,
    );
  });

  test("a handoff row may carry the resolved scope", () => {
    const field = HandoffRowSchema.shape.inference_scope;
    expect(field.parse("local_only")).toBe("local_only");
    expect(field.parse(undefined)).toBeUndefined();
    expect(field.safeParse("remote").success).toBe(false);
  });
});

describe("inference scope carrier", () => {
  test("is a daemon dispatch event kind with a scope meta", () => {
    expect(INFERENCE_SCOPE_EVENT_KIND).toBe("dispatch.inference_scope");
    expect(DispatchEventKindSchema.options).toContain(INFERENCE_SCOPE_EVENT_KIND);
    expect(InferenceScopeEventMetaSchema.parse({ scope: "local_only" })).toEqual({
      scope: "local_only",
    });
  });

  test("names the typed refusals", () => {
    expect(INFERENCE_SCOPE_REFUSAL_CODES).toEqual([
      "inference_scope_refused",
      "no_local_seat",
      "inference_scope_lowering",
    ]);
  });
});

describe("inference_scope contract feature", () => {
  test("is a contract feature name and a /health features key", () => {
    expect(CONTRACT_FEATURES).toContain("inference_scope");
    expect(HealthFeaturesSchema.parse({ inference_scope: true })).toEqual({
      inference_scope: true,
    });
    expect(HealthFeaturesSchema.safeParse({ inference_scope: "on" }).success).toBe(false);
  });
});

describe("platform subset", () => {
  test("the contract version is at least 0.8.0, the version that added the inference scope", () => {
    const [major = 0, minor = 0] = API_CONTRACT_VERSION.split(".").map(Number);
    expect(major > 0 || minor >= 8).toBe(true);
  });

  test("the three routes that take the field are gated by inference_scope", () => {
    const gated = PLATFORM_SUBSET.filter((route) => route.features.includes("inference_scope"))
      .map((route) => route.id)
      .toSorted();
    expect(gated).toEqual([
      "chains.start",
      "reviews.create",
      "reviews.create.content",
      "tasks.create",
    ]);
  });

  test("the /health subset requires features.inference_scope", () => {
    const health = PLATFORM_SUBSET.find((route) => route.id === "health");
    expect(health?.schema.safeParse(healthBody).success).toBe(false);
    expect(
      health?.schema.safeParse({
        ...healthBody,
        features: { ...healthBody.features, inference_scope: true },
      }).success,
    ).toBe(true);
  });
});
