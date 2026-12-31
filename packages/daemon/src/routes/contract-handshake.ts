import {
  API_CONTRACT_VERSION,
  type ContractFeature,
  type HealthContract,
  type StartIdempotencyMode,
} from "@penumbra/api-contract";

export interface ContractHandshakeSettings {
  readonly contractHandshake: boolean;
  readonly startAttribution: boolean;
  readonly startIdempotency: StartIdempotencyMode;
  readonly chainContinue: boolean;
  readonly onDemandReview: boolean;
  readonly artifactManifest: boolean;
  readonly contentReview: boolean;
}

/** POST /reviews takes a content target only while all three flags are on. */
export function contentReviewEnabled(
  settings: Pick<
    ContractHandshakeSettings,
    "onDemandReview" | "artifactManifest" | "contentReview"
  >,
): boolean {
  return settings.onDemandReview && settings.artifactManifest && settings.contentReview;
}

/**
 * The /health contract block (PENUMBRA_CONTRACT_HANDSHAKE), or undefined while
 * the flag is off. A feature is listed only while it is fully on: in shadow,
 * start idempotency stores keys but never replays, so a client must not rely
 * on it. The block carries names and the version only, never a setting value.
 */
export function contractHandshake(settings: ContractHandshakeSettings): HealthContract | undefined {
  if (!settings.contractHandshake) return undefined;
  const features: ContractFeature[] = [];
  if (settings.startAttribution) features.push("attribution");
  if (settings.startIdempotency === "on") features.push("start_idempotency");
  if (settings.chainContinue) features.push("chain_continue");
  // No flag: every start and orchestrate task filing accepts the withhold.
  features.push("expiring_credit_withhold");
  // No flag: every start honours isolation_requirement (#713).
  features.push("isolation_requirement");
  // POST /reviews takes isolation_requirement whenever it is served.
  if (settings.onDemandReview) features.push("on_demand_review", "on_demand_review_isolation");
  // No flag: starts, orchestrate task filings and review requests honour inference_scope.
  features.push("inference_scope");
  // No flag: the dispatch events route accepts the lease events from the worker holding the handoff.
  features.push("sandbox_lease_events");
  if (settings.artifactManifest) features.push("artifact_manifest");
  if (contentReviewEnabled(settings)) features.push("content_review");
  return { version: API_CONTRACT_VERSION, features };
}
