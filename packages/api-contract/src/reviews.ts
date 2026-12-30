import { z } from "zod";

import { AttributionSchema } from "./attribution.js";
import { ReviewTargetSchema } from "./completion-evidence.js";
import { IsolationRequirementSchema } from "./handoffs.js";
import { InferenceScopeSchema } from "./inference-scope.js";

/**
 * POST /reviews (PENUMBRA_ON_DEMAND_REVIEW): an independent review of one
 * completed implementer handoff, started on request through the
 * post-implementation review path. `Idempotency-Key` is required.
 * `target.base` is the base of the reviewed diff (`git diff base head`);
 * only `target.head` is compared with the implementer's attested head.
 * `attribution` follows the start routes' rules. `isolation_requirement`
 * has the POST /chains/start semantics: the reviewer chain and its hops carry
 * it, and it cannot lower the implementer handoff's requirement.
 * `inference_scope` likewise: a local_only review runs on a local reviewer seat.
 */
export const OnDemandReviewRequestSchema = z.strictObject({
  implementer_handoff: z.string().min(1),
  target: ReviewTargetSchema,
  attribution: AttributionSchema.optional(),
  isolation_requirement: IsolationRequirementSchema.optional(),
  inference_scope: InferenceScopeSchema.optional(),
});
export type OnDemandReviewRequest = z.infer<typeof OnDemandReviewRequestSchema>;

/** 201 on the first request; the same body under the same key replays it as 200. */
export const OnDemandReviewResponseSchema = z.object({
  lane_id: z.string().min(1),
  reviewer_handoff: z.string().min(1),
  reviewer_agent: z.string().min(1),
  conversation_id: z.string().min(1),
});
export type OnDemandReviewResponse = z.infer<typeof OnDemandReviewResponseSchema>;

/** The typed 409 codes, in the order the checks run. */
export const ON_DEMAND_REVIEW_REFUSAL_CODES = [
  "not_eligible",
  "lane_closed",
  "round_limit",
  "target_moved",
  "review_active",
  "no_independent_reviewer",
] as const;
export const OnDemandReviewRefusalCodeSchema = z.enum(ON_DEMAND_REVIEW_REFUSAL_CODES);
export type OnDemandReviewRefusalCode = z.infer<typeof OnDemandReviewRefusalCodeSchema>;

const LaneGateStatusSchema = z.enum(["passed", "failed", "skipped", "review_debt"]);

export const OnDemandReviewRefusalSchema = z.object({
  error: z.object({
    code: OnDemandReviewRefusalCodeSchema,
    message: z.string(),
    // Only on lane_closed: the closed lane and the gate it was closed with.
    detail: z.object({ lane_id: z.string(), gate_status: LaneGateStatusSchema }).optional(),
  }),
});
export type OnDemandReviewRefusal = z.infer<typeof OnDemandReviewRefusalSchema>;

/** Daemon-only event recorded beside the lane link: the reviewer the request chose. */
export const REVIEW_REQUEST_EVENT = "dispatch.review_request";
export const ReviewRequestEventMetaSchema = z.strictObject({
  lane_id: z.string().min(1),
  reviewer_agent: z.string().min(1),
});
