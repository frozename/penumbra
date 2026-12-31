import { z } from "zod";

import { AgentTaskTypeSchema } from "./agent-performance.js";
import { AttributionIdSchema, AttributionSchema } from "./attribution.js";
import { ExpiringCreditSchema } from "./expiring-credit.js";
import { HandoffStatusSchema, IsolationRequirementSchema } from "./handoffs.js";
import { InferenceScopeSchema } from "./inference-scope.js";
import { TaskClassSchema } from "./lanes.js";
import { PermissionProfileSchema } from "./permissions.js";
import { SafeProjectIdSchema } from "./project-id.js";

export const ChainsListQuerySchema = z
  .object({
    status: HandoffStatusSchema.optional(),
    project_id: z.string().min(1).optional(),
    limit: z.coerce.number().int().positive().max(500).optional(),
    offset: z.coerce.number().int().nonnegative().optional(),
    "attribution.session": AttributionIdSchema.optional(),
    "attribution.run": AttributionIdSchema.optional(),
  })
  .strict();
export type ChainsListQuery = z.infer<typeof ChainsListQuerySchema>;

export const ChainSummarySchema = z
  .object({
    conversation_id: z.string(),
    project_id: z.string().nullable(),
    latest_status: HandoffStatusSchema,
    latest_ts: z.string(),
    earliest_ts: z.string(),
    handoff_count: z.number().int().nonnegative(),
    root_handoff_id: z.string().nullable(),
    worktree_path: z.string().nullable().optional(),
    worktree_root: z.string().nullable().optional(),
    to_agent: z.string().nullable(),
    to_role: z.string().nullable(),
    attribution: AttributionSchema.nullable().optional(),
  })
  .loose();
export type ChainSummary = z.infer<typeof ChainSummarySchema>;

export const ChainsListResponseSchema = z.object({
  chains: z.array(ChainSummarySchema),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
});

export const ChainResponseEventSchema = z
  .object({
    agent: z.string(),
    text: z.string(),
    ts: z.string(),
    handoff_id: z.string().nullable().optional(),
    error: z.object({ message: z.string() }).optional(),
  })
  .loose();
export type ChainResponseEvent = z.infer<typeof ChainResponseEventSchema>;

export const ChainResponsesPayloadSchema = z.object({
  responses: z.array(ChainResponseEventSchema),
});
export type ChainResponsesPayload = z.infer<typeof ChainResponsesPayloadSchema>;

export const ChainMessageEventSchema = z
  .object({
    event_id: z.string(),
    ts: z.string(),
    event_type: z.string(),
    source: z.string(),
    source_detail: z.string().nullable(),
    user_id: z.string().nullable(),
    payload: z.unknown(),
  })
  .loose();
export type ChainMessageEvent = z.infer<typeof ChainMessageEventSchema>;

export const ChainMessagesResponseSchema = z
  .object({
    events: z.array(ChainMessageEventSchema),
  })
  .loose();
export type ChainMessagesResponse = z.infer<typeof ChainMessagesResponseSchema>;

export const ChainMessagesTailOptionsSchema = z
  .object({
    tail: z.literal(true),
    limit: z.number().int().positive().max(500).default(500),
    offset: z.literal(0).optional(),
    before_ts: z.string().optional(),
  })
  .strict();
export type ChainMessagesTailOptions = z.infer<typeof ChainMessagesTailOptionsSchema>;

export const ChainAgentPricingKindSchema = z.enum(["paid", "subscription", "included", "local"]);
export type ChainAgentPricingKind = z.infer<typeof ChainAgentPricingKindSchema>;

export const ChainAgentSchema = z
  .object({
    name: z.string(),
    pricing_mode: z.enum(["api", "subscription"]).optional(),
    pricing_kind: ChainAgentPricingKindSchema.optional(),
    provider: z.string().nullable().optional(),
    api_provider: z.string().nullable().optional(),
    subscription_provider: z.string().nullable().optional(),
    capacity_group: z.string().nullable().optional(),
    credit_pool: z.string().nullable().optional(),
    // "ambient" when the seat has no allowed_project_ids; the ids are never sent.
    project_scope: z.enum(["ambient", "scoped"]).optional(),
    text_only: z.boolean().optional(),
    // True when the seat's allowed_tools is empty or absent; the names are never sent.
    tool_allowlist_empty: z.boolean().optional(),
  })
  .loose();
export type ChainAgent = z.infer<typeof ChainAgentSchema>;

export const ChainAgentsResponseSchema = z.object({
  agents: z.array(ChainAgentSchema),
});
export type ChainAgentsResponse = z.infer<typeof ChainAgentsResponseSchema>;

export const ChainSendMessageRequestSchema = z.object({
  content: z.string().min(1),
});
export type ChainSendMessageRequest = z.infer<typeof ChainSendMessageRequestSchema>;

export const ChainSendMessageResponseSchema = z.object({ ok: z.literal(true) }).loose();
export type ChainSendMessageResponse = z.infer<typeof ChainSendMessageResponseSchema>;

export const DispatchRefineRequestSchema = z.object({
  message: z.string().min(1),
});
export type DispatchRefineRequest = z.infer<typeof DispatchRefineRequestSchema>;

export const DispatchRefineResponseSchema = z.object({ refined: z.string() }).loose();
export type DispatchRefineResponse = z.infer<typeof DispatchRefineResponseSchema>;

export const ChainTerminatedEventSchema = z
  .object({
    ts: z.string(),
    reason: z.string().nullable(),
    hop_count: z.number().int().nullable(),
    terminal_handoff_id: z.string().nullable().optional(),
    conversation_id: z.string(),
  })
  .loose();

export const ChainHistoryResponseSchema = z.object({
  history: z.array(ChainTerminatedEventSchema),
});

export const ChainRoutingWarningSchema = z
  .object({
    code: z.literal("prompt_project_mismatch"),
    project_id: z.string(),
    mentioned_paths: z.array(z.string()),
    missing_in_project: z.array(z.string()),
    suggested_project_id: z.string().optional(),
    hint: z.string(),
  })
  .strict();
export type ChainRoutingWarning = z.infer<typeof ChainRoutingWarningSchema>;

export const ChainRoutingAdvisorySchema = z.discriminatedUnion("code", [
  z
    .object({
      code: z.literal("project_registry_unavailable"),
    })
    .strict(),
  z
    .object({
      code: z.literal("unknown_project_id_dropped"),
      project_id: z.string(),
      known_project_ids: z.array(z.string()),
    })
    .strict(),
]);
export type ChainRoutingAdvisory = z.infer<typeof ChainRoutingAdvisorySchema>;

const BranchTypeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,19}$/)
  .refine((value) => value !== "agent", {
    message: "branch_type 'agent' is reserved for legacy handoff branches",
  });

export const ChainStartRequestSchema = z.object({
  initial_agent: z.string().min(1),
  message: z.string().min(1),
  task_name: z.string().min(1).max(120).optional(),
  branch_type: BranchTypeSchema.optional(),
  conversation_id: z.string().min(1).optional(),
  project_id: SafeProjectIdSchema.nullable().optional(),
  max_hops: z.number().int().positive().optional(),
  trust_mode: z.enum(["all", "config"]).optional(),
  use_worktree: z.preprocess(
    (v) => (v === 1 ? true : v === 0 ? false : v),
    z.boolean().nullable().optional(),
  ),
  parent_handoff_id: z.string().min(1).optional(),
  dispatch_kind: z
    .enum(["long_lived_tick", "workflow", "thought_analyzer", "orchestrate"])
    .optional(),
  workflow_run_id: z.string().min(1).optional(),
  long_lived_agent_id: z.string().min(1).optional(),
  long_lived_tick_id: z.string().min(1).optional(),
  branch_base: z.string().min(1).optional(),
  open_pr_on_review: z.boolean().optional(),
  task_type: AgentTaskTypeSchema.optional(),
  task_class: TaskClassSchema.optional(),
  tool_free: z.boolean().optional(),
  isolated_install: z.boolean().optional(),
  // #713: set by the dispatcher; propagated to every follow-on hop and never
  // lowerable by a child request.
  isolation_requirement: IsolationRequirementSchema.optional(),
  // Copied to every hop and child like isolation_requirement, never lowered.
  inference_scope: InferenceScopeSchema.optional(),
  permission_profile: PermissionProfileSchema.optional(),
  /**
   * Absolute cwd of the dispatching caller (MCP server cwd, workflow project
   * dir). Persisted on the handoff so the worker's Layer B sandbox can deny
   * writes under it — a profiled dispatch must not be able to mutate the
   * repository the caller was sitting in just because its own cwd differs.
   */
  caller_cwd: z.string().min(1).optional(),
  /**
   * Daemon-owned scratch-worktree path the dispatch executes in (P6 review
   * lane). Accepted only on the in-process workflow path — the HTTP route
   * rejects it — and only alongside use_worktree:false + dispatch_kind
   * 'workflow' + a workflow_run_id bound to the scratch's owner marker.
   */
  cwd_override: z.string().min(1).optional(),
  attribution: AttributionSchema.optional(),
  expiring_credit: ExpiringCreditSchema.optional(),
});
export type ChainStartRequest = z.infer<typeof ChainStartRequestSchema>;

export const ChainStartResponseSchema = z
  .object({
    conversation_id: z.string(),
    handoff_id: z.string(),
    branch_name: z.string().nullable().optional(),
    task_class: z.string().optional(),
    lane_id: z.string().nullable().optional(),
    recalled_memory_ids: z.array(z.string()).optional(),
    recalled_memories: z
      .array(
        z
          .object({
            id: z.string(),
            title: z.string(),
            obs_type: z.string(),
            snippet_head: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    routed_agent: z.string().optional(),
    routed_role: z.string().nullable().optional(),
    requested_agent: z.string().optional(),
    resolved_agent: z.string().optional(),
    routing_resolution_reason: z.string().optional(),
    routing_task_type: z.string().nullable().optional(),
    routing_warning: ChainRoutingWarningSchema.optional(),
    routing_advisory: ChainRoutingAdvisorySchema.optional(),
    permission_profile: PermissionProfileSchema.nullable().optional(),
    attribution: AttributionSchema.nullable().optional(),
    // #715: set on a replay of an earlier start that carried the same Idempotency-Key.
    idempotent: z.boolean().optional(),
  })
  .loose();
export type ChainStartResponse = z.infer<typeof ChainStartResponseSchema>;
