import {
  resolveProvider,
  type Services,
  WORKTREE_GC_LIVE_DISPATCH_HARD_BOUND_MS,
} from "@penumbra/core";

import { workerHeartbeatStaleMs } from "../worker-heartbeat-stale.js";

export interface ProviderConcurrencyDecision {
  provider: string;
  providerSeatNames: string[];
  max_in_flight: number;
  in_flight_count: number;
}

type ConcurrencyServices = Pick<Services, "db" | "agentchatConfig" | "providerQuotas"> &
  Partial<Pick<Services, "clock">>;

// Fallback bound for the legacy sweeper drain arm only. A stale-swept session releases
// its slot when its worker posts dispatch.end, when that worker stops heartbeating, or when
// the worker reconciles orphans with a claimed_before after the claim. A row with an open
// worker dispatch is instead bounded by the liveness evidence in the zombie arm below;
// terminal rows without that proof still need this leak cap.
export const STALE_SWEEP_DRAIN_MAX_HOLD_MS = 60 * 60_000;

// Driven by the sweeper's own dispatch.end rows (written in the same transaction as the
// force-fail, ts = resolved_at) through idx_dispatch_events_end_ts; CROSS JOIN pins that
// order so SQLite never scans every failed handoff. The worker is live while the heartbeat
// route has touched one of its tokens within workerHeartbeatStaleMs() (the same freshness
// test as countFreshEligibleWorkers); the row is durable, so the hold survives a daemon
// restart, unlike the watchdog's in-memory map. A NULL worker_id never matches a token.
// A worker.recovery.drain_released row (releaseSweptDrainHolds) ends the hold even while a
// restarted incarnation heartbeats under the same worker_id.
// Params: max-hold cutoff ISO, the seat names, then the worker-liveness cutoff in ms.
export function sweeperDrainingCountSql(placeholders: string): string {
  return `SELECT COUNT(*) AS n
            FROM dispatch_events s
           CROSS JOIN handoffs h
           WHERE s.kind = 'dispatch.end'
             AND s.ts >= ?
             AND s.source = 'sweeper'
             AND h.handoff_id = s.handoff_id
             AND h.to_agent IN (${placeholders})
             AND h.status = 'failed'
             AND h.resolved_by = 'stale-handoff-sweeper'
             AND NOT EXISTS (
               SELECT 1 FROM dispatch_events w
                WHERE w.handoff_id = h.handoff_id
                  AND w.kind = 'dispatch.end'
                  AND w.source = 'worker'
             )
             AND NOT EXISTS (
               SELECT 1 FROM dispatch_events r
                WHERE r.handoff_id = h.handoff_id
                  AND r.kind = 'worker.recovery.drain_released'
             )
             AND EXISTS (
               SELECT 1 FROM worker_tokens t
                WHERE t.worker_id = h.worker_id
                  AND t.revoked_at IS NULL
                  AND t.last_seen_at >= ?
             )`;
}

export function sweeperDrainCutoffIso(now: Date): string {
  return new Date(now.getTime() - STALE_SWEEP_DRAIN_MAX_HOLD_MS).toISOString();
}

const OPEN_WORKER_DISPATCH_SQL = `EXISTS (
             SELECT 1 FROM dispatch_events ds
              WHERE ds.handoff_id = h.handoff_id
                AND ds.kind = 'dispatch.start'
           )
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_events we
              WHERE we.handoff_id = h.handoff_id
                AND we.kind = 'dispatch.end'
                AND we.source = 'worker'
                AND we.ts >= (
                  SELECT MAX(latest_start.ts)
                    FROM dispatch_events latest_start
                   WHERE latest_start.handoff_id = h.handoff_id
                     AND latest_start.kind = 'dispatch.start'
                )
           )
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_events released
              WHERE released.handoff_id = h.handoff_id
                AND released.kind = 'worker.recovery.drain_released'
           )`;

// Terminal rows do not normally hold a capacity slot. The exceptions are open worker
// dispatches: the sweeper drain hold above, and expired/failed rows whose claiming worker
// incarnation is still heartbeating (or whose session is still writing events) without a
// worker dispatch.end. The UNION dedupes rows that satisfy both shapes. The heartbeat arm
// compares token issue time with last_dispatch_started_at at millisecond precision so a
// restarted worker using the same worker_id does not keep a session that died with its
// previous process counted forever. That arm is wall-clock bounded at the same dispatch-age
// hard bound as worktree GC; only direct recent session activity can count an older row.
// Params: max-hold cutoff ISO, seats, worker-liveness cutoff ms, worker-liveness cutoff ms,
// seats, live-dispatch hard-bound cutoff ISO, recent-event cutoff ISO, seats.
export function liveTerminalInFlightCountSql(placeholders: string): string {
  return `SELECT COUNT(*) AS n
            FROM (
${liveTerminalInFlightRowsSql(placeholders)}
            )`;
}

// The same live-terminal rows, unaggregated, so a caller can apply its own
// exclusion — handoffs another process's running claims already own, for
// example — before counting. Params: as liveTerminalInFlightCountSql.
export function liveTerminalInFlightRowsSql(placeholders: string): string {
  return `SELECT h.handoff_id AS handoff_id
                FROM dispatch_events s
               CROSS JOIN handoffs h
               WHERE s.kind = 'dispatch.end'
                 AND s.ts >= ?
                 AND s.source = 'sweeper'
                 AND h.handoff_id = s.handoff_id
                 AND h.to_agent IN (${placeholders})
                 AND h.status = 'failed'
                 AND h.resolved_by = 'stale-handoff-sweeper'
                 AND NOT EXISTS (
                   SELECT 1 FROM dispatch_events w
                    WHERE w.handoff_id = h.handoff_id
                      AND w.kind = 'dispatch.end'
                      AND w.source = 'worker'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM dispatch_events r
                    WHERE r.handoff_id = h.handoff_id
                      AND r.kind = 'worker.recovery.drain_released'
                 )
                 AND EXISTS (
                   SELECT 1 FROM worker_tokens t
                    WHERE t.worker_id = h.worker_id
                      AND t.revoked_at IS NULL
                      AND t.last_seen_at >= ?
                 )
              UNION
              SELECT h.handoff_id AS handoff_id
                FROM worker_tokens t
                JOIN handoffs h ON h.worker_id = t.worker_id
               WHERE t.revoked_at IS NULL
                 AND t.last_seen_at >= ?
                 AND h.status IN ('expired', 'failed')
                 AND h.to_agent IN (${placeholders})
                 AND h.last_dispatch_started_at >= ?
                 AND t.issued_at <= CAST(ROUND((julianday(h.last_dispatch_started_at) - 2440587.5) * 86400000) AS INTEGER)
                 AND ${OPEN_WORKER_DISPATCH_SQL}
              UNION
              SELECT h.handoff_id AS handoff_id
                FROM dispatch_events activity
                JOIN handoffs h ON h.handoff_id = activity.handoff_id
               WHERE activity.ts >= ?
                 AND activity.source = 'worker'
                 AND activity.kind NOT IN ('cancel.received', 'cancel.dispatched')
                 AND h.status IN ('expired', 'failed')
                 AND h.to_agent IN (${placeholders})
                 AND ${OPEN_WORKER_DISPATCH_SQL}`;
}

// A worker reconciles with claimed_before = its boot instant, so every session claimed
// before then died with the previous process whenever the sweeper force-failed it. Keying
// on the sweep time instead would keep a slot held until the max-hold bound for a session
// swept between that boot and a reconcile the worker deferred past it. The claim test is
// listOrphanedDispatches' own (a NULL claim time predates the column), so recovery and
// release agree on which sessions the previous incarnation owned. Same driving index and
// join order as sweeperDrainingCountSql; sweeps older than the max-hold bound no longer hold
// a slot.
// Params: max-hold cutoff ISO, claimed_before ISO, worker_id.
export const SWEPT_DRAIN_RELEASE_CANDIDATES_SQL = `SELECT DISTINCT h.handoff_id AS handoff_id
     FROM dispatch_events s
    CROSS JOIN handoffs h
    WHERE s.kind = 'dispatch.end'
      AND s.ts >= ?
      AND s.source = 'sweeper'
      AND h.handoff_id = s.handoff_id
      AND (h.last_dispatch_started_at IS NULL OR h.last_dispatch_started_at < ?)
      AND h.worker_id = ?
      AND h.status = 'failed'
      AND h.resolved_by = 'stale-handoff-sweeper'
      AND NOT EXISTS (
        SELECT 1 FROM dispatch_events w
         WHERE w.handoff_id = h.handoff_id
           AND w.kind = 'dispatch.end'
           AND w.source = 'worker'
      )
      AND NOT EXISTS (
        SELECT 1 FROM dispatch_events r
         WHERE r.handoff_id = h.handoff_id
           AND r.kind = 'worker.recovery.drain_released'
      )`;

// Releases are rows rather than an in-memory flag so they survive a daemon restart and
// show in the dispatch timeline next to the sweep they end. claimedBefore is compared as
// text with the Z-form stamps claimDispatch writes, so an offset form is normalized here
// rather than trusted to every caller.
export function releaseSweptDrainHolds(
  services: Pick<Services, "db" | "dispatchEventLog" | "clock">,
  worker_id: string,
  claimedBefore: string,
): string[] {
  const now = services.clock();
  const claimedBeforeIso = new Date(claimedBefore).toISOString();
  const released = services.db
    .query<{ handoff_id: string }, [string, string, string]>(SWEPT_DRAIN_RELEASE_CANDIDATES_SQL)
    .all(sweeperDrainCutoffIso(now), claimedBeforeIso, worker_id)
    .map((row) => row.handoff_id);
  services.dispatchEventLog.recordBatch(
    released.map((handoff_id) => ({
      handoff_id,
      worker_id,
      source: "daemon" as const,
      kind: "worker.recovery.drain_released" as const,
      ts: now.toISOString(),
      meta: { claimed_before: claimedBeforeIso },
    })),
  );
  return released;
}

function liveTerminalParams(
  services: ConcurrencyServices,
  providerSeatNames: string[],
): (string | number)[] {
  const now = services.clock?.() ?? new Date();
  const cutoffIso = sweeperDrainCutoffIso(now);
  const workerLiveSinceMs = now.getTime() - workerHeartbeatStaleMs();
  const workerEventSinceIso = new Date(workerLiveSinceMs).toISOString();
  const liveDispatchHardBoundCutoffIso = new Date(
    now.getTime() - WORKTREE_GC_LIVE_DISPATCH_HARD_BOUND_MS,
  ).toISOString();
  return [
    cutoffIso,
    ...providerSeatNames,
    workerLiveSinceMs,
    workerLiveSinceMs,
    ...providerSeatNames,
    liveDispatchHardBoundCutoffIso,
    workerEventSinceIso,
    ...providerSeatNames,
  ];
}

export function countProviderInFlight(
  services: ConcurrencyServices,
  providerSeatNames: string[],
): number {
  if (providerSeatNames.length === 0) return 0;
  const placeholders = providerSeatNames.map(() => "?").join(",");
  const dispatched = services.db
    .query<{ n: number }, string[]>(
      `SELECT COUNT(*) AS n
         FROM handoffs
        WHERE status='dispatched'
          AND to_agent IN (${placeholders})`,
    )
    .get(...providerSeatNames);
  const liveTerminal = services.db
    .query<{ n: number }, (string | number)[]>(liveTerminalInFlightCountSql(placeholders))
    .get(...liveTerminalParams(services, providerSeatNames));
  return (dispatched?.n ?? 0) + (liveTerminal?.n ?? 0);
}

export interface InFlightHandoffRow {
  handoff_id: string;
  to_agent: string | null;
  redirected_to: string | null;
}

// The rows countProviderInFlight counts, itemised: dispatched rows plus the
// live-terminal rows (open worker dispatches on failed/expired handoffs, e.g.
// an agentic cancel grace). Both arms key on to_agent, exactly like the count,
// so a caller attributing occupancy (routing visibility) cannot drift from
// the claim gate. Its length equals countProviderInFlight for the same seats.
export function listProviderInFlightHandoffs(
  services: ConcurrencyServices,
  providerSeatNames: string[],
): InFlightHandoffRow[] {
  if (providerSeatNames.length === 0) return [];
  const placeholders = providerSeatNames.map(() => "?").join(",");
  return services.db
    .query<InFlightHandoffRow, (string | number)[]>(
      `SELECT h.handoff_id AS handoff_id, h.to_agent AS to_agent, h.redirected_to AS redirected_to
         FROM handoffs h
        WHERE h.handoff_id IN (
          SELECT handoff_id FROM handoffs
           WHERE status='dispatched' AND to_agent IN (${placeholders})
          UNION
${liveTerminalInFlightRowsSql(placeholders)}
        )
        ORDER BY h.ts, h.handoff_id`,
    )
    .all(...providerSeatNames, ...liveTerminalParams(services, providerSeatNames));
}

export function resolveProviderConcurrencyDecision(
  services: ConcurrencyServices,
  handoff: { to_agent: string },
): ProviderConcurrencyDecision | null {
  const agentchatConfig = services.agentchatConfig;
  if (!agentchatConfig) return null;
  const agents = agentchatConfig.agents;
  if (!Array.isArray(agents)) return null;
  const handoffAgent = agents.find((agent) => agent.name === handoff.to_agent);
  if (!handoffAgent) return null;

  const provider = resolveProvider(handoffAgent);
  if (!provider) return null;

  const quota = Array.isArray(services.providerQuotas)
    ? services.providerQuotas.find(
        (entry) =>
          entry.provider === provider &&
          entry.model === undefined &&
          entry.max_in_flight !== undefined,
      )
    : undefined;
  if (quota?.max_in_flight === undefined) return null;

  const providerSeatNames = agents
    .filter((agent) => resolveProvider(agent) === provider)
    .map((agent) => agent.name);
  if (providerSeatNames.length === 0) return null;

  return {
    provider,
    providerSeatNames,
    max_in_flight: quota.max_in_flight,
    in_flight_count: countProviderInFlight(services, providerSeatNames),
  };
}

// #257: a seat's own max_in_flight is a second, narrower admission cap on the
// same claim path. In-flight counting reuses countProviderInFlight with a
// one-element seat list so the drain-hold and heartbeat semantics match the
// provider cap exactly.
export interface SeatConcurrencyDecision {
  seat: string;
  provider: string | null;
  max_in_flight: number;
  in_flight_count: number;
}

export function resolveSeatConcurrencyDecision(
  services: ConcurrencyServices,
  handoff: { to_agent: string },
): SeatConcurrencyDecision | null {
  const agents = services.agentchatConfig?.agents;
  if (!Array.isArray(agents)) return null;
  const seat = agents.find((agent) => agent.name === handoff.to_agent);
  if (seat?.max_in_flight === undefined) return null;
  return {
    seat: seat.name,
    provider: resolveProvider(seat),
    max_in_flight: seat.max_in_flight,
    in_flight_count: countProviderInFlight(services, [seat.name]),
  };
}

export interface CapacityGroupConcurrencyDecision {
  group: string;
  memberSeatNames: string[];
  max_in_flight: number;
  in_flight_count: number;
}

export function resolveCapacityGroupDecision(
  services: ConcurrencyServices,
  handoff: { to_agent: string },
): CapacityGroupConcurrencyDecision | null {
  const agents = services.agentchatConfig?.agents;
  if (!Array.isArray(agents)) return null;
  const seat = agents.find((agent) => agent.name === handoff.to_agent);
  const capacityGroup = seat?.capacity_group;
  if (!capacityGroup) return null;

  const memberSeatNames = agents
    .filter((agent) => agent.capacity_group?.id === capacityGroup.id)
    .map((agent) => agent.name);
  if (memberSeatNames.length === 0) return null;

  return {
    group: capacityGroup.id,
    memberSeatNames,
    max_in_flight: capacityGroup.max_in_flight,
    in_flight_count: countProviderInFlight(services, memberSeatNames),
  };
}

export function listCappedGroups(
  services: Pick<Services, "agentchatConfig">,
): { group: string; seatNames: string[]; max_in_flight: number }[] {
  const agents = services.agentchatConfig?.agents;
  if (!Array.isArray(agents)) return [];
  const groups = new Map<string, { group: string; seatNames: string[]; max_in_flight: number }>();
  for (const agent of agents) {
    const capacityGroup = agent.capacity_group;
    if (!capacityGroup) continue;
    const existing = groups.get(capacityGroup.id);
    if (existing) {
      existing.seatNames.push(agent.name);
    } else {
      groups.set(capacityGroup.id, {
        group: capacityGroup.id,
        seatNames: [agent.name],
        max_in_flight: capacityGroup.max_in_flight,
      });
    }
  }
  return [...groups.values()].map((row) => ({
    ...row,
    seatNames: [...row.seatNames].sort(),
  }));
}

export function listCappedProviders(
  services: Pick<Services, "providerQuotas">,
): { provider: string; max_in_flight: number }[] {
  if (!Array.isArray(services.providerQuotas)) return [];
  return services.providerQuotas.flatMap((row) =>
    row.model === undefined && row.max_in_flight !== undefined
      ? [{ provider: row.provider, max_in_flight: row.max_in_flight }]
      : [],
  );
}

export function listCappedSeats(
  services: Pick<Services, "agentchatConfig">,
): { seat: string; provider: string | null; max_in_flight: number }[] {
  const agents = services.agentchatConfig?.agents;
  if (!Array.isArray(agents)) return [];
  return agents.flatMap((agent) =>
    agent.max_in_flight === undefined
      ? []
      : [
          {
            seat: agent.name,
            provider: resolveProvider(agent),
            max_in_flight: agent.max_in_flight,
          },
        ],
  );
}

export function resolveProviderSeatNames(
  services: Pick<Services, "agentchatConfig">,
  provider: string,
): string[] {
  const agents = services.agentchatConfig?.agents;
  if (!Array.isArray(agents)) return [];
  return agents.filter((agent) => resolveProvider(agent) === provider).map((agent) => agent.name);
}

export interface ProviderQuotaStatus {
  provider: string;
  max_in_flight: number;
  in_flight: number;
}

export function listProviderQuotaStatus(services: ConcurrencyServices): ProviderQuotaStatus[] {
  return listCappedProviders(services).map(({ provider, max_in_flight }) => ({
    provider,
    max_in_flight,
    in_flight: countProviderInFlight(services, resolveProviderSeatNames(services, provider)),
  }));
}

export interface SeatQuotaStatus {
  seat: string;
  provider: string | null;
  max_in_flight: number;
  in_flight: number;
}

export function listSeatQuotaStatus(services: ConcurrencyServices): SeatQuotaStatus[] {
  return listCappedSeats(services).map(({ seat, provider, max_in_flight }) => ({
    seat,
    provider,
    max_in_flight,
    in_flight: countProviderInFlight(services, [seat]),
  }));
}

export interface CapacityGroupQuotaStatus {
  group: string;
  seatNames: string[];
  max_in_flight: number;
  in_flight: number;
}

export function listCapacityGroupQuotaStatus(
  services: ConcurrencyServices,
): CapacityGroupQuotaStatus[] {
  return listCappedGroups(services).map(({ group, seatNames, max_in_flight }) => ({
    group,
    seatNames,
    max_in_flight,
    in_flight: countProviderInFlight(services, seatNames),
  }));
}

function recordCapRefusal(
  services: Pick<Services, "db" | "log" | "clock" | "dispatchEventLog">,
  args: {
    handoff_id: string;
    worker_id: string;
    kind:
      | "claim.provider_cap_refused"
      | "claim.seat_cap_refused"
      | "claim.capacity_group_cap_refused";
    logMessage: string;
    path: "precheck" | "cas_loss";
    fields: Record<string, unknown>;
  },
): void {
  try {
    services.log.info(
      {
        handoff_id: args.handoff_id,
        worker_id: args.worker_id,
        ...args.fields,
        path: args.path,
      },
      args.logMessage,
    );
    const shouldRecord =
      args.path === "cas_loss" ||
      !services.db
        .query<{ one: number }, [string, string]>(
          `SELECT 1 AS one
             FROM dispatch_events
            WHERE handoff_id=?
              AND kind=?
            LIMIT 1`,
        )
        .get(args.handoff_id, args.kind);
    if (!shouldRecord) return;
    services.dispatchEventLog.record({
      handoff_id: args.handoff_id,
      worker_id: args.worker_id,
      source: "daemon",
      kind: args.kind,
      ts: services.clock().toISOString(),
      meta: { ...args.fields, path: args.path },
    });
  } catch {
    /* observability must not alter claim refusal behavior */
  }
}

export function recordProviderCapRefusal(
  services: Pick<Services, "db" | "log" | "clock" | "dispatchEventLog">,
  args: {
    handoff_id: string;
    worker_id: string;
    decision: ProviderConcurrencyDecision;
    path: "precheck" | "cas_loss";
  },
): void {
  recordCapRefusal(services, {
    ...args,
    kind: "claim.provider_cap_refused",
    logMessage: "claim refused: provider in-flight cap",
    fields: {
      provider: args.decision.provider,
      max_in_flight: args.decision.max_in_flight,
      in_flight_count: args.decision.in_flight_count,
    },
  });
}

export function recordSeatCapRefusal(
  services: Pick<Services, "db" | "log" | "clock" | "dispatchEventLog">,
  args: {
    handoff_id: string;
    worker_id: string;
    decision: SeatConcurrencyDecision;
    path: "precheck" | "cas_loss";
  },
): void {
  recordCapRefusal(services, {
    ...args,
    kind: "claim.seat_cap_refused",
    logMessage: "claim refused: seat in-flight cap",
    fields: {
      seat: args.decision.seat,
      provider: args.decision.provider,
      max_in_flight: args.decision.max_in_flight,
      in_flight_count: args.decision.in_flight_count,
    },
  });
}

export function recordCapacityGroupCapRefusal(
  services: Pick<Services, "db" | "log" | "clock" | "dispatchEventLog">,
  args: {
    handoff_id: string;
    worker_id: string;
    decision: CapacityGroupConcurrencyDecision;
    path: "precheck" | "cas_loss";
  },
): void {
  recordCapRefusal(services, {
    ...args,
    kind: "claim.capacity_group_cap_refused",
    logMessage: "claim refused: capacity group in-flight cap",
    fields: {
      group: args.decision.group,
      max_in_flight: args.decision.max_in_flight,
      in_flight_count: args.decision.in_flight_count,
    },
  });
}
