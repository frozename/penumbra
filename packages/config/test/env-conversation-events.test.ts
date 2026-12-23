import { describe, expect, test } from "bun:test";

import { isConversationEventsEnabled, parseEnv } from "../src/env.js";

describe("isConversationEventsEnabled", () => {
  test("is off when the key is unset", () => {
    expect(isConversationEventsEnabled({})).toBe(false);
  });

  test("is off for 0 and for the empty-string opt-out", () => {
    expect(isConversationEventsEnabled({ PENUMBRA_CONVERSATION_EVENTS: "0" })).toBe(false);
    expect(isConversationEventsEnabled({ PENUMBRA_CONVERSATION_EVENTS: "" })).toBe(false);
  });

  test("is on for 1", () => {
    expect(isConversationEventsEnabled({ PENUMBRA_CONVERSATION_EVENTS: "1" })).toBe(true);
  });

  test("rejects a malformed value with the key name", () => {
    expect(() => isConversationEventsEnabled({ PENUMBRA_CONVERSATION_EVENTS: "on" })).toThrow(
      /PENUMBRA_CONVERSATION_EVENTS/,
    );
  });

  test("the boot-time env parse rejects a malformed value", () => {
    expect(() => parseEnv({ PENUMBRA_CONVERSATION_EVENTS: "2" })).toThrow(
      /PENUMBRA_CONVERSATION_EVENTS/,
    );
  });

  test("an unrelated malformed key does not break the flag", () => {
    expect(
      isConversationEventsEnabled({
        PENUMBRA_CONVERSATION_EVENTS: "1",
        PENUMBRA_JOB_MEMORY_MAX: "not-a-size",
      }),
    ).toBe(true);
  });
});
