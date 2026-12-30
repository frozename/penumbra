import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
  ContractFeatureSchema,
  ContractVersionSchema,
  HealthBuildSchema,
  HealthContractSchema,
  HealthFeaturesSchema,
  HealthResponseSchema,
} from "@penumbra/api-contract";
import { describe, expect, test } from "bun:test";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

describe("ContractVersionSchema", () => {
  test("accepts the package's own API_CONTRACT_VERSION and other x.y.z versions", () => {
    for (const version of [API_CONTRACT_VERSION, "0.1.0", "1.0.0", "12.34.56"]) {
      expect(ContractVersionSchema.safeParse(version).success).toBe(true);
    }
  });

  test("rejects anything that is not a plain x.y.z version", () => {
    for (const version of ["", "1", "1.0", "v1.0.0", "1.0.0-rc.1", "1.0.0 ", "a.b.c"]) {
      expect(ContractVersionSchema.safeParse(version).success).toBe(false);
    }
  });
});

describe("ContractFeatureSchema", () => {
  test("names the start features, follow-up turns, the credit withhold, the isolation requirement, the on-demand review and the inference scope with the /health features block keys", () => {
    expect(CONTRACT_FEATURES).toEqual([
      "attribution",
      "start_idempotency",
      "chain_continue",
      "expiring_credit_withhold",
      "isolation_requirement",
      "on_demand_review",
      "on_demand_review_isolation",
      "inference_scope",
      "sandbox_lease_events",
      "artifact_manifest",
      "content_review",
    ]);
    expect(ContractFeatureSchema.options).toEqual([...CONTRACT_FEATURES]);
  });

  test("has one name for every key of the /health features block, in its order", () => {
    expect(Object.keys(HealthFeaturesSchema.shape)).toEqual([...CONTRACT_FEATURES]);
  });
});

describe("HealthContractSchema", () => {
  test("carries the contract version and the enabled feature names", () => {
    expect(
      HealthContractSchema.parse({
        version: "0.3.0",
        features: ["attribution", "start_idempotency"],
      }),
    ).toEqual({ version: "0.3.0", features: ["attribution", "start_idempotency"] });
    expect(HealthContractSchema.parse({ version: "0.3.0", features: [] }).features).toEqual([]);
  });

  test("keeps feature names a client does not know, so a newer daemon still parses", () => {
    expect(
      HealthContractSchema.parse({ version: "0.9.0", features: ["attribution", "later_feature"] })
        .features,
    ).toEqual(["attribution", "later_feature"]);
  });

  test("requires both fields and well-formed values", () => {
    for (const contract of [
      {},
      { version: "0.3.0" },
      { features: [] },
      { version: "0.3", features: [] },
      { version: "0.3.0", features: "attribution" },
      { version: "0.3.0", features: [""] },
    ]) {
      expect(HealthContractSchema.safeParse(contract).success).toBe(false);
    }
  });
});

describe("HealthBuildSchema", () => {
  test("accepts every build source the daemon reports", () => {
    for (const build of [
      {
        source: "manifest",
        commit: COMMIT,
        schemaVersion: 50,
        bunVersion: "1.4.3",
        lockfileSha: "abc",
        builtAt: "2026-12-01T12:00:00.000Z",
      },
      { source: "git", commit: COMMIT, schemaVersion: 50 },
      { source: "unknown", commit: null, schemaVersion: null },
      { source: "pending", commit: null, schemaVersion: null },
    ]) {
      expect(HealthBuildSchema.safeParse(build).success).toBe(true);
    }
  });

  test("rejects an unknown source or a commit that is not a full sha", () => {
    expect(
      HealthBuildSchema.safeParse({ source: "tag", commit: null, schemaVersion: null }).success,
    ).toBe(false);
    expect(
      HealthBuildSchema.safeParse({ source: "git", commit: "0123abc", schemaVersion: 50 }).success,
    ).toBe(false);
  });
});

describe("HealthResponseSchema", () => {
  test("keeps the optional build and contract blocks", () => {
    const parsed = HealthResponseSchema.parse({
      status: "ok",
      build: { source: "git", commit: COMMIT, schemaVersion: 50 },
      features: { attribution: true, start_idempotency: "on" },
      contract: { version: "0.3.0", features: ["attribution", "start_idempotency"] },
    });
    expect(parsed.build?.commit).toBe(COMMIT);
    expect(parsed.contract).toEqual({
      version: "0.3.0",
      features: ["attribution", "start_idempotency"],
    });
  });

  test("an older daemon without the contract block still parses", () => {
    expect(HealthResponseSchema.parse({ status: "ok" }).contract).toBeUndefined();
  });

  test("a malformed contract block is refused", () => {
    expect(
      HealthResponseSchema.safeParse({
        status: "ok",
        contract: { version: "latest", features: [] },
      }).success,
    ).toBe(false);
  });
});
