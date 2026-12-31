import type {
  CreditPolicyHandSetBoost,
  CreditPolicyPool,
  CreditPolicyResponse,
  CreditPolicySeat,
  CreditStatusFreshness,
} from "@penumbra/api-contract";

import {
  CREDIT_POOL_ID_RE,
  type PreferExpiringCreditConfig,
  PreferExpiringCreditConfigSchema,
} from "@penumbra/config";
import { z } from "zod";

import type { RoutingBias } from "../readers/routing-bias.js";
import type { RoutingDecision } from "./schemas.js";

import { isTextOnlyAdapter } from "../services/agent-routing.js";

// Expiry-aware credit preference (routing.yaml#prefer_expiring_credit). Pure
// and clock-injected: the daemon reads the status snapshot and passes it in.
// The result only scales scores of seats a route already admits; admission
// stays with the credit gateway.

export const EXPIRING_CREDIT_REASON = "expiring_credit";
export const EXPIRING_CREDIT_WITHHELD_REASON = "expiring_credit_withheld";
export const CREDIT_STATUS_UNKNOWN_REASON = "credit_status_unknown";
export const MAX_CREDIT_STATUS_BYTES = 64 * 1024;

const FUTURE_SKEW_MS = 60_000;
const DAY_MS = 86_400_000n;
const SHARE_SCALE = 10_000n;
const FILE_EDIT_ROLES: ReadonlySet<string> = new Set(["executor", "implementer"]);
const FILE_EDIT_TASK_TYPES: ReadonlySet<string> = new Set([
  "implement_small",
  "implement_substantial",
  "docs_mechanical",
  "debug_diagnose",
  "smoke_test",
]);

const NanosSchema = z.string().regex(/^(?:0|[1-9]\d{0,18})$/u);

const CreditStatusPoolSchema = z.strictObject({
  pool_id: z.string().regex(CREDIT_POOL_ID_RE),
  available: z.boolean(),
  usable_nanos: NanosSchema,
  held_nanos: NanosSchema,
  expires_at: z.iso.datetime(),
  admission_cutoff_at: z.iso.datetime(),
  burn_rate_nanos_per_day: NanosSchema.optional(),
});
type CreditStatusPool = z.infer<typeof CreditStatusPoolSchema>;

/** Credit status snapshot v1, written by the operator's status publisher. */
export const CreditStatusSnapshotSchema = z
  .strictObject({
    schema_version: z.literal(1),
    observed_at: z.iso.datetime(),
    pools: z.array(CreditStatusPoolSchema).max(100),
  })
  .refine((value) => new Set(value.pools.map((p) => p.pool_id)).size === value.pools.length, {
    path: ["pools"],
    message: "pool ids must be unique",
  });
export type CreditStatusSnapshot = z.infer<typeof CreditStatusSnapshotSchema>;

export interface CreditSeatFacts {
  name: string;
  roles: readonly string[];
  adapter?: string;
  pricing_mode?: "api" | "subscription";
  options?: Readonly<Record<string, unknown>>;
}

export interface ExpiringCreditInput {
  config: PreferExpiringCreditConfig | undefined;
  /** Parsed status file contents; undefined when the file is absent or unreadable. */
  status: unknown;
  seats: readonly CreditSeatFacts[];
  now: Date;
  /** Active routing biases; agent boosts on pool seats are reported as hand_set_boosts. */
  biases?: readonly RoutingBias[];
}

export interface ExpiringCreditRoute {
  role: string;
  taskType?: string;
  /** Seats the route already admits (project scope, closed roles). Others are never boosted. */
  candidates: readonly string[];
}

export interface ExpiringCreditBoost {
  agent: string;
  pool_id: string;
  boost: number;
  until: string;
}

/** A boost the pool's credit earned but the seat did not get, with the reason. */
export interface ExpiringCreditWithheld {
  agent: string;
  pool_id: string;
  reason: string;
}

export interface ExpiringCreditUnknownPool {
  pool_id: string;
  cause: Exclude<CreditStatusFreshness["state"], "fresh"> | "pool_not_reported";
}

export interface ExpiringCreditAnnotation {
  boosts: readonly ExpiringCreditBoost[];
  withheld: readonly ExpiringCreditWithheld[];
  unknown: readonly ExpiringCreditUnknownPool[];
}

type PoolCredit = Omit<CreditPolicyPool, "eligible_roles" | "pool_id" | "seats">;

const UNKNOWN_CREDIT: PoolCredit = {
  reason: "credit_status_unknown",
  boost: 1,
  until: null,
  usable_nanos: null,
  held_nanos: null,
  expires_at: null,
  admission_cutoff: null,
  burn_rate_nanos_per_day: null,
  projected_unspent_nanos: null,
  basis: null,
};

export function evaluateExpiringCredit(input: ExpiringCreditInput): CreditPolicyResponse {
  const config = input.config ?? PreferExpiringCreditConfigSchema.parse({});
  const base = {
    policy: "prefer_expiring_credit" as const,
    mode: config.mode,
    evaluated_at: input.now.toISOString(),
    max_boost: config.max_boost,
  };
  if (config.mode === "off") {
    return { ...base, active: false, status: null, pools: [], hand_set_boosts: [] };
  }

  const { freshness, snapshot } = classifyStatus(input.status, input.now, config.max_age_seconds);
  const seatsByName = new Map(input.seats.map((seat) => [seat.name, seat]));
  const pools = Object.entries(config.pools).map(([poolId, seatNames]): CreditPolicyPool => {
    const seats = seatNames.map((name) => seatView(name, seatsByName.get(name)));
    const reported = snapshot?.pools.find((entry) => entry.pool_id === poolId);
    return {
      pool_id: poolId,
      ...(reported === undefined
        ? UNKNOWN_CREDIT
        : poolCredit(reported, input.now, config.max_boost)),
      eligible_roles: [...new Set(seats.flatMap((seat) => seat.eligible_roles))].sort(),
      seats,
    };
  });
  return {
    ...base,
    active: pools.some((p) => p.reason === "expiring_credit" && p.eligible_roles.length > 0),
    status: freshness,
    pools,
    hand_set_boosts: handSetBoosts(config, input.biases),
  };
}

export function expiringCreditBoosts(
  view: CreditPolicyResponse,
  seats: readonly CreditSeatFacts[],
  route: ExpiringCreditRoute,
): ExpiringCreditBoost[] {
  if (view.mode === "off") return [];
  const admits = routeAdmits(seats, route);
  return view.pools.flatMap((pool) => {
    const until = pool.until;
    if (pool.reason !== "expiring_credit" || until === null) return [];
    return pool.seats
      .filter(admits)
      .map((seat) => ({ agent: seat.agent, pool_id: pool.pool_id, boost: pool.boost, until }));
  });
}

/** Unknown-credit pools holding a seat this route would have boosted had the credit been known. */
export function unknownCreditPools(
  view: CreditPolicyResponse,
  seats: readonly CreditSeatFacts[],
  route: ExpiringCreditRoute,
): ExpiringCreditUnknownPool[] {
  if (view.mode === "off") return [];
  const admits = routeAdmits(seats, route);
  const state = view.status?.state ?? "missing";
  const cause = state === "fresh" ? "pool_not_reported" : state;
  return view.pools
    .filter((pool) => pool.reason === "credit_status_unknown" && pool.seats.some(admits))
    .map((pool) => ({ pool_id: pool.pool_id, cause }));
}

function routeAdmits(
  seats: readonly CreditSeatFacts[],
  route: ExpiringCreditRoute,
): (seat: CreditPolicySeat) => boolean {
  const editsFiles =
    FILE_EDIT_ROLES.has(route.role) ||
    (route.taskType !== undefined && FILE_EDIT_TASK_TYPES.has(route.taskType));
  const candidates = new Set(route.candidates);
  const seatsByName = new Map(seats.map((seat) => [seat.name, seat]));
  return (seat) =>
    candidates.has(seat.agent) &&
    seat.eligible_roles.includes(route.role) &&
    (!editsFiles || seatWritesFiles(seatsByName.get(seat.agent)));
}

function handSetBoosts(
  config: PreferExpiringCreditConfig,
  biases: readonly RoutingBias[] | undefined,
): CreditPolicyHandSetBoost[] {
  const poolBySeat = new Map(
    Object.entries(config.pools).flatMap(([poolId, seatNames]) =>
      seatNames.map((seat) => [seat, poolId] as const),
    ),
  );
  return (biases ?? []).flatMap((bias) => {
    if (bias.scope !== "agent" || bias.mode !== "boost") return [];
    const poolId = poolBySeat.get(bias.value);
    if (poolId === undefined) return [];
    return [
      {
        bias_id: bias.bias_id,
        agent: bias.value,
        pool_id: poolId,
        weight: bias.weight,
        expires_at: bias.expires_at,
      },
    ];
  });
}

/** Boosts as agent-scoped boost biases, so both routing engines apply them as they apply a hand-set boost. */
export function expiringCreditBiases(
  boosts: readonly ExpiringCreditBoost[],
  now: Date,
): RoutingBias[] {
  return boosts.map((boost) => ({
    bias_id: `${EXPIRING_CREDIT_REASON}:${boost.pool_id}:${boost.agent}`,
    scope: "agent",
    value: boost.agent,
    mode: "boost",
    weight: boost.boost,
    reason: EXPIRING_CREDIT_REASON,
    created_at: now.toISOString(),
    expires_at: boost.until,
  }));
}

export function annotateExpiringCredit(
  decision: RoutingDecision,
  credit: ExpiringCreditAnnotation,
): RoutingDecision {
  const { boosts, withheld, unknown } = credit;
  if (boosts.length === 0 && withheld.length === 0 && unknown.length === 0) return decision;

  const factors: RoutingDecision["factors"] = [...decision.factors];
  const unknownByCause = new Map<string, string[]>();
  for (const pool of unknown) {
    unknownByCause.set(pool.cause, [...(unknownByCause.get(pool.cause) ?? []), pool.pool_id]);
  }
  for (const [cause, pools] of unknownByCause) {
    factors.push({
      name: CREDIT_STATUS_UNKNOWN_REASON,
      rawValue: `${cause}: ${pools.join(",")}`,
      source: "harness",
    });
  }
  for (const boost of boosts) {
    factors.push({
      name: `${boost.agent}.${EXPIRING_CREDIT_REASON}`,
      rawValue: boost.boost,
      contribution: round(boost.boost - 1),
      source: "harness",
    });
  }
  for (const entry of withheld) {
    factors.push({
      name: `${entry.agent}.${EXPIRING_CREDIT_WITHHELD_REASON}`,
      rawValue: withheldText(entry),
      source: "harness",
    });
  }
  const reasonByAgent = new Map<string, string>([
    ...withheld.map(
      (entry) =>
        [entry.agent, `${EXPIRING_CREDIT_WITHHELD_REASON}: ${withheldText(entry)}`] as const,
    ),
    ...boosts.map((boost) => [boost.agent, boostText(boost)] as const),
  ]);
  const byAgent = new Map(boosts.map((boost) => [boost.agent, boost]));
  const alternatives = decision.alternatives.map((alternative) => {
    const reason = reasonByAgent.get(routeAgent(alternative.routeId));
    if (reason === undefined || alternative.excluded) return alternative;
    return { ...alternative, reasons: [...alternative.reasons, reason] };
  });
  const selectedBoost =
    decision.selected === null ? undefined : byAgent.get(decision.selected.agent);
  const explanation =
    selectedBoost === undefined
      ? decision.explanation
      : [
          ...decision.explanation,
          `Selected seat ${selectedBoost.agent}: ${EXPIRING_CREDIT_REASON} pool ${selectedBoost.pool_id} boost ${String(selectedBoost.boost)} until ${selectedBoost.until}.`,
        ];
  return { ...decision, alternatives, factors, explanation };
}

type StatusRead = { freshness: CreditStatusFreshness; snapshot: CreditStatusSnapshot | undefined };

function classifyStatus(raw: unknown, now: Date, maxAgeSeconds: number): StatusRead {
  const unknown = (
    state: CreditStatusFreshness["state"],
    observedAt: string | null = null,
  ): StatusRead => ({
    freshness: {
      state,
      observed_at: observedAt,
      age_seconds: null,
      max_age_seconds: maxAgeSeconds,
    },
    snapshot: undefined,
  });
  if (raw === undefined) return unknown("missing");
  const parsed = CreditStatusSnapshotSchema.safeParse(raw);
  if (!parsed.success) return unknown("invalid");
  const observedAt = new Date(parsed.data.observed_at).toISOString();
  const ageMs = now.getTime() - Date.parse(observedAt);
  if (ageMs < -FUTURE_SKEW_MS) return unknown("future_dated", observedAt);
  const freshness: CreditStatusFreshness = {
    state: ageMs > maxAgeSeconds * 1000 ? "stale" : "fresh",
    observed_at: observedAt,
    age_seconds: Math.max(0, Math.floor(ageMs / 1000)),
    max_age_seconds: maxAgeSeconds,
  };
  return { freshness, snapshot: freshness.state === "fresh" ? parsed.data : undefined };
}

interface PoolAmounts {
  usable: bigint;
  held: bigint;
  burn: bigint | null;
  expiresMs: number;
  cutoffMs: number;
  remainingMs: number;
  projected: bigint;
}

// projected unspent = usable - held - burn rate x time to cutoff, floored at 0.
function poolAmounts(reported: CreditStatusPool, now: Date): PoolAmounts {
  const usable = BigInt(reported.usable_nanos);
  const held = BigInt(reported.held_nanos);
  const burn =
    reported.burn_rate_nanos_per_day === undefined
      ? null
      : BigInt(reported.burn_rate_nanos_per_day);
  const expiresMs = Date.parse(reported.expires_at);
  const cutoffMs = Math.min(Date.parse(reported.admission_cutoff_at), expiresMs);
  const remainingMs = cutoffMs - now.getTime();
  const burned = remainingMs > 0 ? ((burn ?? 0n) * BigInt(remainingMs)) / DAY_MS : 0n;
  const projected = remainingMs > 0 ? maxBigInt(0n, usable - held - burned) : 0n;
  return { usable, held, burn, expiresMs, cutoffMs, remainingMs, projected };
}

function poolReason(
  reported: CreditStatusPool,
  amounts: PoolAmounts,
  boost: number,
): CreditPolicyPool["reason"] {
  // The gateway reports a pool with an attempt in flight as unavailable with
  // zero usable; check the hold first so that state is not shown as an outage.
  if (amounts.held > 0n) return "pool_held";
  if (!reported.available) return "pool_unavailable";
  if (amounts.usable === 0n) return "no_usable_balance";
  if (amounts.remainingMs <= 0) return "past_admission_cutoff";
  if (boost <= 1) return "no_projected_unspent";
  return "expiring_credit";
}

function poolCredit(reported: CreditStatusPool, now: Date, maxBoost: number): PoolCredit {
  const amounts = poolAmounts(reported, now);
  const boost = amounts.usable > 0n ? derivedBoost(amounts.projected, amounts.usable, maxBoost) : 1;
  const reason = poolReason(reported, amounts, boost);
  const cutoff = new Date(amounts.cutoffMs).toISOString();
  return {
    reason,
    boost: reason === "expiring_credit" ? boost : 1,
    until: reason === "expiring_credit" ? cutoff : null,
    usable_nanos: String(amounts.usable),
    held_nanos: String(amounts.held),
    expires_at: new Date(amounts.expiresMs).toISOString(),
    admission_cutoff: cutoff,
    burn_rate_nanos_per_day: amounts.burn === null ? null : String(amounts.burn),
    projected_unspent_nanos: String(amounts.projected),
    basis: amounts.burn === null ? "no_burn_rate_reported" : "reported_burn_rate",
  };
}

function derivedBoost(projected: bigint, usable: bigint, maxBoost: number): number {
  const share = Number(minBigInt(SHARE_SCALE, (projected * SHARE_SCALE) / usable)) / 10_000;
  return Math.min(maxBoost, round(1 + (maxBoost - 1) * share));
}

function seatView(name: string, seat: CreditSeatFacts | undefined): CreditPolicySeat {
  if (seat === undefined)
    return { agent: name, eligible_roles: [], excluded_reason: "unknown_seat" };
  if (seat.pricing_mode !== "subscription") {
    return { agent: name, eligible_roles: [], excluded_reason: "paid_seat" };
  }
  const roles = [...new Set(seat.roles)]
    .filter((role) => !FILE_EDIT_ROLES.has(role) || seatWritesFiles(seat))
    .sort();
  return {
    agent: name,
    eligible_roles: roles,
    excluded_reason: roles.length === 0 ? "no_capable_role" : null,
  };
}

// Fail closed: only a seat that explicitly enables ACP file writes counts as
// able to edit files; text-only adapters never do.
function seatWritesFiles(seat: CreditSeatFacts | undefined): boolean {
  return (
    seat !== undefined && !isTextOnlyAdapter(seat.adapter) && seat.options?.fsWriteTextFile === true
  );
}

function withheldText(entry: ExpiringCreditWithheld): string {
  return `pool ${entry.pool_id}: ${entry.reason}`;
}

function boostText(boost: ExpiringCreditBoost): string {
  return `${EXPIRING_CREDIT_REASON}: pool ${boost.pool_id} boost ${String(boost.boost)} until ${boost.until}`;
}

function routeAgent(routeId: string): string {
  const separator = routeId.indexOf(":");
  return separator === -1 ? routeId : routeId.slice(separator + 1);
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
