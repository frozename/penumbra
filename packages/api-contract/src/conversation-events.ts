import { z } from "zod";

export const CONVERSATION_EVENTS_DEFAULT_LIMIT = 500;
export const CONVERSATION_EVENTS_MAX_LIMIT = 1000;

/**
 * Opaque position in a conversation's durable transcript: the t0_events rowid,
 * zero-padded to 20 digits. Cursors order by insertion, not by the
 * worker-supplied `ts`, so string and numeric comparison agree.
 */
export const ConversationEventCursorSchema = z.string().regex(/^\d{20}$/);
export type ConversationEventCursor = z.infer<typeof ConversationEventCursorSchema>;

export const ConversationEventSchema = z
  .object({
    cursor: ConversationEventCursorSchema,
    event_id: z.string(),
    event_type: z.string(),
    ts: z.string(),
    ingest_ts: z.string(),
    handoff_id: z.string().nullable(),
    source: z.string(),
    source_detail: z.string().nullable(),
    payload: z.unknown(),
  })
  .loose();
export type ConversationEvent = z.infer<typeof ConversationEventSchema>;

/** `types` is a comma-separated event_type list, applied before `limit`. */
export const ConversationEventsQuerySchema = z
  .object({
    after: ConversationEventCursorSchema.optional(),
    limit: z.coerce
      .number()
      .int()
      .positive()
      .default(CONVERSATION_EVENTS_DEFAULT_LIMIT)
      .transform((limit) => Math.min(limit, CONVERSATION_EVENTS_MAX_LIMIT)),
    types: z.string().optional(),
  })
  .strict();
export type ConversationEventsQuery = z.infer<typeof ConversationEventsQuerySchema>;

/** The stream resumes from `Last-Event-ID` when present, else from `after`. */
export const ConversationEventsStreamQuerySchema = z
  .object({
    after: ConversationEventCursorSchema.optional(),
    types: z.string().optional(),
  })
  .strict();
export type ConversationEventsStreamQuery = z.infer<typeof ConversationEventsStreamQuerySchema>;

/**
 * `next_cursor` is the cursor of the last event in the page, or the request's
 * `after` when the page is empty (null when neither exists). `gap: true` means
 * `after` is older than every retained row of the conversation, so retention
 * may have pruned rows the caller never received; the page then starts at the
 * oldest retained row.
 */
export const ConversationEventsResponseSchema = z.object({
  events: z.array(ConversationEventSchema),
  next_cursor: ConversationEventCursorSchema.nullable(),
  has_more: z.boolean(),
  oldest_retained_cursor: ConversationEventCursorSchema.nullable(),
  gap: z.boolean().optional(),
});
export type ConversationEventsResponse = z.infer<typeof ConversationEventsResponseSchema>;
