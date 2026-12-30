import { expect, test } from "bun:test";

import * as envMod from "../src/env.js";

test("ENV_REGISTRY registers PENUMBRA_ARTIFACT_MANIFEST as an off-by-default 0|1 flag", () => {
  const entry = envMod.ENV_REGISTRY.PENUMBRA_ARTIFACT_MANIFEST;
  expect(entry).toBeDefined();
  expect(entry?.default).toBe("0");
  expect(entry?.description).toBeTruthy();
  expect(entry?.isSensitive).not.toBe(true);
  expect(entry?.schema.safeParse("0").success).toBe(true);
  expect(entry?.schema.safeParse("1").success).toBe(true);
  expect(entry?.schema.safeParse("true").success).toBe(false);
});
