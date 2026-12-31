import { z } from "zod";

import { StartIdempotencyModeSchema } from "./attribution.js";

export const HealthReviewBacklogSchema = z
  .object({
    open_lanes_count: z.number().int().nonnegative(),
    open_boundary_lanes_count: z.number().int().nonnegative(),
    oldest_open_lane_age_ms: z.number().int().nonnegative(),
  })
  .loose();
export type HealthReviewBacklog = z.infer<typeof HealthReviewBacklogSchema>;

export const HealthFeaturesSchema = z
  .object({
    attribution: z.boolean().optional(),
    start_idempotency: StartIdempotencyModeSchema.optional(),
    // POST /conversations/:id/turns is served (PENUMBRA_CHAIN_CONTINUE_ENABLED).
    chain_continue: z.boolean().optional(),
    // Starts and task filings accept expiring_credit: "withhold".
    expiring_credit_withhold: z.boolean().optional(),
    // Starts honour isolation_requirement (and task filings its raise).
    isolation_requirement: z.boolean().optional(),
    // POST /reviews is served (PENUMBRA_ON_DEMAND_REVIEW).
    on_demand_review: z.boolean().optional(),
    // POST /reviews honours isolation_requirement (served with on_demand_review).
    on_demand_review_isolation: z.boolean().optional(),
    // Starts, orchestrate task filings and review requests honour inference_scope.
    inference_scope: z.boolean().optional(),
    // Workers may post sandbox.lease_acquired / sandbox.lease_released.
    sandbox_lease_events: z.boolean().optional(),
    // GET /handoffs/:id/artifact-manifest and /artifact-blob are served
    // (PENUMBRA_ARTIFACT_MANIFEST).
    artifact_manifest: z.boolean().optional(),
    // POST /reviews takes a content target (PENUMBRA_CONTENT_REVIEW with
    // PENUMBRA_ON_DEMAND_REVIEW and PENUMBRA_ARTIFACT_MANIFEST).
    content_review: z.boolean().optional(),
  })
  .loose();
export type HealthFeatures = z.infer<typeof HealthFeaturesSchema>;

// The revision the daemon runs: a deploy manifest, the checkout's HEAD, nothing
// found, or the startup probe still running. Manifest builds add more fields.
export const HealthBuildSchema = z
  .object({
    source: z.enum(["manifest", "git", "unknown", "pending"]),
    commit: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    schemaVersion: z.number().int().nullable(),
  })
  .loose();
export type HealthBuild = z.infer<typeof HealthBuildSchema>;

export const ContractVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/);

// Contract features a client can gate on. The names are the keys of the
// /health features block; the daemon lists one only while it is fully on.
export const CONTRACT_FEATURES = [
  "attribution",
  "start_idempotency",
  "chain_continue",
  "expiring_credit_withhold",
  "isolation_requirement",
  "on_demand_review",
  "on_demand_review_isolation",
  "inference_scope",
  "sandbox_lease_events",
  "artifact_manifest",
  "content_review",
] as const;
export const ContractFeatureSchema = z.enum(CONTRACT_FEATURES);
export type ContractFeature = z.infer<typeof ContractFeatureSchema>;

// The contract handshake (PENUMBRA_CONTRACT_HANDSHAKE). `features` is an open
// list: a client ignores names it does not know.
export const HealthContractSchema = z
  .object({
    version: ContractVersionSchema,
    features: z.array(z.string().min(1)),
  })
  .loose();
export type HealthContract = z.infer<typeof HealthContractSchema>;

export const HealthResponseSchema = z
  .object({
    status: z.literal("ok"),
    version: z.string().optional(),
    reviewBacklog: HealthReviewBacklogSchema.optional(),
    lagMs: z.number().optional(),
    build: HealthBuildSchema.optional(),
    features: HealthFeaturesSchema.optional(),
    contract: HealthContractSchema.optional(),
  })
  .loose();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
