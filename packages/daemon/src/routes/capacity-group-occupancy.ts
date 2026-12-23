import type { RoutingDecision, Services } from "@penumbra/core";

import {
  listCappedGroups,
  listProviderInFlightHandoffs,
} from "../services/provider-concurrency.js";
import { agenticSeatPredicate, handoffSeatRequiresDenySensitive } from "./worker-profile-gate.js";

/**
 * Routing visibility for agentic capacity-group occupancy (#711).
 *
 * An included-agentic dispatch holds its provider's single capacity_group
 * slot for its whole run, including the cancel grace. Seats sharing that
 * group then queue at claim time, which routing output did not show. This
 * module finds capacity groups that are full while an agentic handoff holds
 * a slot, and annotates a routing decision so the routing_decisions row and
 * each affected alternative name the holder. It only annotates: routing
 * selection and the claim-time capacity gate are unchanged.
 *
 * Occupancy comes from the claim gate's own source
 * (listProviderInFlightHandoffs, the itemised countProviderInFlight): the
 * dispatched rows plus the live-terminal rows, which is where a cancelled or
 * timed-out agentic dispatch sits during its cancel grace. A slot is
 * attributed to to_agent, the column the claim gate counts; a redirected
 * handoff is still agentic if either seat declares the policy.
 */

export const CAPACITY_GROUP_BUSY = "capacity_group_busy";

export interface AgenticSlotHolder {
  seat: string;
  handoff_id: string;
}

export interface AgenticCapacityGroupHold {
  group: string;
  max_in_flight: number;
  in_flight: number;
  seatNames: string[];
  holders: AgenticSlotHolder[];
}

export function agenticCapacityGroupHolds(
  services: Pick<Services, "db" | "agentchatConfig" | "providerQuotas" | "clock">,
): AgenticCapacityGroupHold[] {
  const groups = listCappedGroups(services);
  if (groups.length === 0) return [];
  const isAgenticSeat = agenticSeatPredicate(services as Services);
  const holds: AgenticCapacityGroupHold[] = [];
  for (const group of groups) {
    const occupying = listProviderInFlightHandoffs(services, group.seatNames);
    const holders = occupying
      .filter((row) => handoffSeatRequiresDenySensitive(isAgenticSeat, row))
      .flatMap((row) =>
        row.to_agent === null ? [] : [{ seat: row.to_agent, handoff_id: row.handoff_id }],
      );
    if (holders.length === 0 || occupying.length < group.max_in_flight) continue;
    holds.push({
      group: group.group,
      max_in_flight: group.max_in_flight,
      in_flight: occupying.length,
      seatNames: group.seatNames,
      holders,
    });
  }
  return holds;
}

function holderText(hold: AgenticCapacityGroupHold): string {
  return hold.holders
    .map((holder) => `agentic seat ${holder.seat} (handoff ${holder.handoff_id})`)
    .join(", ");
}

export function capacityGroupBusyReason(hold: AgenticCapacityGroupHold): string {
  return `${CAPACITY_GROUP_BUSY}: group ${hold.group} slot ${String(hold.in_flight)}/${String(hold.max_in_flight)} held by ${holderText(hold)}`;
}

function routeAgent(routeId: string): string {
  const separator = routeId.indexOf(":");
  return separator === -1 ? routeId : routeId.slice(separator + 1);
}

export function annotateCapacityGroupOccupancy(
  decision: RoutingDecision,
  holds: readonly AgenticCapacityGroupHold[],
): RoutingDecision {
  if (holds.length === 0) return decision;
  const holdBySeat = new Map<string, AgenticCapacityGroupHold>();
  for (const hold of holds) for (const seat of hold.seatNames) holdBySeat.set(seat, hold);

  const touched = new Set<AgenticCapacityGroupHold>();
  const alternatives = decision.alternatives.map((alternative) => {
    const hold = holdBySeat.get(routeAgent(alternative.routeId));
    if (hold === undefined) return alternative;
    touched.add(hold);
    const reason = capacityGroupBusyReason(hold);
    if (alternative.reasons.includes(reason)) return alternative;
    return { ...alternative, reasons: [...alternative.reasons, reason] };
  });
  const explanation = [...decision.explanation];
  const selectedHold =
    decision.selected === null ? undefined : holdBySeat.get(decision.selected.agent);
  if (selectedHold !== undefined && decision.selected !== null) {
    touched.add(selectedHold);
    explanation.push(
      `Selected seat ${decision.selected.agent} will queue: ${capacityGroupBusyReason(selectedHold)}.`,
    );
  }
  if (touched.size === 0) return decision;
  const factors = [
    ...decision.factors,
    ...[...touched].map((hold) => ({
      name: CAPACITY_GROUP_BUSY,
      rawValue: `${hold.group} held by ${holderText(hold)}`,
      source: "harness" as const,
    })),
  ];
  return { ...decision, alternatives, factors, explanation };
}

/** Degrades to the unannotated decision on any read failure: visibility must never block routing. */
export function withCapacityGroupOccupancy(
  services: Services,
  decision: RoutingDecision,
): RoutingDecision {
  try {
    return annotateCapacityGroupOccupancy(decision, agenticCapacityGroupHolds(services));
  } catch (err) {
    services.log.warn(
      {
        event: "routing.capacity_group_occupancy_failed",
        error: err instanceof Error ? err.message : String(err),
      },
      "capacity-group occupancy read failed; routing decision left unannotated",
    );
    return decision;
  }
}
