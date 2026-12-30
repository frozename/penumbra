import { z } from "zod";

/**
 * Where a dispatch may run inference. `local_only` restricts every seat the
 * dispatch, its hops and its children route to (first route and every re-pick)
 * to seats whose pricing_kind is `local`; `unrestricted` (or the field absent)
 * leaves routing as it is. A start, a task filing and a review request may set
 * it; once a dispatch is local_only nothing lowers it.
 */
export const InferenceScopeSchema = z.enum(["local_only", "unrestricted"]);
export type InferenceScope = z.infer<typeof InferenceScopeSchema>;

/** Daemon-only creation-time event that carries a local_only scope to hops and children. */
export const INFERENCE_SCOPE_EVENT_KIND = "dispatch.inference_scope" as const;

export const InferenceScopeEventMetaSchema = z.object({ scope: InferenceScopeSchema });
export type InferenceScopeEventMeta = z.infer<typeof InferenceScopeEventMetaSchema>;

/**
 * - `inference_scope_refused` (422): an exact seat that is not local.
 * - `no_local_seat` (503): no local seat is eligible; nothing is routed elsewhere.
 * - `inference_scope_lowering` (400): `unrestricted` asked under a local_only parent.
 */
export const INFERENCE_SCOPE_REFUSAL_CODES = [
  "inference_scope_refused",
  "no_local_seat",
  "inference_scope_lowering",
] as const;
export const InferenceScopeRefusalCodeSchema = z.enum(INFERENCE_SCOPE_REFUSAL_CODES);
export type InferenceScopeRefusalCode = z.infer<typeof InferenceScopeRefusalCodeSchema>;
