import { z } from "zod";

import { AttributionSchema } from "./attribution.js";
import { ChainStartResponseSchema } from "./chains.js";
import {
  ContinuationPlanSchema,
  ContinuationReasonSchema,
  ResumeModeSchema,
} from "./continuation.js";

export const CONVERSATION_TURN_MESSAGE_MAX = 100_000;

/**
 * POST /conversations/:id/turns (PENUMBRA_CHAIN_CONTINUE_ENABLED). Everything
 * else the turn needs (agent, project, worktree base, trust, task type) comes
 * from the conversation's latest handoff, so the body cannot redirect it.
 * `attribution` follows the start routes' rules: shared token only, ignored
 * unless PENUMBRA_START_ATTRIBUTION is on.
 */
export const ConversationTurnRequestSchema = z.strictObject({
  message: z.string().trim().min(1).max(CONVERSATION_TURN_MESSAGE_MAX),
  resume: ResumeModeSchema.default("prefer"),
  attribution: AttributionSchema.optional(),
});
export type ConversationTurnRequest = z.infer<typeof ConversationTurnRequestSchema>;

export const ConversationTurnContinuationSchema = z.strictObject({
  continues_handoff_id: z.string().min(1),
  resume: ResumeModeSchema,
  planned: ContinuationPlanSchema,
  agent_session_id: z.string().nullable(),
  reason: ContinuationReasonSchema.nullable(),
});
export type ConversationTurnContinuation = z.infer<typeof ConversationTurnContinuationSchema>;

export const ConversationTurnResponseSchema = ChainStartResponseSchema.extend({
  continuation: ConversationTurnContinuationSchema,
});
export type ConversationTurnResponse = z.infer<typeof ConversationTurnResponseSchema>;
