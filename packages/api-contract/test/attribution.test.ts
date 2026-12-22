import { ATTRIBUTION_MAX_BYTES, AttributionSchema } from "@penumbra/api-contract";
import { describe, expect, test } from "bun:test";

function byteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

const ENVELOPE = {
  v: 1,
  workspace: "wsp_01JF3K8X0000000000000000AA",
  project: "prj_01JF3K8Y2M5Q7R9T1V3X5Z7B9D",
  session: "ses_01JF3M7C5E7G9J1L3N5Q7S9U1W",
  run: "run_01JF3M7J1L3N5Q7S9U1W3Y5A7C",
  task: "tsk_01JF3M7K2M4P6R8T0V2X4Z6B8D",
  attempt: null,
};

describe("AttributionSchema", () => {
  test("accepts a v1 envelope", () => {
    expect(AttributionSchema.parse(ENVELOPE)).toEqual(ENVELOPE);
    expect(AttributionSchema.parse({ v: 1, workspace: "w", session: "s" })).toEqual({
      v: 1,
      workspace: "w",
      session: "s",
    });
  });

  test("rejects unknown keys", () => {
    expect(AttributionSchema.safeParse({ ...ENVELOPE, tenant: "t1" }).success).toBe(false);
  });

  test("rejects an envelope over 512 bytes", () => {
    const long = "a".repeat(64);
    const largestLegal = {
      v: 1,
      workspace: long,
      project: long,
      session: long,
      run: long,
      task: long,
      attempt: long,
    };
    expect(byteLength(largestLegal)).toBeLessThanOrEqual(ATTRIBUTION_MAX_BYTES);
    expect(AttributionSchema.safeParse(largestLegal).success).toBe(true);

    const oversized = { ...largestLegal, session: "s".repeat(200) };
    expect(byteLength(oversized)).toBeGreaterThan(ATTRIBUTION_MAX_BYTES);
    expect(AttributionSchema.safeParse(oversized).success).toBe(false);
  });

  test("rejects ids with spaces or slashes", () => {
    for (const bad of ["has space", "a/b", "../etc", "", "x".repeat(65), "tab\tid", "é"]) {
      expect(AttributionSchema.safeParse({ ...ENVELOPE, session: bad }).success).toBe(false);
    }
    expect(AttributionSchema.safeParse({ ...ENVELOPE, run: "a b" }).success).toBe(false);
  });

  test("rejects a missing or wrong version", () => {
    const { v: _v, ...noVersion } = ENVELOPE;
    expect(AttributionSchema.safeParse(noVersion).success).toBe(false);
    expect(AttributionSchema.safeParse({ ...ENVELOPE, v: 2 }).success).toBe(false);
  });
});
