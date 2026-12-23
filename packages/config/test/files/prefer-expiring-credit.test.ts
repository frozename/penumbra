import { describe, expect, test } from "bun:test";

import { PreferExpiringCreditConfigSchema } from "@src/files/prefer-expiring-credit.js";
import { RoutingConfigSchema } from "@src/files/routing.js";

const enabled = {
  mode: "capable_roles",
  status_path: "/absolute/path/to/included-credit-status.json",
  pools: { "review-a": ["included-review-a"] },
};

describe("PreferExpiringCreditConfigSchema", () => {
  test("defaults to off with bounded freshness and boost", () => {
    expect(PreferExpiringCreditConfigSchema.parse({})).toEqual({
      mode: "off",
      max_age_seconds: 300,
      max_boost: 2,
      pools: {},
    });
  });

  test("routing.yaml without the block leaves the policy unset", () => {
    expect(RoutingConfigSchema.parse({}).prefer_expiring_credit).toBeUndefined();
  });

  test("routing.yaml accepts an enabled block", () => {
    const parsed = RoutingConfigSchema.parse({ prefer_expiring_credit: enabled });
    expect(parsed.prefer_expiring_credit).toEqual({
      mode: "capable_roles",
      status_path: "/absolute/path/to/included-credit-status.json",
      max_age_seconds: 300,
      max_boost: 2,
      pools: { "review-a": ["included-review-a"] },
    });
  });

  test("an enabled policy requires a status path and at least one pool", () => {
    const noPath = PreferExpiringCreditConfigSchema.safeParse({
      mode: "capable_roles",
      pools: enabled.pools,
    });
    expect(noPath.success).toBe(false);
    expect(noPath.error?.issues.map((issue) => issue.path.join("."))).toContain("status_path");

    const noPools = PreferExpiringCreditConfigSchema.safeParse({
      mode: "capable_roles",
      status_path: enabled.status_path,
    });
    expect(noPools.success).toBe(false);
    expect(noPools.error?.issues.map((issue) => issue.path.join("."))).toContain("pools");
  });

  test("rejects a relative status path", () => {
    expect(
      PreferExpiringCreditConfigSchema.safeParse({ ...enabled, status_path: "status.json" })
        .success,
    ).toBe(false);
  });

  test("caps the boost at the routing-bias weight ceiling", () => {
    expect(PreferExpiringCreditConfigSchema.safeParse({ ...enabled, max_boost: 2 }).success).toBe(
      true,
    );
    expect(PreferExpiringCreditConfigSchema.safeParse({ ...enabled, max_boost: 2.5 }).success).toBe(
      false,
    );
    expect(PreferExpiringCreditConfigSchema.safeParse({ ...enabled, max_boost: 1 }).success).toBe(
      false,
    );
  });

  test("bounds status freshness to one hour", () => {
    expect(
      PreferExpiringCreditConfigSchema.safeParse({ ...enabled, max_age_seconds: 3601 }).success,
    ).toBe(false);
  });

  test("rejects a seat mapped to two pools", () => {
    const parsed = PreferExpiringCreditConfigSchema.safeParse({
      ...enabled,
      pools: { "review-a": ["shared-seat"], "review-b": ["shared-seat"] },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain("shared-seat");
  });

  test("rejects pool ids outside the gateway id alphabet and unknown keys", () => {
    expect(
      PreferExpiringCreditConfigSchema.safeParse({ ...enabled, pools: { "bad pool": ["a"] } })
        .success,
    ).toBe(false);
    expect(PreferExpiringCreditConfigSchema.safeParse({ ...enabled, roles: ["x"] }).success).toBe(
      false,
    );
  });
});
