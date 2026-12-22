import { z } from "zod";

export const ATTRIBUTION_MAX_BYTES = 512;

export const AttributionSchema = z.never();
export type Attribution = z.infer<typeof AttributionSchema>;
