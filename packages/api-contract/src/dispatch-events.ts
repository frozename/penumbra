import { z } from "zod";

import { IsolationRequirementSchema, IsolationStateSchema } from "./handoffs.js";

export const WorkerAdmissionSchema = z.object({
  floor_gib: z.number().nonnegative(),
  available_gib: z.number().nonnegative().nullable(),
  explicit: z.boolean(),
  sampled_at_ms: z.number().int().nonnegative(),
  last_wait: z
    .object({
      outcome: z.enum(["admitted", "timeout", "aborted"]),
      waited_ms: z.number().nonnegative(),
    })
    .nullable(),
});
export type WorkerAdmission = z.infer<typeof WorkerAdmissionSchema>;

export const DispatchEventKindSchema = z.enum([
  "dispatch.start",
  "dispatch.worktree_setup",
  "dispatch.worktree_ready",
  // Non-git attempt directory lifecycle (docs/non-git-project-contexts.md section 6.1).
  "dispatch.workspace_ready",
  "dispatch.workspace_failed",
  "dispatch.workspace_closed",
  "dispatch.end",
  "dispatch.completion_evidence",
  "dispatch.review_target",
  // The reviewer a POST /reviews request chose, recorded by the daemon beside
  // the lane link (daemon-only).
  "dispatch.review_request",
  "acp.server.start",
  "acp.warm_pool.deposit_rejected",
  "acp.warm_pool.prewarm_evicted",
  "acp.session.start",
  "acp.session.reuse",
  "acp.session.end",
  "acp.model_warmup",
  "acp.model_warmup.failed",
  "acp.phase.drift",
  "http.server.start",
  "http.session.start",
  "http.session.open_timeout",
  "http.session.end",
  "http.session.permission",
  "http.stream.first_event_timeout",
  "http.dispatch.error",
  "proc.spawn",
  "proc.kill.sent",
  "proc.exited.resolved",
  "cancel.received",
  "cancel.dispatched",
  "agent.heartbeat",
  "agent.turn_retry",
  "heartbeat.sent",
  "heartbeat.received",
  "terminal.failed",
  "watchdog.tick",
  "watchdog.auto_fail",
  "watchdog.requeue_skipped_live",
  "watchdog.readopted_live_prior_attempt",
  "claim",
  "claim.memory_timeout",
  "claim.provider_cap_refused",
  // #257: emitted when a claim is refused by a seat's own max_in_flight.
  "claim.seat_cap_refused",
  "claim.capacity_group_cap_refused",
  // claim.reoffer meta varies by cause: provider-capacity causes include capacity fields,
  // while orphan_requeue includes recovery fields such as from_worker_id/attempt/max_attempts.
  "claim.reoffer",
  "agent.thought",
  "agent.thought.overflow",
  "agent.thought.digest",
  "agent.thought.signal",
  "agent.tool_call.failed",
  "dream_p4_query_rewritten",
  "dream_p4_query_rewrite_failed",
  "dream_p4_query_rejected_unsearchable",
  "dream_p4_query_skipped",
  "dream_p1_promotion_retry_exhausted",
  "dream_p1_input_skipped",
  "extra_worker_wedge_evicted",
  "shell.session.open",
  "shell.run",
  "shell.session.close",
  "worktree.gc",
  "worktree.gc.unlanded_skipped",
  "worktree.gc.stage_reaped",
  "reconciler.sweep.tick",
  "plan.quarantined",
  "worker.recovery.requeued",
  "worker.recovery.exhausted",
  "worker.recovery.drain_released",
  "lane.override",
  "long_lived.action.expired",
  "workflow.cancel.wait_timeout",
  // #328: stdio-acp options.model selection through ACP session/set_model.
  "acp.model_selected",
  "acp.model_unavailable",
  "acp.model_select_failed",
  // #392: capsule shadow compile recorded beside a chain_start dispatch.
  "dispatch.capsule_shadow",
  // #713: the sandbox refused a command on an isolation-required dispatch,
  // and the dispatch ended blocked because the refusal could not be retried.
  "sandbox.refused",
  "sandbox.blocked",
  // A sandbox lease a heavy command used, read from the llamactl lease record
  // after the command exited: one acquired and one released event per lease.
  "sandbox.lease_acquired",
  "sandbox.lease_released",
  // #713: the dispatcher's isolation requirement for the handoff, recorded at
  // creation time. The handoffs table has no column for it, so the event stream
  // is the carrier the daemon hands to each hop and to the claiming worker.
  "dispatch.isolation_requirement",
  // The local_only inference scope, recorded at creation like the requirement.
  "dispatch.inference_scope",
  // Agentic (deny_sensitive_reads) cancel/timeout grace: the worker holds the
  // provider slot this long after an abandoned upstream call before ending.
  "acp.cancel_grace_held",
  // #715: PENUMBRA_START_IDEMPOTENCY=shadow saw a reused Idempotency-Key and
  // records what `on` would have answered; the request still ran.
  "start.idempotency_shadow",
  // The follow-up turn a handoff continues, recorded by the daemon at
  // creation (daemon-only), and what the adapter did with it.
  "dispatch.continuation",
  "acp.session.continue",
  // PENUMBRA_ARTIFACT_MANIFEST: the attempt's artifact manifest was emitted
  // (daemon-only; ArtifactManifestEventMetaSchema).
  "artifact.manifest",
]);
export type DispatchEventKind = z.infer<typeof DispatchEventKindSchema>;

export const SandboxRefusedEventMetaSchema = z.object({
  reason: z.string().min(1),
  retry_after_ms: z.number().int().nonnegative().optional(),
});
export type SandboxRefusedEventMeta = z.infer<typeof SandboxRefusedEventMetaSchema>;

export const SandboxBlockedEventMetaSchema = z.object({
  reason: z.string().min(1),
  // #713: which block marker the worker recorded; absent on older workers.
  state: IsolationStateSchema.optional(),
});
export type SandboxBlockedEventMeta = z.infer<typeof SandboxBlockedEventMetaSchema>;

// Lease identifiers as the sandbox control plane bounds them: 1-128 printable ASCII.
const SandboxLeaseTextSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[ -~]+$/);

export const SANDBOX_LEASE_OUTCOMES = ["released", "expired", "preempted"] as const;
export const SandboxLeaseOutcomeSchema = z.enum(SANDBOX_LEASE_OUTCOMES);
export type SandboxLeaseOutcome = z.infer<typeof SandboxLeaseOutcomeSchema>;

export const SandboxLeaseAcquiredEventMetaSchema = z.strictObject({
  lease_id: SandboxLeaseTextSchema,
  node: SandboxLeaseTextSchema,
  class: SandboxLeaseTextSchema,
  flavour: SandboxLeaseTextSchema,
  // Epoch seconds: the lease's final expiry as the node reported it.
  expires_at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});
export type SandboxLeaseAcquiredEventMeta = z.infer<typeof SandboxLeaseAcquiredEventMetaSchema>;

export const SandboxLeaseReleasedEventMetaSchema = z.strictObject({
  lease_id: SandboxLeaseTextSchema,
  outcome: SandboxLeaseOutcomeSchema,
  rc: z
    .number()
    .int()
    .min(-(2 ** 31))
    .max(2 ** 31 - 1)
    .optional(),
});
export type SandboxLeaseReleasedEventMeta = z.infer<typeof SandboxLeaseReleasedEventMetaSchema>;

export const IsolationRequirementEventMetaSchema = z.object({
  requirement: IsolationRequirementSchema,
});
export type IsolationRequirementEventMeta = z.infer<typeof IsolationRequirementEventMetaSchema>;

// Read contract for stored rows. "workflow" marks rows a workflow writes
// directly (the wait-timeout cancel marker) and "sweeper" marks stale-handoff
// sweeper ends; the worker POST route keeps its own ["worker", "daemon"] enum,
// so neither source can be posted by a worker.
export const DispatchEventSourceSchema = z.enum(["worker", "daemon", "workflow", "sweeper"]);
export type DispatchEventSource = z.infer<typeof DispatchEventSourceSchema>;

export const DispatchEventSchema = z
  .object({
    // dispatch_events row id; absent on daemons that predate it.
    id: z.number().int().positive().optional(),
    handoff_id: z.string(),
    worker_id: z.string().nullable(),
    source: DispatchEventSourceSchema,
    kind: DispatchEventKindSchema,
    ts: z.string(),
    meta: z.unknown().nullable(),
  })
  .loose();
export type DispatchEvent = z.infer<typeof DispatchEventSchema>;

export const DispatchEventsListResponseSchema = z.object({
  events: z.array(DispatchEventSchema),
});

// SSE stream query — replay since (unix-ms) and/or after a row id, filter by
// handoff/kind/source. Frames carry the row id as the SSE `id:` field.
export const DispatchEventsStreamQuerySchema = z
  .object({
    since: z.coerce.number().int().nonnegative().optional(),
    after_id: z.coerce.number().int().nonnegative().optional(),
    handoff_id: z.string().min(1).optional(),
    kind: z.string().min(1).optional(),
    source: DispatchEventSourceSchema.optional(),
  })
  .strict();
