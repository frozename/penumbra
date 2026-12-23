import { isAbsolute } from "node:path";
import { z } from "zod";

/** Same alphabet the credit gateway uses for pool ids. */
export const CREDIT_POOL_ID_RE = /^[\w.-]{1,100}$/u;

/** Matches the weight ceiling `POST /routing/bias` accepts for a hand-set boost. */
export const MAX_EXPIRING_CREDIT_BOOST = 2;

/**
 * `routing.yaml#prefer_expiring_credit`: expiry-aware preference for included
 * credit seats. `off` (the default) reads no status and changes no route.
 * `capable_roles` boosts a pool's seats only for the roles each seat holds and
 * can perform, while the pool has unspent usable credit before its admission
 * cutoff. It reorders already-eligible seats; it never adds one.
 */
export const PreferExpiringCreditConfigSchema = z
  .strictObject({
    mode: z.enum(["off", "capable_roles"]).default("off"),
    status_path: z.string().refine(isAbsolute, "status_path must be absolute").optional(),
    max_age_seconds: z.number().int().positive().max(3600).default(300),
    max_boost: z.number().gt(1).max(MAX_EXPIRING_CREDIT_BOOST).default(MAX_EXPIRING_CREDIT_BOOST),
    pools: z
      .record(z.string().regex(CREDIT_POOL_ID_RE), z.array(z.string().trim().min(1)).min(1))
      .default({}),
  })
  .superRefine((value, ctx) => {
    if (value.mode !== "off" && value.status_path === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["status_path"],
        message: "status_path is required when mode is capable_roles",
      });
    }
    if (value.mode !== "off" && Object.keys(value.pools).length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["pools"],
        message: "at least one pool is required when mode is capable_roles",
      });
    }
    const owner = new Map<string, string>();
    for (const [pool, seats] of Object.entries(value.pools)) {
      for (const seat of seats) {
        const first = owner.get(seat);
        if (first !== undefined && first !== pool) {
          ctx.addIssue({
            code: "custom",
            path: ["pools", pool],
            message: `seat '${seat}' is already mapped to pool '${first}'`,
          });
        }
        owner.set(seat, first ?? pool);
      }
    }
  });
export type PreferExpiringCreditConfig = z.infer<typeof PreferExpiringCreditConfigSchema>;
