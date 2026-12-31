import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
  type ContractFeature,
  type HealthResponse,
  HealthResponseSchema,
} from "@penumbra/api-contract";
import { afterEach, expect, test } from "bun:test";

import { type AttributionDaemon, startAttributionDaemon } from "../helpers/attribution-daemon.js";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

async function health(attribution: boolean, env: Record<string, string>): Promise<HealthResponse> {
  daemon?.stop();
  daemon = startAttributionDaemon({ flag: attribution, env });
  // No bearer: /health stays unauthenticated with the handshake on.
  const res = await daemon.fetch("/health");
  expect(res.status).toBe(200);
  // The body as sent, not as the loose schema re-keys it: the assertions on
  // the features block are about the daemon's response.
  const sent: unknown = await res.json();
  HealthResponseSchema.parse(sent);
  return sent as HealthResponse;
}

function featuresOf(body: HealthResponse): Record<string, unknown> {
  if (body.features === undefined) throw new Error("/health sent no features block");
  return body.features;
}

test("/health has no contract block while PENUMBRA_CONTRACT_HANDSHAKE is unset or 0", async () => {
  const unset: Record<string, string>[] = [{}, { PENUMBRA_CONTRACT_HANDSHAKE: "0" }];
  for (const env of unset) {
    const body = await health(true, { ...env, PENUMBRA_START_IDEMPOTENCY: "on" });
    expect(Object.keys(body)).not.toContain("contract");
  }
});

test("/health lists only the always-on features while the start flags are off", async () => {
  const body = await health(false, { PENUMBRA_CONTRACT_HANDSHAKE: "1" });
  expect(body.features?.expiring_credit_withhold).toBe(true);
  expect(body.features?.isolation_requirement).toBe(true);
  expect(body.features?.inference_scope).toBe(true);
  expect(body.features?.sandbox_lease_events).toBe(true);
  expect(body.contract).toEqual({
    version: API_CONTRACT_VERSION,
    features: [
      "expiring_credit_withhold",
      "isolation_requirement",
      "inference_scope",
      "sandbox_lease_events",
    ],
  });
});

test("/health lists every start feature once both start flags are fully on", async () => {
  const body = await health(true, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_START_IDEMPOTENCY: "on",
  });
  expect(body.contract).toEqual({
    version: API_CONTRACT_VERSION,
    features: [
      "attribution",
      "start_idempotency",
      "expiring_credit_withhold",
      "isolation_requirement",
      "inference_scope",
      "sandbox_lease_events",
    ],
  });
});

test("/health lists chain_continue while PENUMBRA_CHAIN_CONTINUE_ENABLED=1", async () => {
  const body = await health(false, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_CHAIN_CONTINUE_ENABLED: "1",
  });
  expect(body.features?.chain_continue).toBe(true);
  expect(body.contract).toEqual({
    version: API_CONTRACT_VERSION,
    features: [
      "chain_continue",
      "expiring_credit_withhold",
      "isolation_requirement",
      "inference_scope",
      "sandbox_lease_events",
    ],
  });
});

test("/health lists every contract feature once every contract flag is fully on", async () => {
  const body = await health(true, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_START_IDEMPOTENCY: "on",
    PENUMBRA_CHAIN_CONTINUE_ENABLED: "1",
    PENUMBRA_ON_DEMAND_REVIEW: "1",
    PENUMBRA_ARTIFACT_MANIFEST: "1",
    PENUMBRA_CONTENT_REVIEW: "1",
  });
  expect(body.contract).toEqual({
    version: API_CONTRACT_VERSION,
    features: [...CONTRACT_FEATURES],
  });
});

test("the /health features block sends exactly the contract feature keys", async () => {
  const body = await health(true, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_START_IDEMPOTENCY: "on",
    PENUMBRA_CHAIN_CONTINUE_ENABLED: "1",
  });
  expect(Object.keys(featuresOf(body))).toEqual([...CONTRACT_FEATURES]);
});

test("start idempotency in shadow is not advertised: the daemon does not replay yet", async () => {
  const body = await health(false, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_START_IDEMPOTENCY: "shadow",
  });
  expect(body.features?.start_idempotency).toBe("shadow");
  expect(body.contract?.features).toEqual([
    "expiring_credit_withhold",
    "isolation_requirement",
    "inference_scope",
    "sandbox_lease_events",
  ]);
});

test("/health lists both on-demand review features while PENUMBRA_ON_DEMAND_REVIEW=1", async () => {
  const body = await health(false, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_ON_DEMAND_REVIEW: "1",
  });
  expect(body.contract).toEqual({
    version: API_CONTRACT_VERSION,
    features: [
      "expiring_credit_withhold",
      "isolation_requirement",
      "on_demand_review",
      "on_demand_review_isolation",
      "inference_scope",
      "sandbox_lease_events",
    ],
  });
});

const ON_OFF = [false, true] as const;
const MODES = ["off", "shadow", "on"] as const;
const FLAG_COMBINATIONS = ON_OFF.flatMap((attribution) =>
  MODES.flatMap((mode) =>
    ON_OFF.flatMap((chainContinue) =>
      ON_OFF.flatMap((onDemand) =>
        ON_OFF.map((artifactManifest) => ({
          attribution,
          mode,
          chainContinue,
          onDemand,
          artifactManifest,
        })),
      ),
    ),
  ),
);

function flag(on: boolean): string {
  return on ? "1" : "0";
}

test("every flag combination sends its own features block and the contract it implies", async () => {
  for (const combination of FLAG_COMBINATIONS) {
    const { attribution, mode, chainContinue, onDemand, artifactManifest } = combination;
    const body = await health(attribution, {
      PENUMBRA_CONTRACT_HANDSHAKE: "1",
      PENUMBRA_START_IDEMPOTENCY: mode,
      PENUMBRA_CHAIN_CONTINUE_ENABLED: flag(chainContinue),
      PENUMBRA_ON_DEMAND_REVIEW: flag(onDemand),
      PENUMBRA_ARTIFACT_MANIFEST: flag(artifactManifest),
      // On in every combination: it advertises only with the two flags it needs.
      PENUMBRA_CONTENT_REVIEW: "1",
    });
    const features = featuresOf(body);
    expect({ combination, keys: Object.keys(features) }).toEqual({
      combination,
      keys: [...CONTRACT_FEATURES],
    });
    expect({ combination, features }).toEqual({
      combination,
      features: {
        attribution,
        start_idempotency: mode,
        chain_continue: chainContinue,
        expiring_credit_withhold: true,
        isolation_requirement: true,
        on_demand_review: onDemand,
        on_demand_review_isolation: onDemand,
        inference_scope: true,
        sandbox_lease_events: true,
        artifact_manifest: artifactManifest,
        content_review: onDemand && artifactManifest,
      },
    });
    const on: Record<ContractFeature, boolean> = {
      attribution,
      start_idempotency: mode === "on",
      chain_continue: chainContinue,
      expiring_credit_withhold: true,
      isolation_requirement: true,
      on_demand_review: onDemand,
      on_demand_review_isolation: onDemand,
      inference_scope: true,
      sandbox_lease_events: true,
      artifact_manifest: artifactManifest,
      content_review: onDemand && artifactManifest,
    };
    expect({ combination, contract: body.contract }).toEqual({
      combination,
      contract: {
        version: API_CONTRACT_VERSION,
        features: CONTRACT_FEATURES.filter((name) => on[name]),
      },
    });
  }
});

test("/health lists artifact_manifest while PENUMBRA_ARTIFACT_MANIFEST=1 and never while it is off", async () => {
  const on = await health(false, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_ARTIFACT_MANIFEST: "1",
  });
  expect(featuresOf(on)["artifact_manifest"]).toBe(true);
  expect(on.contract?.features).toContain("artifact_manifest");
  const off = await health(false, { PENUMBRA_CONTRACT_HANDSHAKE: "1" });
  expect(featuresOf(off)["artifact_manifest"]).toBe(false);
  expect(off.contract?.features).not.toContain("artifact_manifest");
});

test("/health lists content_review only while the on-demand review, the artifact manifest and the content review flags are all 1", async () => {
  const both = {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_ON_DEMAND_REVIEW: "1",
    PENUMBRA_ARTIFACT_MANIFEST: "1",
  };
  const on = await health(false, { ...both, PENUMBRA_CONTENT_REVIEW: "1" });
  expect(featuresOf(on)["content_review"]).toBe(true);
  expect(on.contract?.features).toContain("content_review");
  for (const env of [
    both,
    { ...both, PENUMBRA_ON_DEMAND_REVIEW: "0", PENUMBRA_CONTENT_REVIEW: "1" },
    { ...both, PENUMBRA_ARTIFACT_MANIFEST: "0", PENUMBRA_CONTENT_REVIEW: "1" },
  ]) {
    const off = await health(false, env);
    expect({ env, value: featuresOf(off)["content_review"] }).toEqual({ env, value: false });
    expect(off.contract?.features).not.toContain("content_review");
  }
});
