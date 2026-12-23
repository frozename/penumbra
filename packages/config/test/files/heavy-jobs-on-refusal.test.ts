import { describe, expect, test } from "bun:test";

import { HeavyJobsRemoteConfigSchema } from "@src/files/agents.js";

describe("heavy_jobs.remote.on_refusal (#713)", () => {
  test("absent by default: the schema parses without an on_refusal key", () => {
    const parsed = HeavyJobsRemoteConfigSchema.safeParse({
      enabled: true,
      backend: "testhost",
      command: ["testhost-run"],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.on_refusal).toBeUndefined();
  });

  test("accepts local and block", () => {
    for (const onRefusal of ["local", "block"] as const) {
      const parsed = HeavyJobsRemoteConfigSchema.safeParse({
        enabled: true,
        backend: "testhost",
        command: ["testhost-run"],
        on_refusal: onRefusal,
      });
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.on_refusal).toBe(onRefusal);
    }
  });

  test("rejects any other value", () => {
    const parsed = HeavyJobsRemoteConfigSchema.safeParse({
      enabled: true,
      backend: "testhost",
      command: ["testhost-run"],
      on_refusal: "ask-human",
    });
    expect(parsed.success).toBe(false);
  });
});
