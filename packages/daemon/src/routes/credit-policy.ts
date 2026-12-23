import type { CreditPolicyResponse } from "@penumbra/api-contract";

import {
  annotateExpiringCredit,
  type CreditSeatFacts,
  evaluateExpiringCredit,
  type ExpiringCreditAnnotation,
  expiringCreditBiases,
  type ExpiringCreditBoost,
  expiringCreditBoosts,
  type ExpiringCreditWithheld,
  MAX_CREDIT_STATUS_BYTES,
  readRoutingBiases,
  type RoutingBias,
  type RoutingDecision,
  type Services,
  unknownCreditPools,
} from "@penumbra/core";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { json } from "./_helpers.js";
import { fullSeatCap, poolWorkCount } from "./credit-slots.js";

/**
 * Prefer expiring credit (routing.yaml#prefer_expiring_credit). The daemon
 * reads the operator-published credit status snapshot; @penumbra/core derives
 * the per-pool boosts. Boosts reach routing as agent boost biases on seats the
 * route already admits, so admission and every hard filter are unchanged. A
 * boost is withheld while Penumbra's own work holds the pool or a concurrency
 * cap over the seat is full, so new work never queues behind it.
 */

/** undefined: absent or unreadable. null: present but oversized or not JSON. */
export function readCreditStatusFile(path: string): unknown {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) return undefined;
    if (file.size === 0 || file.size > MAX_CREDIT_STATUS_BYTES) return null;
    const bytes = Buffer.alloc(file.size);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, null);
      if (count === 0) return null;
      read += count;
    }
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function creditSeatFacts(services: Services): CreditSeatFacts[] {
  return (services.agentchatConfig?.agents ?? []).map((agent) => ({
    name: agent.name,
    roles: agent.roles,
    adapter: agent.adapter,
    pricing_mode: agent.pricing_mode,
    options: agent.options,
  }));
}

function currentCreditPolicy(
  services: Services,
  biases: readonly RoutingBias[] | undefined,
): {
  view: CreditPolicyResponse;
  seats: CreditSeatFacts[];
} {
  const config = services.agentchatConfig?.prefer_expiring_credit;
  const statusPath = config?.mode === "capable_roles" ? config.status_path : undefined;
  const seats = creditSeatFacts(services);
  const view = evaluateExpiringCredit({
    config,
    status: statusPath === undefined ? undefined : readCreditStatusFile(statusPath),
    seats,
    now: services.clock(),
    biases,
  });
  return { view, seats };
}

function activeRoutingBiases(services: Services): RoutingBias[] | undefined {
  try {
    return readRoutingBiases(services.db, { now: services.clock() });
  } catch {
    return undefined;
  }
}

export function creditPolicyRoute(services: Services): Response {
  return json(currentCreditPolicy(services, activeRoutingBiases(services)).view);
}

export interface ExpiringCreditRouting extends ExpiringCreditAnnotation {
  view: CreditPolicyResponse;
  boosts: ExpiringCreditBoost[];
  /** activeBiases plus one boost bias per boosted seat; activeBiases itself when nothing is boosted. */
  biases: RoutingBias[] | undefined;
}

function partitionBySlot(
  services: Services,
  eligible: readonly ExpiringCreditBoost[],
  pools: Readonly<Record<string, readonly string[]>>,
): { boosts: ExpiringCreditBoost[]; withheld: ExpiringCreditWithheld[] } {
  const poolWork = new Map<string, number>();
  const boosts: ExpiringCreditBoost[] = [];
  const withheld: ExpiringCreditWithheld[] = [];
  for (const boost of eligible) {
    let work = poolWork.get(boost.pool_id);
    if (work === undefined) {
      work = poolWorkCount(services, pools[boost.pool_id] ?? [boost.agent]);
      poolWork.set(boost.pool_id, work);
    }
    const reason =
      work > 0
        ? `${String(work)} ${work === 1 ? "handoff" : "handoffs"} in flight or queued on the pool's seats`
        : fullSeatCap(services, boost.agent);
    if (reason === undefined) boosts.push(boost);
    else withheld.push({ agent: boost.agent, pool_id: boost.pool_id, reason });
  }
  return { boosts, withheld };
}

function withholdAll(
  eligible: readonly ExpiringCreditBoost[],
  reason: string,
): { boosts: ExpiringCreditBoost[]; withheld: ExpiringCreditWithheld[] } {
  return {
    boosts: [],
    withheld: eligible.map((boost) => ({ agent: boost.agent, pool_id: boost.pool_id, reason })),
  };
}

export interface ExpiringCreditRouteInput {
  role: string;
  taskType: string;
  candidates: readonly string[];
  localOnly?: boolean;
  /** Set by the caller to withhold every boost on this route, with the reason recorded. */
  withheldReason?: string;
}

/** null when the policy is off, the route is local-only, or the evaluation failed. */
export function expiringCreditForRoute(
  services: Services,
  route: ExpiringCreditRouteInput,
  activeBiases: RoutingBias[] | undefined,
): ExpiringCreditRouting | null {
  const config = services.agentchatConfig?.prefer_expiring_credit;
  if (config?.mode !== "capable_roles") return null;
  if (route.localOnly === true) return null;
  try {
    const { view, seats } = currentCreditPolicy(services, activeBiases);
    const eligible = expiringCreditBoosts(view, seats, route);
    const { boosts, withheld } =
      route.withheldReason === undefined
        ? partitionBySlot(services, eligible, config.pools)
        : withholdAll(eligible, route.withheldReason);
    const unknown = unknownCreditPools(view, seats, route);
    const biases =
      boosts.length === 0
        ? activeBiases
        : [...(activeBiases ?? []), ...expiringCreditBiases(boosts, services.clock())];
    return { view, boosts, withheld, unknown, biases };
  } catch (err) {
    services.log.warn(
      {
        event: "routing.expiring_credit_failed",
        error: err instanceof Error ? err.message : String(err),
      },
      "expiring-credit policy evaluation failed; routing without credit boosts",
    );
    return null;
  }
}

export function withExpiringCreditAnnotation(
  decision: RoutingDecision,
  credit: ExpiringCreditRouting | null,
): RoutingDecision {
  return credit === null ? decision : annotateExpiringCredit(decision, credit);
}
