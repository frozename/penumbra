import { z } from "zod";

export const ATTRIBUTION_MAX_BYTES = 512;

export const AttributionIdSchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/);

// Opaque, caller-asserted ids. Penumbra validates shape and size only: it never
// interprets them and never derives authority from them.
export const AttributionSchema = z
  .object({
    v: z.literal(1),
    workspace: AttributionIdSchema,
    project: AttributionIdSchema.nullable().optional(),
    session: AttributionIdSchema,
    run: AttributionIdSchema.nullable().optional(),
    task: AttributionIdSchema.nullable().optional(),
    attempt: AttributionIdSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (a) => new TextEncoder().encode(JSON.stringify(a)).length <= ATTRIBUTION_MAX_BYTES,
    `attribution exceeds ${String(ATTRIBUTION_MAX_BYTES)} bytes`,
  );
export type Attribution = z.infer<typeof AttributionSchema>;
