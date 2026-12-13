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
