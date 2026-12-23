import {
  ChainStartResponseSchema,
  DispatchEventKindSchema,
  HealthResponseSchema,
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyKeySchema,
  StartIdempotencyModeSchema,
  TaskCreateResponseSchema,
} from "@penumbra/api-contract";
import { describe, expect, test } from "bun:test";

describe("IdempotencyKeySchema", () => {
  test("accepts 16 to 128 characters of [A-Za-z0-9_-]", () => {
    for (const key of [
      "a".repeat(16),
      "Z".repeat(128),
      "run-7b1f0c2e94a34d68b5c3",
      "A_b-0123456789xyz",
    ]) {
      expect(IdempotencyKeySchema.safeParse(key).success).toBe(true);
    }
  });

  test("rejects keys that are too short, too long or use other characters", () => {
    for (const key of [
      "",
      "a".repeat(15),
      "a".repeat(129),
      "has space-0123456789",
      "slash/0123456789abcd",
      "dot.0123456789abcdef",
      "colon:0123456789abcd",
      "é".repeat(16),
    ]) {
      expect(IdempotencyKeySchema.safeParse(key).success).toBe(false);
    }
  });

  test("the header is Idempotency-Key", () => {
    expect(IDEMPOTENCY_KEY_HEADER).toBe("Idempotency-Key");
  });
});

describe("idempotent start responses", () => {
  test("ChainStartResponse and TaskCreateResponse carry an optional idempotent flag", () => {
    expect(
      ChainStartResponseSchema.parse({ conversation_id: "c", handoff_id: "h", idempotent: true })
        .idempotent,
    ).toBe(true);
    expect(
      ChainStartResponseSchema.parse({ conversation_id: "c", handoff_id: "h" }).idempotent,
    ).toBeUndefined();
    expect(TaskCreateResponseSchema.parse({ task_id: "t", idempotent: true }).idempotent).toBe(
      true,
    );
    expect(TaskCreateResponseSchema.safeParse({ task_id: "t", idempotent: "yes" }).success).toBe(
      false,
    );
  });

  test("health features report the start idempotency mode", () => {
    expect(StartIdempotencyModeSchema.options).toEqual(["off", "shadow", "on"]);
    expect(
      HealthResponseSchema.parse({
        status: "ok",
        features: { attribution: false, start_idempotency: "shadow" },
      }).features,
    ).toEqual({ attribution: false, start_idempotency: "shadow" });
    expect(
      HealthResponseSchema.safeParse({ status: "ok", features: { start_idempotency: "1" } })
        .success,
    ).toBe(false);
  });

  test("the shadow decision is a dispatch event kind", () => {
    expect(DispatchEventKindSchema.safeParse("start.idempotency_shadow").success).toBe(true);
  });
});
