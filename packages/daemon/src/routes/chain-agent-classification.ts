import type { ChainAgentPricingKind } from "@penumbra/api-contract";

import {
  isTextOnlyAdapter,
  resolveProvider,
  resolveSeatCreditPool,
  resolveSeatPricingKind,
  type Services,
} from "@penumbra/core";

export type ChainAgentClassification = {
  pricing_mode: "api" | "subscription";
  pricing_kind: ChainAgentPricingKind;
  provider: string | null;
  api_provider: string | null;
  subscription_provider: string | null;
  capacity_group: string | null;
  credit_pool: string | null;
  project_scope: "ambient" | "scoped";
  text_only: boolean;
  tool_allowlist_empty: boolean;
};

type SeatConfig = NonNullable<NonNullable<Services["agentchatConfig"]>["agents"]>[number];

// #771: the non-secret pricing classification for each configured seat, keyed by
// seat name. Built from in-memory config only; every field is picked explicitly so
// endpoints, credentials, options, cap numbers, project ids, the adapter and tool
// names never reach the response.
export function chainAgentClassifications(
  services: Services,
): ReadonlyMap<string, ChainAgentClassification> {
  const config = services.agentchatConfig;
  const pools = config?.prefer_expiring_credit?.pools;
  const rows = new Map<string, ChainAgentClassification>();
  for (const seat of config?.agents ?? []) {
    rows.set(seat.name, classifySeat(seat, pools));
  }
  return rows;
}

function classifySeat(
  seat: SeatConfig,
  pools: Readonly<Record<string, readonly string[]>> | undefined,
): ChainAgentClassification {
  return {
    pricing_mode: seat.pricing_mode ?? "api",
    pricing_kind: resolveSeatPricingKind(seat, pools),
    provider: resolveProvider(seat),
    api_provider: seat.api_provider ?? null,
    subscription_provider: seat.subscription_provider ?? null,
    capacity_group: seat.capacity_group?.id ?? null,
    credit_pool: resolveSeatCreditPool(seat.name, pools),
    // Same test as the router and the claim gate (seatAllowsProject): an absent
    // list is ambient, any list (even an empty one) scopes the seat.
    project_scope: seat.allowed_project_ids === undefined ? "ambient" : "scoped",
    text_only: isTextOnlyAdapter(seat.adapter),
    tool_allowlist_empty: toolAllowlistEmpty(seat.options?.["allowed_tools"]),
  };
}

function toolAllowlistEmpty(allowed: unknown): boolean {
  return allowed === undefined || (Array.isArray(allowed) && allowed.length === 0);
}
