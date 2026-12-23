import { describe, expect, it } from "bun:test";

import {
  CONVERSATION_EVENTS_DEFAULT_LIMIT,
  CONVERSATION_EVENTS_MAX_LIMIT,
  ConversationEventCursorSchema,
  ConversationEventSchema,
  ConversationEventsQuerySchema,
  ConversationEventsResponseSchema,
  ConversationEventsStreamQuerySchema,
} from "../src/conversation-events.js";
import { ConversationEventsResponseSchema as IndexExport } from "../src/index.js";

const PAGE_FIXTURE = {
  events: [
    {
      cursor: "00000000000004812240",
      event_id: "5b0e1c9a-7d2f-4e3a-b1c0-9f8e7d6c5b4a",
      event_type: "agent-tool-use",
      ts: "2026-12-14T16:31:07.210Z",
      ingest_ts: "2026-12-14T16:31:07.402Z",
      handoff_id: "7f2d9c64-0000-4000-8000-000000000001",
      source: "agentchat",
      source_detail: "fixture-seat",
      payload: { tool_call_id: "call_19" },
    },
  ],
  next_cursor: "00000000000004812240",
  has_more: true,
  oldest_retained_cursor: "00000000000003100417",
};

describe("conversation event cursor", () => {
  it("accepts a zero-padded 20-digit rowid", () => {
    expect(ConversationEventCursorSchema.safeParse("00000000000000000042").success).toBe(true);
  });

  it.each(["42", "0000000000000000042", "000000000000000000042", "-0000000000000000042", "abc"])(
    "rejects %s",
    (value) => {
      expect(ConversationEventCursorSchema.safeParse(value).success).toBe(false);
    },
  );
});

describe("conversation events page contract", () => {
  it("the documented page example parses and is exported from the package index", () => {
    expect(ConversationEventsResponseSchema.parse(PAGE_FIXTURE)).toEqual(PAGE_FIXTURE);
    expect(IndexExport).toBe(ConversationEventsResponseSchema);
  });

  it("gap is optional and next_cursor and oldest_retained_cursor are nullable", () => {
    const empty = { events: [], next_cursor: null, has_more: false, oldest_retained_cursor: null };
    expect(ConversationEventsResponseSchema.parse(empty)).toEqual(empty);
    expect(ConversationEventsResponseSchema.parse({ ...empty, gap: true }).gap).toBe(true);
  });

  it("an event is loose: an additive field survives parsing", () => {
    const parsed = ConversationEventSchema.parse({ ...PAGE_FIXTURE.events[0], provider: "x" });
    expect(parsed.provider).toBe("x");
  });

  it("an event carries a null handoff_id and source_detail", () => {
    const parsed = ConversationEventSchema.parse({
      ...PAGE_FIXTURE.events[0],
      handoff_id: null,
      source_detail: null,
    });
    expect(parsed.handoff_id).toBeNull();
    expect(parsed.source_detail).toBeNull();
  });
});

describe("conversation events query contract", () => {
  it("defaults the limit to 500", () => {
    expect(ConversationEventsQuerySchema.parse({}).limit).toBe(CONVERSATION_EVENTS_DEFAULT_LIMIT);
    expect(CONVERSATION_EVENTS_DEFAULT_LIMIT).toBe(500);
  });

  it("caps a limit above the maximum at 1000", () => {
    expect(ConversationEventsQuerySchema.parse({ limit: "5000" }).limit).toBe(
      CONVERSATION_EVENTS_MAX_LIMIT,
    );
    expect(CONVERSATION_EVENTS_MAX_LIMIT).toBe(1000);
    expect(ConversationEventsQuerySchema.parse({ limit: "7" }).limit).toBe(7);
  });

  it.each(["0", "-1", "1.5", "abc", ""])("rejects limit %s", (limit) => {
    expect(ConversationEventsQuerySchema.safeParse({ limit }).success).toBe(false);
  });

  it("rejects an after that is not a cursor and an unknown key", () => {
    expect(ConversationEventsQuerySchema.safeParse({ after: "12" }).success).toBe(false);
    expect(ConversationEventsQuerySchema.safeParse({ offset: "1" }).success).toBe(false);
  });

  it("the stream query takes after and types only", () => {
    expect(
      ConversationEventsStreamQuerySchema.parse({
        after: "00000000000000000001",
        types: "agent-response",
      }),
    ).toEqual({ after: "00000000000000000001", types: "agent-response" });
    expect(ConversationEventsStreamQuerySchema.safeParse({ limit: "5" }).success).toBe(false);
  });
});
