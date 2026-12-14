import { getScopedWorkEnv } from "@penumbra/config";
import { expect, test } from "bun:test";

import { buildMatches as f } from "@src/commands/verify-build-identity.js";
test("archive and manifest", () => {
  const h = "a".repeat(40);
  expect(f(h, h, { commit: h })).toBe(true);
  expect(f(h, h + "\n", { commit: h })).toBe(true);
  for (const obj of [null, [], {}, Object.create({ commit: h }), { commit: "b".repeat(40) }])
    expect(f(h, h, obj)).toBe(false);
  for (const bad of ["", h + "\n\n", h + " ", h.slice(1), h.toUpperCase(), "$Format:%H$"])
    expect(f(h, bad, { commit: h })).toBe(false);
  expect(f("x", "x", { commit: "x" })).toBe(false);
});

test("scoped runners opt in explicitly and validate pinned daemon builds", () => {
  const pin = "a".repeat(40);
  expect(getScopedWorkEnv({}).segments).toBe(false);
  expect(getScopedWorkEnv({ PENUMBRA_SCOPED_SEGMENTS: "0" }).segments).toBe(false);
  expect(
    getScopedWorkEnv({ PENUMBRA_SCOPED_SEGMENTS: "1", PENUMBRA_IMPLEMENT_DAEMON_COMMIT: pin }),
  ).toEqual({ segments: true, expected: pin, poolDefer: false });
  expect(getScopedWorkEnv({ PENUMBRA_SCOPED_POOL_DEFER: "1" }).poolDefer).toBe(true);
  expect(() => getScopedWorkEnv({ PENUMBRA_SCOPED_POOL_DEFER: "true" })).toThrow();
  expect(() => getScopedWorkEnv({ PENUMBRA_SCOPED_SEGMENTS: "true" })).toThrow();
  expect(() => getScopedWorkEnv({ PENUMBRA_IMPLEMENT_DAEMON_COMMIT: "" })).toThrow();
  expect(() => getScopedWorkEnv({ PENUMBRA_IMPLEMENT_DAEMON_COMMIT: "main" })).toThrow();
});
