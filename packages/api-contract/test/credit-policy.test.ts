import { describe, expect, test } from "bun:test";

import { type CreditPolicyResponse, CreditPolicyResponseSchema } from "../src/index.js";

const activeFixture: CreditPolicyResponse = {
  policy: "prefer_expiring_credit",
  mode: "capable_roles",
  active: true,
  evaluated_at: "2026-12-20T12:00:00.000Z",
  max_boost: 2,
  status: {
    state: "fresh",
    observed_at: "2026-12-20T11:59:00.000Z",
    age_seconds: 60,
    max_age_seconds: 300,
  },
  pools: [
    {
      pool_id: "review-a",
      reason: "expiring_credit",
      boost: 1.5,
      until: "2026-12-26T23:00:00.000Z",
      usable_nanos: "4000000000",
      held_nanos: "0",
      expires_at: "2026-12-27T00:00:00.000Z",
      admission_cutoff: "2026-12-26T23:00:00.000Z",
      burn_rate_nanos_per_day: "300000000",
      projected_unspent_nanos: "2000000000",
      basis: "reported_burn_rate",
      eligible_roles: ["planner", "reviewer"],
      seats: [
        { agent: "included-review-a", eligible_roles: ["reviewer"], excluded_reason: null },
        { agent: "included-plan-a", eligible_roles: ["planner"], excluded_reason: null },
        { agent: "included-exec-a", eligible_roles: [], excluded_reason: "no_capable_role" },
      ],
    },
  ],
  hand_set_boosts: [
    {
      bias_id: "bias-1",
      agent: "included-review-a",
      pool_id: "review-a",
      weight: 2,
      expires_at: "2026-12-31T00:00:00.000Z",
    },
  ],
};

const offFixture: CreditPolicyResponse = {
  policy: "prefer_expiring_credit",
  mode: "off",
  active: false,
  evaluated_at: "2026-12-20T12:00:00.000Z",
  max_boost: 2,
  status: null,
  pools: [],
  hand_set_boosts: [],
};

describe("CreditPolicyResponseSchema", () => {
  test("accepts an active policy fixture", () => {
    expect(CreditPolicyResponseSchema.parse(activeFixture)).toEqual(activeFixture);
  });

  test("accepts the off fixture", () => {
    expect(CreditPolicyResponseSchema.parse(offFixture)).toEqual(offFixture);
  });

  test("accepts an unknown-status pool with null amounts", () => {
    const unknown = {
      ...activeFixture,
      active: false,
      status: {
        state: "stale",
        observed_at: "2026-12-20T10:00:00.000Z",
        age_seconds: 7200,
        max_age_seconds: 300,
      },
      pools: [
        {
          pool_id: "review-a",
          reason: "credit_status_unknown",
          boost: 1,
          until: null,
          usable_nanos: null,
          held_nanos: null,
          expires_at: null,
          admission_cutoff: null,
          burn_rate_nanos_per_day: null,
          projected_unspent_nanos: null,
          basis: null,
          eligible_roles: ["reviewer"],
          seats: [
            { agent: "included-review-a", eligible_roles: ["reviewer"], excluded_reason: null },
          ],
        },
      ],
    };
    expect(CreditPolicyResponseSchema.safeParse(unknown).success).toBe(true);
  });

  test("rejects unknown keys at the top level and per pool", () => {
    expect(CreditPolicyResponseSchema.safeParse({ ...offFixture, total: "1" }).success).toBe(false);
    const pool = { ...activeFixture.pools[0], paid_nanos: "0" };
    expect(CreditPolicyResponseSchema.safeParse({ ...activeFixture, pools: [pool] }).success).toBe(
      false,
    );
  });

  test("requires hand_set_boosts and rejects unknown keys in an entry", () => {
    const { hand_set_boosts: _omitted, ...withoutBoosts } = offFixture;
    expect(CreditPolicyResponseSchema.safeParse(withoutBoosts).success).toBe(false);
    const [boost] = activeFixture.hand_set_boosts;
    expect(
      CreditPolicyResponseSchema.safeParse({
        ...activeFixture,
        hand_set_boosts: [{ ...boost, scope: "agent" }],
      }).success,
    ).toBe(false);
    expect(
      CreditPolicyResponseSchema.safeParse({
        ...activeFixture,
        hand_set_boosts: [{ ...boost, weight: null }],
      }).success,
    ).toBe(true);
  });

  test("rejects a boost below one and non-integer nano amounts", () => {
    const [pool] = activeFixture.pools;
    expect(
      CreditPolicyResponseSchema.safeParse({ ...activeFixture, pools: [{ ...pool, boost: 0.5 }] })
        .success,
    ).toBe(false);
    expect(
      CreditPolicyResponseSchema.safeParse({
        ...activeFixture,
        pools: [{ ...pool, usable_nanos: "1.5" }],
      }).success,
    ).toBe(false);
  });

  test("rejects a reason outside the closed set", () => {
    const [pool] = activeFixture.pools;
    expect(
      CreditPolicyResponseSchema.safeParse({
        ...activeFixture,
        pools: [{ ...pool, reason: "paid_fallback" }],
      }).success,
    ).toBe(false);
  });
});
