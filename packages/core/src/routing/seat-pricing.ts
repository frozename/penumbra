import { UNBILLED_API_PROVIDERS } from "@penumbra/config";

export type SeatPricingKind = "included" | "local" | "paid" | "subscription";

export type SeatPricingInput = {
  name: string;
  pricing_mode?: string;
  api_provider?: string | null;
};

export type SeatCreditPools = Readonly<Record<string, readonly string[]>>;

const UNBILLED = new Set<string>(UNBILLED_API_PROVIDERS);

/** The `prefer_expiring_credit.pools` id a seat belongs to, or null. */
export function resolveSeatCreditPool(
  name: string,
  pools: SeatCreditPools | undefined,
): string | null {
  if (pools === undefined) return null;
  for (const [pool, seats] of Object.entries(pools)) {
    if (seats.includes(name)) return pool;
  }
  return null;
}

/** First match wins: local, included, subscription, paid. */
export function resolveSeatPricingKind(
  seat: SeatPricingInput,
  pools: SeatCreditPools | undefined,
): SeatPricingKind {
  const apiProvider = seat.api_provider ?? undefined;
  if (apiProvider !== undefined && UNBILLED.has(apiProvider)) return "local";
  if (resolveSeatCreditPool(seat.name, pools) !== null) return "included";
  if (seat.pricing_mode === "subscription") return "subscription";
  return "paid";
}
