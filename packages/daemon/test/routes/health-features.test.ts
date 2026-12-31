import { HealthResponseSchema } from "@penumbra/api-contract";
import { afterEach, expect, test } from "bun:test";

import { type AttributionDaemon, startAttributionDaemon } from "../helpers/attribution-daemon.js";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

async function features(flag: boolean, env: Record<string, string> = {}): Promise<unknown> {
  daemon = startAttributionDaemon({ flag, env });
  const res = await daemon.fetch("/health");
  expect(res.status).toBe(200);
  const body = HealthResponseSchema.parse(await res.json());
  return body.features;
}

test("/health reports features.attribution false while PENUMBRA_START_ATTRIBUTION is unset", async () => {
  expect(await features(false)).toEqual({
    attribution: false,
    start_idempotency: "off",
    chain_continue: false,
    expiring_credit_withhold: true,
    isolation_requirement: true,
    on_demand_review: false,
    on_demand_review_isolation: false,
    inference_scope: true,
    sandbox_lease_events: true,
    artifact_manifest: false,
    content_review: false,
  });
});

test("/health reports features.attribution true once PENUMBRA_START_ATTRIBUTION=1", async () => {
  expect(await features(true)).toEqual({
    attribution: true,
    start_idempotency: "off",
    chain_continue: false,
    expiring_credit_withhold: true,
    isolation_requirement: true,
    on_demand_review: false,
    on_demand_review_isolation: false,
    inference_scope: true,
    sandbox_lease_events: true,
    artifact_manifest: false,
    content_review: false,
  });
});

test("/health reports features.start_idempotency as PENUMBRA_START_IDEMPOTENCY selects it", async () => {
  for (const mode of ["shadow", "on", "off"]) {
    daemon?.stop();
    expect(await features(false, { PENUMBRA_START_IDEMPOTENCY: mode })).toEqual({
      attribution: false,
      start_idempotency: mode,
      chain_continue: false,
      expiring_credit_withhold: true,
      isolation_requirement: true,
      on_demand_review: false,
      on_demand_review_isolation: false,
      inference_scope: true,
      sandbox_lease_events: true,
      artifact_manifest: false,
      content_review: false,
    });
  }
});

test("/health reports features.chain_continue once PENUMBRA_CHAIN_CONTINUE_ENABLED=1", async () => {
  expect(await features(false, { PENUMBRA_CHAIN_CONTINUE_ENABLED: "1" })).toEqual({
    attribution: false,
    start_idempotency: "off",
    chain_continue: true,
    expiring_credit_withhold: true,
    isolation_requirement: true,
    on_demand_review: false,
    on_demand_review_isolation: false,
    inference_scope: true,
    sandbox_lease_events: true,
    artifact_manifest: false,
    content_review: false,
  });
});

test("/health always reports features.expiring_credit_withhold: starts accept the withhold field", async () => {
  for (const flag of [false, true]) {
    daemon?.stop();
    const reported = (await features(flag)) as Record<string, unknown>;
    expect(reported["expiring_credit_withhold"]).toBe(true);
  }
});

test("/health always reports features.isolation_requirement: starts honour the isolation_requirement field", async () => {
  for (const flag of [false, true]) {
    daemon?.stop();
    const reported = (await features(flag)) as Record<string, unknown>;
    expect(reported["isolation_requirement"]).toBe(true);
  }
});

test("/health reports both on-demand review features only once PENUMBRA_ON_DEMAND_REVIEW=1", async () => {
  expect(await features(false, { PENUMBRA_ON_DEMAND_REVIEW: "1" })).toEqual({
    attribution: false,
    start_idempotency: "off",
    chain_continue: false,
    expiring_credit_withhold: true,
    isolation_requirement: true,
    on_demand_review: true,
    on_demand_review_isolation: true,
    inference_scope: true,
    sandbox_lease_events: true,
    artifact_manifest: false,
    content_review: false,
  });
});

test("/health always reports features.inference_scope: starts, task filings and reviews honour the field", async () => {
  for (const flag of [false, true]) {
    daemon?.stop();
    const reported = (await features(flag)) as Record<string, unknown>;
    expect(reported["inference_scope"]).toBe(true);
  }
});

test("/health always reports features.sandbox_lease_events: workers may post the lease events", async () => {
  for (const flag of [false, true]) {
    daemon?.stop();
    const reported = (await features(flag)) as Record<string, unknown>;
    expect(reported["sandbox_lease_events"]).toBe(true);
  }
});

test("/health reports features.artifact_manifest only while PENUMBRA_ARTIFACT_MANIFEST=1", async () => {
  for (const [env, expected] of [
    [{}, false],
    [{ PENUMBRA_ARTIFACT_MANIFEST: "0" }, false],
    [{ PENUMBRA_ARTIFACT_MANIFEST: "1" }, true],
  ] as const) {
    daemon?.stop();
    const reported = (await features(false, env)) as Record<string, unknown>;
    expect({ env, value: reported["artifact_manifest"] }).toEqual({ env, value: expected });
  }
});

test("/health reports features.content_review only while the on-demand review, the artifact manifest and the content review flags are all 1", async () => {
  const on = { PENUMBRA_ON_DEMAND_REVIEW: "1", PENUMBRA_ARTIFACT_MANIFEST: "1" };
  for (const [env, expected] of [
    [{}, false],
    [{ PENUMBRA_CONTENT_REVIEW: "1" }, false],
    [{ ...on, PENUMBRA_CONTENT_REVIEW: "0" }, false],
    [{ PENUMBRA_ON_DEMAND_REVIEW: "1", PENUMBRA_CONTENT_REVIEW: "1" }, false],
    [{ PENUMBRA_ARTIFACT_MANIFEST: "1", PENUMBRA_CONTENT_REVIEW: "1" }, false],
    [{ ...on, PENUMBRA_CONTENT_REVIEW: "1" }, true],
  ] as const) {
    daemon?.stop();
    const reported = (await features(false, env)) as Record<string, unknown>;
    expect({ env, value: reported["content_review"] }).toEqual({ env, value: expected });
  }
});
