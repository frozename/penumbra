import { expect, test } from "bun:test";

import * as envMod from "../src/env.js";

test("ENV_REGISTRY registers PENUMBRA_START_IDEMPOTENCY as an off-by-default off|shadow|on flag", () => {
  const entry = envMod.ENV_REGISTRY.PENUMBRA_START_IDEMPOTENCY;
  expect(entry).toBeDefined();
  expect(entry?.default).toBe("off");
  expect(entry?.description).toBeTruthy();
  expect(entry?.isSensitive).not.toBe(true);
  for (const value of ["off", "shadow", "on"]) {
    expect(entry?.schema.safeParse(value).success).toBe(true);
  }
  for (const value of ["1", "true", "ON", ""]) {
    expect(entry?.schema.safeParse(value).success).toBe(false);
  }
});
