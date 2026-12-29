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
  expect(body.features?.["isolation_requirement"]).toBe(true);
  expect(body.contract).toEqual({
    version: API_CONTRACT_VERSION,
    features: ["expiring_credit_withhold", "isolation_requirement"],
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
    features: ["chain_continue", "expiring_credit_withhold", "isolation_requirement"],
  });
});

test("/health lists every contract feature once every contract flag is fully on", async () => {
  const body = await health(true, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_START_IDEMPOTENCY: "on",
    PENUMBRA_CHAIN_CONTINUE_ENABLED: "1",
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
  expect(body.contract?.features).toEqual(["expiring_credit_withhold", "isolation_requirement"]);
});

test("every flag combination sends its own features block and the contract it implies", async () => {
  for (const attribution of [false, true]) {
    for (const mode of ["off", "shadow", "on"] as const) {
      for (const chainContinue of [false, true]) {
        const body = await health(attribution, {
          PENUMBRA_CONTRACT_HANDSHAKE: "1",
          PENUMBRA_START_IDEMPOTENCY: mode,
          PENUMBRA_CHAIN_CONTINUE_ENABLED: chainContinue ? "1" : "0",
        });
        const combination = { attribution, mode, chainContinue };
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
          },
        });
        const on: Record<ContractFeature, boolean> = {
          attribution,
          start_idempotency: mode === "on",
          chain_continue: chainContinue,
          expiring_credit_withhold: true,
          isolation_requirement: true,
        };
        expect({ combination, contract: body.contract }).toEqual({
          combination,
          contract: {
            version: API_CONTRACT_VERSION,
            features: CONTRACT_FEATURES.filter((name) => on[name]),
          },
        });
      }
    }
  }
});
