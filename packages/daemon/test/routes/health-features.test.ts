import { HealthResponseSchema } from "@penumbra/api-contract";
import { afterEach, expect, test } from "bun:test";

import { type AttributionDaemon, startAttributionDaemon } from "../helpers/attribution-daemon.js";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

async function features(flag: boolean): Promise<unknown> {
  daemon = startAttributionDaemon({ flag });
  const res = await daemon.fetch("/health");
  expect(res.status).toBe(200);
  const body = HealthResponseSchema.parse(await res.json());
  return body.features;
}

test("/health reports features.attribution false while PENUMBRA_START_ATTRIBUTION is unset", async () => {
  expect(await features(false)).toEqual({ attribution: false });
});

test("/health reports features.attribution true once PENUMBRA_START_ATTRIBUTION=1", async () => {
  expect(await features(true)).toEqual({ attribution: true });
});
