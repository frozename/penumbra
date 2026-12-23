import type { Services } from "@penumbra/core";

import {
  countProviderInFlight,
  resolveCapacityGroupDecision,
  resolveProviderConcurrencyDecision,
  resolveSeatConcurrencyDecision,
} from "../services/provider-concurrency.js";

/**
 * Penumbra's own view of whether an expiring-credit boost would make work
 * queue (prefer_expiring_credit). The status snapshot shows a hold only
 * after its publisher next runs, so a burst of routes would all read the
 * same unheld pool. Work is counted on the claim gate's terms
 * (countProviderInFlight: dispatched plus live-terminal rows) together with
 * handoffs already approved or redirected to a seat but not yet claimed, so
 * each route sees the routes just before it.
 */

type SlotServices = Pick<Services, "db" | "agentchatConfig" | "providerQuotas" | "clock">;

interface SeatCap {
  label: string;
  seats: string[];
  max: number;
  inFlight: number;
}

function queuedFor(services: SlotServices, seats: readonly string[]): number {
  if (seats.length === 0) return 0;
  const placeholders = seats.map(() => "?").join(",");
  return (
    services.db
      .query<{ n: number }, string[]>(
        `SELECT COUNT(*) AS n
           FROM handoffs
          WHERE status IN ('approved', 'redirected')
            AND COALESCE(redirected_to, to_agent) IN (${placeholders})`,
      )
      .get(...seats)?.n ?? 0
  );
}

/** Handoffs in flight or queued on any of a pool's seats; Penumbra treats them as a hold. */
export function poolWorkCount(services: SlotServices, poolSeats: readonly string[]): number {
  const seats = [...new Set(poolSeats)];
  return countProviderInFlight(services, seats) + queuedFor(services, seats);
}

function seatCaps(services: SlotServices, seat: string): SeatCap[] {
  const handoff = { to_agent: seat };
  const caps: SeatCap[] = [];
  const group = resolveCapacityGroupDecision(services, handoff);
  if (group) {
    caps.push({
      label: `capacity_group ${group.group}`,
      seats: group.memberSeatNames,
      max: group.max_in_flight,
      inFlight: group.in_flight_count,
    });
  }
  const own = resolveSeatConcurrencyDecision(services, handoff);
  if (own) {
    caps.push({
      label: `seat ${own.seat}`,
      seats: [own.seat],
      max: own.max_in_flight,
      inFlight: own.in_flight_count,
    });
  }
  const provider = resolveProviderConcurrencyDecision(services, handoff);
  if (provider) {
    caps.push({
      label: `provider ${provider.provider}`,
      seats: provider.providerSeatNames,
      max: provider.max_in_flight,
      inFlight: provider.in_flight_count,
    });
  }
  return caps;
}

/** The first concurrency cap over the seat that new work would queue behind, or undefined. */
export function fullSeatCap(services: SlotServices, seat: string): string | undefined {
  for (const cap of seatCaps(services, seat)) {
    const used = cap.inFlight + queuedFor(services, cap.seats);
    if (used >= cap.max) {
      return `${cap.label} ${String(used)}/${String(cap.max)} in flight or queued`;
    }
  }
  return undefined;
}
