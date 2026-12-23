import {
  API_CONTRACT_VERSION,
  CONTRACT_FEATURES,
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
  return HealthResponseSchema.parse(await res.json());
}

test("/health has no contract block while PENUMBRA_CONTRACT_HANDSHAKE is unset or 0", async () => {
  const unset: Record<string, string>[] = [{}, { PENUMBRA_CONTRACT_HANDSHAKE: "0" }];
  for (const env of unset) {
    const body = await health(true, { ...env, PENUMBRA_START_IDEMPOTENCY: "on" });
    expect(Object.keys(body)).not.toContain("contract");
  }
});

test("/health reports the contract version and no features while the start flags are off", async () => {
  const body = await health(false, { PENUMBRA_CONTRACT_HANDSHAKE: "1" });
  expect(body.contract).toEqual({ version: API_CONTRACT_VERSION, features: [] });
});

test("/health lists every start feature once both start flags are fully on", async () => {
  const body = await health(true, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_START_IDEMPOTENCY: "on",
  });
  expect(body.contract).toEqual({
    version: API_CONTRACT_VERSION,
    features: ["attribution", "start_idempotency"],
  });
});

test("/health lists chain_continue while PENUMBRA_CHAIN_CONTINUE_ENABLED=1", async () => {
  const body = await health(false, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_CHAIN_CONTINUE_ENABLED: "1",
  });
  expect(body.features?.chain_continue).toBe(true);
  expect(body.contract).toEqual({ version: API_CONTRACT_VERSION, features: ["chain_continue"] });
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

test("start idempotency in shadow is not advertised: the daemon does not replay yet", async () => {
  const body = await health(false, {
    PENUMBRA_CONTRACT_HANDSHAKE: "1",
    PENUMBRA_START_IDEMPOTENCY: "shadow",
  });
  expect(body.features?.start_idempotency).toBe("shadow");
  expect(body.contract?.features).toEqual([]);
});

test("contract features agree with the features block for every flag combination", async () => {
  for (const attribution of [false, true]) {
    for (const mode of ["off", "shadow", "on"]) {
      for (const chainContinue of ["0", "1"]) {
        const body = await health(attribution, {
          PENUMBRA_CONTRACT_HANDSHAKE: "1",
          PENUMBRA_START_IDEMPOTENCY: mode,
          PENUMBRA_CHAIN_CONTINUE_ENABLED: chainContinue,
        });
        const listed = body.contract?.features ?? [];
        expect(
          listed.every((name) => (CONTRACT_FEATURES as readonly string[]).includes(name)),
        ).toBe(true);
        expect(listed.includes("attribution")).toBe(body.features?.attribution === true);
        expect(listed.includes("start_idempotency")).toBe(
          body.features?.start_idempotency === "on",
        );
        expect(listed.includes("chain_continue")).toBe(body.features?.chain_continue === true);
      }
    }
  }
});
