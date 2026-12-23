import { z } from "zod";

// GET /routing/credit-policy: the expiry-aware credit preference as the daemon
// evaluates it now. Amounts are integer nano-units as strings, as the credit
// gateway reports them. Projections are estimates; `basis` says what they rest on.

const NanosSchema = z.string().regex(/^(?:0|[1-9]\d*)$/u);

export const CreditPolicyPoolReasonSchema = z.enum([
  "expiring_credit",
  "credit_status_unknown",
  "pool_unavailable",
  "pool_held",
  "no_usable_balance",
  "past_admission_cutoff",
  "no_projected_unspent",
]);
export type CreditPolicyPoolReason = z.infer<typeof CreditPolicyPoolReasonSchema>;

export const CreditPolicySeatSchema = z.strictObject({
  agent: z.string().min(1),
  eligible_roles: z.array(z.string().min(1)),
  excluded_reason: z.enum(["unknown_seat", "paid_seat", "no_capable_role"]).nullable(),
});
export type CreditPolicySeat = z.infer<typeof CreditPolicySeatSchema>;

export const CreditPolicyPoolSchema = z.strictObject({
  pool_id: z.string().min(1),
  reason: CreditPolicyPoolReasonSchema,
  boost: z.number().min(1),
  until: z.iso.datetime().nullable(),
  usable_nanos: NanosSchema.nullable(),
  held_nanos: NanosSchema.nullable(),
  expires_at: z.iso.datetime().nullable(),
  admission_cutoff: z.iso.datetime().nullable(),
  burn_rate_nanos_per_day: NanosSchema.nullable(),
  projected_unspent_nanos: NanosSchema.nullable(),
  basis: z.enum(["reported_burn_rate", "no_burn_rate_reported"]).nullable(),
  eligible_roles: z.array(z.string().min(1)),
  seats: z.array(CreditPolicySeatSchema),
});
export type CreditPolicyPool = z.infer<typeof CreditPolicyPoolSchema>;

export const CreditStatusFreshnessSchema = z.strictObject({
  state: z.enum(["fresh", "stale", "missing", "invalid", "future_dated"]),
  observed_at: z.iso.datetime().nullable(),
  age_seconds: z.number().int().nonnegative().nullable(),
  max_age_seconds: z.number().int().positive(),
});
export type CreditStatusFreshness = z.infer<typeof CreditStatusFreshnessSchema>;

// An operator-set agent boost bias on a pool seat. While the policy is on it
// multiplies with the policy's own boost, and it does not end at the cutoff.
export const CreditPolicyHandSetBoostSchema = z.strictObject({
  bias_id: z.string().min(1),
  agent: z.string().min(1),
  pool_id: z.string().min(1),
  weight: z.number().nonnegative().nullable(),
  expires_at: z.iso.datetime(),
});
export type CreditPolicyHandSetBoost = z.infer<typeof CreditPolicyHandSetBoostSchema>;

export const CreditPolicyResponseSchema = z.strictObject({
  policy: z.literal("prefer_expiring_credit"),
  mode: z.enum(["off", "capable_roles"]),
  active: z.boolean(),
  evaluated_at: z.iso.datetime(),
  max_boost: z.number().gt(1),
  status: CreditStatusFreshnessSchema.nullable(),
  pools: z.array(CreditPolicyPoolSchema),
  hand_set_boosts: z.array(CreditPolicyHandSetBoostSchema),
});
export type CreditPolicyResponse = z.infer<typeof CreditPolicyResponseSchema>;
