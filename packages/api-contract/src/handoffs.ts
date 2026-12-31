import { z } from "zod";

import { AttributionIdSchema, AttributionSchema } from "./attribution.js";
import { HandoffContinuationSchema } from "./continuation.js";
import {
  DispatchRecommendedActionSchema,
  DispatchReliabilityStatusSchema,
} from "./dispatch-audit.js";
import { ExpiringCreditSchema } from "./expiring-credit.js";
import { InferenceScopeSchema } from "./inference-scope.js";
import { PermissionProfileSchema } from "./permissions.js";

export const HandoffStatusSchema = z.enum([
  "pending",
  "approved",
  "redirected",
  "rejected",
  "dispatched",
  "completed",
  "failed",
  "expired",
]);
export type HandoffStatus = z.infer<typeof HandoffStatusSchema>;

const NumericBoolean = z.preprocess((v) => (v === 1 ? true : v === 0 ? false : v), z.boolean());

// #713: the dispatcher's isolation intent for a handoff. "t1_required" means a
// sandbox refusal must never fall back to running the command on the host.
export const IsolationRequirementSchema = z.enum(["none", "t1_required"]);
export type IsolationRequirement = z.infer<typeof IsolationRequirementSchema>;

// Additive terminal marker beside `status`: the dispatch ended because a
// required isolation could not be met, not because the check itself failed.
export const IsolationStateSchema = z.enum(["blocked_isolation", "blocked_isolation_timeout"]);
export type IsolationState = z.infer<typeof IsolationStateSchema>;

export const HandoffRowSchema = z
  .object({
    handoff_id: z.string(),
    ts: z.string(),
    project_id: z.string().nullable(),
    conversation_id: z.string(),
    from_agent: z.string(),
    to_agent: z.string(),
    to_role: z.string().nullable(),
    requested_agent: z.string().nullable().optional(),
    routing_resolution_reason: z.string().nullable().optional(),
    message: z.string(),
    status: HandoffStatusSchema,
    resolved_by: z.string().nullable(),
    resolved_at: z.string().nullable(),
    redirected_to: z.string().nullable(),
    resolution_reason: z.string().nullable(),
    triggered_by_event_id: z.string().nullable(),
    chain_max_hops: z.number().int().nullable(),
    chain_trust_mode: z.enum(["all", "config"]).nullable(),
    chain_task_type: z.string().nullable(),
    use_worktree: NumericBoolean.nullable(),
    isolated_install: NumericBoolean.nullable().optional(),
    open_pr_on_review: NumericBoolean.nullable().optional(),
    branch_base: z.string().nullable().optional(),
    branch_name: z.string().nullable().optional(),
    error_message: z.string().nullable(),
    cancel_requested_at: z.string().nullable(),
    worker_id: z.string().nullable(),
    parent_handoff_id: z.string().nullable(),
    permission_profile: PermissionProfileSchema.nullable().optional(),
    caller_cwd: z.string().nullable().optional(),
    cwd_override: z.string().nullable().optional(),
    // #713: not a handoffs column. The daemon reconstructs it from the
    // creation-time dispatch.isolation_requirement event on GET /handoffs/:id,
    // which is how the claiming worker learns the handoff's isolation intent.
    isolation_requirement: IsolationRequirementSchema.nullable().optional(),
    // Not a handoffs column; attached from the dispatch.inference_scope event.
    inference_scope: InferenceScopeSchema.nullable().optional(),
    attribution: AttributionSchema.nullable().optional(),
    expiring_credit: ExpiringCreditSchema.nullable().optional(),
    // Not a handoffs column; attached from the creation-time
    // dispatch.continuation event on a follow-up turn's row.
    continuation: HandoffContinuationSchema.nullable().optional(),
  })
  .loose();
export type HandoffRow = z.infer<typeof HandoffRowSchema>;

export const HandoffsListQuerySchema = z
  .object({
    conversation_id: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
    since: z.iso.datetime().optional(),
    agent: z.string().min(1).optional(),
    project_id: z.string().min(1).optional(),
    project_scope: z.enum(["global"]).optional(),
    "attribution.session": AttributionIdSchema.optional(),
    "attribution.run": AttributionIdSchema.optional(),
  })
  .strict();

export const HandoffsListResponseSchema = z.object({
  handoffs: z.array(HandoffRowSchema),
});

export const HandoffsCompletedSinceResponseSchema = z.object({
  done: z.number().int().nonnegative(),
});

export const HandoffsLatestResponseSchema = z.object({
  handoff: HandoffRowSchema,
});

export const ApproveHandoffRequestSchema = z
  .object({
    redirect_to: z.string().min(1).optional(),
    reject: z.boolean().optional(),
    reason: z.string().optional(),
    resolved_by: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => !(v.redirect_to && v.reject === true), {
    message: "redirect_to and reject are mutually exclusive",
  });
export type ApproveHandoffRequest = z.infer<typeof ApproveHandoffRequestSchema>;

export const ApproveHandoffResponseSchema = z
  .object({
    handoff_id: z.string(),
    status: HandoffStatusSchema,
    redirected_to: z.string().nullable().optional(),
  })
  .loose();
export type ApproveHandoffResponse = z.infer<typeof ApproveHandoffResponseSchema>;

export const HandoffFailRequestSchema = z.object({
  reason: z.string().min(1),
  worker_id: z.string().optional(),
});
export type HandoffFailRequest = z.infer<typeof HandoffFailRequestSchema>;

export const HandoffDetailResponseSchema = z
  .object({
    handoff: HandoffRowSchema,
  })
  .loose();
export type HandoffDetailResponse = z.infer<typeof HandoffDetailResponseSchema>;

const HandoffStatusReliabilitySchema = z
  .object({
    status: DispatchReliabilityStatusSchema,
    trustworthy: z.boolean(),
    recommended_action: DispatchRecommendedActionSchema,
    summary: z.string(),
  })
  .loose();

export const HandoffStatusResponseSchema = z
  .object({
    handoff_id: z.string(),
    status: HandoffStatusSchema,
    error_summary: z.string().nullable(),
    branch_name: z.string().nullable(),
    worker_id: z.string().nullable(),
    started_at: z.string(),
    resolved_at: z.string().nullable(),
    latency_seconds: z.number().nullable(),
    // #713: additive sub-state beside `status`, present only when the dispatch
    // ended because a required isolation could not be met.
    isolation_state: IsolationStateSchema.optional(),
    reliability: HandoffStatusReliabilitySchema,
  })
  .loose();
export type HandoffStatusResponse = z.infer<typeof HandoffStatusResponseSchema>;
