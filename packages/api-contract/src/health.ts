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
    // WP-016: POST /conversations/:id/turns is served (PENUMBRA_CHAIN_CONTINUE_ENABLED).
    chain_continue: z.boolean().optional(),
  })
  .loose();
export type HealthFeatures = z.infer<typeof HealthFeaturesSchema>;

export const HealthResponseSchema = z
  .object({
    status: z.literal("ok"),
    version: z.string().optional(),
    reviewBacklog: HealthReviewBacklogSchema.optional(),
    lagMs: z.number().optional(),
    features: HealthFeaturesSchema.optional(),
  })
  .loose();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
