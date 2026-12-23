import { z } from "zod";

// WP-016: a follow-up turn on a conversation whose handoffs are all terminal.
// `require` refuses the turn unless the prior agent session can be resumed;
// `prefer` resumes when it can and otherwise replays the earlier turns into a
// fresh session; `never` always replays.
export const ResumeModeSchema = z.enum(["require", "prefer", "never"]);
export type ResumeMode = z.infer<typeof ResumeModeSchema>;

// What the daemon planned when it created the turn. The adapter reports what
// actually happened in an acp.session.continue event.
export const ContinuationPlanSchema = z.enum(["resume", "replay"]);
export type ContinuationPlan = z.infer<typeof ContinuationPlanSchema>;

export const ContinuationReasonSchema = z.enum([
  "resume_not_requested",
  "no_agent_session",
  "agent_without_session_load",
  "agent_changed",
  "session_load_failed",
  "adapter_without_session_load",
]);
export type ContinuationReason = z.infer<typeof ContinuationReasonSchema>;

/**
 * Presented on a handoff row created by POST /conversations/:id/turns. Not a
 * handoffs column: the daemon records the plan as the creation-time
 * dispatch.continuation event and attaches it to every row it serves, which is
 * how the claiming worker learns which agent session to resume. A replay is
 * built by that worker from the conversation's earlier turns, so the plan
 * stays far below the dispatch event meta cap.
 */
export const HandoffContinuationSchema = z.strictObject({
  v: z.literal(1),
  continues_handoff_id: z.string().min(1),
  resume: ResumeModeSchema,
  agent: z.string().min(1).max(200),
  agent_session_id: z.string().min(1).max(512).nullable(),
  planned: ContinuationPlanSchema,
  reason: ContinuationReasonSchema.nullable(),
});
export type HandoffContinuation = z.infer<typeof HandoffContinuationSchema>;

export const AcpSessionContinueOutcomeSchema = z.enum(["resumed", "replayed", "refused"]);
export type AcpSessionContinueOutcome = z.infer<typeof AcpSessionContinueOutcomeSchema>;

export const AcpSessionContinueEventMetaSchema = z.object({
  adapter: z.string().min(1),
  outcome: AcpSessionContinueOutcomeSchema,
  continues_handoff_id: z.string().min(1),
  reason: ContinuationReasonSchema.optional(),
  session_id: z.string().optional(),
  replayed_turns: z.number().int().nonnegative().optional(),
  omitted_turns: z.number().int().nonnegative().optional(),
  // Earlier turns left out of a replay because they tripped the recall
  // prompt-injection scan.
  scanned_out_turns: z.number().int().nonnegative().optional(),
  // The earlier turns could not be read, so the fresh session got none.
  replay_unavailable: z.literal(true).optional(),
});
export type AcpSessionContinueEventMeta = z.infer<typeof AcpSessionContinueEventMetaSchema>;
