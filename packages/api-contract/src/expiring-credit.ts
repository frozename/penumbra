import { z } from "zod";

// The caller withholds the expiring-credit preference on its chain's role
// routes. "withhold" is the only value: the field can never add a seat, a
// pool, a boost or a role. Every later hop of the chain keeps it.
export const ExpiringCreditSchema = z.literal("withhold");
export type ExpiringCredit = z.infer<typeof ExpiringCreditSchema>;
