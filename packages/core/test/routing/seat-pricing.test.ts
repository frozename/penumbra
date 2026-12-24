import { describe, expect, test } from "bun:test";

import { resolveSeatCreditPool, resolveSeatPricingKind } from "@src/routing/seat-pricing.js";

const POOLS = { "pool-a": ["included-sub", "local-member"], "pool-b": ["other"] };

describe("resolveSeatPricingKind (#771)", () => {
  test("a local api-provider seat is local", () => {
    expect(
      resolveSeatPricingKind(
        { name: "local-seat", pricing_mode: "api", api_provider: "local" },
        POOLS,
      ),
    ).toBe("local");
  });

  test("a pool-member subscription seat is included", () => {
    expect(
      resolveSeatPricingKind(
        { name: "included-sub", pricing_mode: "subscription", subscription_provider: "anthropic" },
        POOLS,
      ),
    ).toBe("included");
  });

  test("a non-member subscription seat is subscription", () => {
    expect(
      resolveSeatPricingKind(
        { name: "plain-sub", pricing_mode: "subscription", subscription_provider: "anthropic" },
        POOLS,
      ),
    ).toBe("subscription");
  });

  test("an api seat with a non-local provider is paid", () => {
    expect(
      resolveSeatPricingKind(
        { name: "paid-seat", pricing_mode: "api", api_provider: "openai" },
        POOLS,
      ),
    ).toBe("paid");
  });

  test("an api seat with no provider is paid", () => {
    expect(resolveSeatPricingKind({ name: "bare-seat", pricing_mode: "api" }, POOLS)).toBe("paid");
    expect(resolveSeatPricingKind({ name: "bare-seat" }, undefined)).toBe("paid");
  });

  test("a seat that is both local and a pool member is local", () => {
    expect(
      resolveSeatPricingKind(
        { name: "local-member", pricing_mode: "subscription", api_provider: "local" },
        POOLS,
      ),
    ).toBe("local");
  });
});

describe("resolveSeatCreditPool (#771)", () => {
  test("returns the pool id a seat belongs to", () => {
    expect(resolveSeatCreditPool("other", POOLS)).toBe("pool-b");
  });

  test("returns null for a non-member or when no pools are configured", () => {
    expect(resolveSeatCreditPool("nobody", POOLS)).toBeNull();
    expect(resolveSeatCreditPool("other", undefined)).toBeNull();
  });
});
