import type { HandoffRow, Services } from "@penumbra/core";

import {
  resolveProviderConcurrencyDecision,
  resolveSeatConcurrencyDecision,
} from "./provider-concurrency.js";

// Post-dispatch.start handoffs only recover when the worker's staleness is
// this many multiples of the base threshold — deep enough that a transient
// pause cannot trigger a double-dispatch.
const POST_START_STALENESS_MULTIPLIER = 3;

export interface TerminalHandoffNotifier {
  notifyTerminalHandoff(row: HandoffRow, reason: string): void;
}

function getTerminalNotifier(services: Services): TerminalHandoffNotifier | undefined {
  const watchdog = services.watchdog as {
    notifyTerminalHandoff?: TerminalHandoffNotifier["notifyTerminalHandoff"];
  };
  return typeof watchdog.notifyTerminalHandoff === "function"
    ? (watchdog as TerminalHandoffNotifier)
    : undefined;
}

export interface OrphanHandoffRecoveryOpts {
  staleMs?: number;
  intervalMs?: number;
  batchSize?: number;
  failFastMode?: boolean;
}

interface RecoveryResult {
  requeued: number;
  exhausted: number;
  exhaustedRowIds: string[];
  requeuedRowIds: string[];
  _exhaustedRows: HandoffRow[];
  _requeuedRows: HandoffRow[];
}

interface RequeuedReoffer {
  row: HandoffRow;
  from_worker_id: string;
  attempt: number;
  max_attempts: number;
}

export class OrphanHandoffRecoveryService {
  private staleMs: number;
  private intervalMs: number;
  private batchSize: number;
  private failFastMode: boolean;
  private timer: ReturnType<typeof setInterval> | null = null;
  private recoveryInFlight: Promise<void> | null = null;
  private readonly skipLiveRecordedAt = new Map<string, number>();

  constructor(
    private readonly services: Services,
    opts?: OrphanHandoffRecoveryOpts,
  ) {
    this.staleMs = opts?.staleMs ?? 90000;
    this.intervalMs = opts?.intervalMs ?? 15000;
    this.batchSize = opts?.batchSize ?? 100;
    this.failFastMode = opts?.failFastMode ?? false;
  }

  recoverForWorker(workerId: string, opts?: { workerKnownDead?: boolean }): RecoveryResult {
    const ts = this.services.clock().toISOString();
    const deepStale = this.listDeepStaleNeverHeartbeatWorkerIds().filter((id) => id === workerId);
    if (opts?.workerKnownDead) {
      deepStale.push(workerId);
    }
    return this.recoverForWorkerIds(
      [workerId],
      deepStale,
      ts,
      undefined,
      opts?.workerKnownDead ? [workerId] : [],
    );
  }

  async recoverAll(): Promise<void> {
    if (this.recoveryInFlight) {
      await this.recoveryInFlight;
      return;
    }

    this.recoveryInFlight = Promise.resolve().then((): void => {
      const { _exhaustedRows } = this.runOnce();
      const notifier = getTerminalNotifier(this.services);
      if (notifier) {
        for (const row of _exhaustedRows) {
          notifier.notifyTerminalHandoff(row, "worker timeout");
        }
      }
    });

    try {
      await this.recoveryInFlight;
    } finally {
      this.recoveryInFlight = null;
    }
  }

  runOnce(
    workerId?: string,
    opts?: { workerKnownDead?: boolean; claimedBefore?: string },
  ): RecoveryResult {
    const ts = this.services.clock().toISOString();
    if (workerId) {
      const deepStale = this.listDeepStaleNeverHeartbeatWorkerIds().filter((id) => id === workerId);
      if (opts?.workerKnownDead) {
        deepStale.push(workerId);
      }
      return this.recoverForWorkerIds(
        [workerId],
        deepStale,
        ts,
        opts?.claimedBefore,
        opts?.workerKnownDead ? [workerId] : [],
      );
    }
    return this.recoverAllInner(ts);
  }

  private recoverForWorkerIds(
    staleWorkerIds: string[],
    additionalVeryStaleWorkerIds: string[] = [],
    ts: string,
    claimedBefore?: string,
    knownDeadWorkerIds: string[] = [],
  ): RecoveryResult {
    let requeued = 0;
    let exhausted = 0;
    const _exhaustedRows: HandoffRow[] = [];
    const _requeuedRows: HandoffRow[] = [];
    const exhaustedRowIds: string[] = [];
    const requeuedRowIds: string[] = [];
    const reoffers: RequeuedReoffer[] = [];

    if (staleWorkerIds.length === 0) {
      return {
        requeued,
        exhausted,
        exhaustedRowIds,
        requeuedRowIds,
        _exhaustedRows,
        _requeuedRows,
      };
    }

    const MAX_STALE_WORKERS_PER_CALL = 50;
    if (staleWorkerIds.length > MAX_STALE_WORKERS_PER_CALL) {
      this.services.log.warn(
        { count: staleWorkerIds.length, cap: MAX_STALE_WORKERS_PER_CALL },
        "orphan-recovery: too many stale workers, capping this tick",
      );
      staleWorkerIds = staleWorkerIds.slice(0, MAX_STALE_WORKERS_PER_CALL);
    }

    const orphans = this.services.handoffReader.listOrphanedDispatches(
      staleWorkerIds,
      this.batchSize,
      { claimedBefore },
    );

    // Handoffs already past dispatch.start only recover when their worker is
    // DEEPLY stale: a transient pause (GC, CPU saturation) barely crosses the
    // base threshold and the worker is usually still alive — requeueing then
    // double-dispatches the handoff. A dead worker's staleness keeps growing,
    // so the deeper threshold rescues genuinely stuck work.
    const knownDead = new Set(knownDeadWorkerIds);
    const veryStaleWorkers = new Set([
      ...this.services.watchdog.getStaleWorkers(this.staleMs * POST_START_STALENESS_MULTIPLIER),
      ...additionalVeryStaleWorkerIds,
    ]);

    // Perf: wrap per-orphan write+event in a single transaction.
    // Trades a small lock per orphan for atomicity (event row only exists if state transition won the CAS).
    const processOrphan = this.services.db.transaction(
      (orphan: HandoffRow, attempt: number, maxAttempts: number, failFastMode: boolean) => {
        if (!orphan.worker_id) return "skip";
        if (this.hasDispatchStarted(orphan.handoff_id) && !veryStaleWorkers.has(orphan.worker_id)) {
          return "skip";
        }
        // A stale worker heartbeat alone is not proof the dispatch is dead:
        // on an overloaded host the heartbeat loop (or the daemon reading it)
        // stalls while the agent session keeps working and reporting. Only a
        // worker known dead skips this per-handoff liveness check.
        if (!knownDead.has(orphan.worker_id)) {
          const lastActivityTs = this.lastSessionActivityTs(orphan.handoff_id, orphan.worker_id);
          if (lastActivityTs !== null) {
            this.recordRequeueSkippedLive(orphan, lastActivityTs, ts);
            return "skip";
          }
        }
        const orphanedTick = orphan.dispatch_kind === "long_lived_tick";
        const terminal = orphanedTick || failFastMode || attempt >= maxAttempts;
        const won = terminal
          ? this.failOrphanedDispatch(orphan, orphan.worker_id, ts)
          : this.services.handoffWriter.requeueOrphanedDispatch(
              orphan.handoff_id,
              orphan.worker_id,
            );
        if (!won) return "skip";
        this.services.dispatchEventLog.record({
          handoff_id: orphan.handoff_id,
          source: "daemon",
          kind: terminal ? "worker.recovery.exhausted" : "worker.recovery.requeued",
          ts,
          meta: {
            attempt,
            max_attempts: maxAttempts,
            from_worker_id: orphan.worker_id,
            handoff_id: orphan.handoff_id,
            // A re-claim may adopt this attempt's worktree only with proof the
            // attempt is gone; see services/prior-attempt-evidence.ts.
            ...(knownDead.has(orphan.worker_id) ? { worker_known_dead: true } : {}),
            ...(orphanedTick ? { reason: "orphaned_long_lived_tick" } : {}),
          },
        });
        return terminal ? "exhausted" : "requeued";
      },
    );

    for (const orphan of orphans) {
      if (!orphan.worker_id) continue;

      const maxAttempts = orphan.max_dispatch_attempts;
      const attempt = orphan.dispatch_attempts;

      const result = processOrphan(orphan, attempt, maxAttempts, this.failFastMode);
      if (result === "exhausted") {
        exhausted++;
        _exhaustedRows.push(orphan);
        exhaustedRowIds.push(orphan.handoff_id);
      } else if (result === "requeued") {
        const row: HandoffRow = { ...orphan, status: "approved", worker_id: null };
        requeued++;
        _requeuedRows.push(row);
        requeuedRowIds.push(orphan.handoff_id);
        if (
          !resolveProviderConcurrencyDecision(this.services, { to_agent: row.to_agent }) &&
          !resolveSeatConcurrencyDecision(this.services, { to_agent: row.to_agent })
        ) {
          reoffers.push({
            row,
            from_worker_id: orphan.worker_id,
            attempt,
            max_attempts: maxAttempts,
          });
        }
      }
    }

    this.emitReoffers(reoffers, ts);
    return { requeued, exhausted, exhaustedRowIds, requeuedRowIds, _exhaustedRows, _requeuedRows };
  }

  private failOrphanedDispatch(orphan: HandoffRow, workerId: string, ts: string): boolean {
    // Tick rows are closed by the separate boot reconcile. Requeueing their
    // handoffs would rerun a closed tick; the schedule supplies the next one.
    if (orphan.dispatch_kind === "long_lived_tick") {
      return this.services.handoffWriter.markFailed(orphan.handoff_id, {
        reason: "failed_worker_restart: orphaned long-lived tick",
        ts,
        expected_worker_id: workerId,
      });
    }
    return this.services.handoffWriter.failOrphanedDispatchExhausted(orphan.handoff_id, workerId);
  }

  private emitReoffers(reoffers: RequeuedReoffer[], ts: string): void {
    for (const reoffer of reoffers) {
      this.services.handoffEvents.emit(reoffer.row);
      try {
        this.services.dispatchEventLog.record({
          handoff_id: reoffer.row.handoff_id,
          worker_id: null,
          source: "daemon",
          kind: "claim.reoffer",
          ts,
          meta: {
            cause: "orphan_requeue",
            from_worker_id: reoffer.from_worker_id,
            attempt: reoffer.attempt,
            max_attempts: reoffer.max_attempts,
          },
        });
      } catch (err) {
        this.services.log.warn(
          { err, handoff_id: reoffer.row.handoff_id },
          "orphan-recovery: claim reoffer event record failed",
        );
      }
    }
  }

  private recoverAllInner(ts: string): RecoveryResult {
    const deepStaleWorkerIds = this.listDeepStaleNeverHeartbeatWorkerIds();
    const staleWorkerIds = [
      ...new Set([...this.services.watchdog.getStaleWorkers(this.staleMs), ...deepStaleWorkerIds]),
    ];
    return this.recoverForWorkerIds(staleWorkerIds, deepStaleWorkerIds, ts);
  }

  private listDeepStaleNeverHeartbeatWorkerIds(): string[] {
    const cutoff = new Date(
      Date.now() - this.staleMs * POST_START_STALENESS_MULTIPLIER,
    ).toISOString();
    const rows = this.services.db
      .query<{ worker_id: string }, [string]>(
        `SELECT DISTINCT worker_id FROM handoffs
          WHERE status='dispatched'
            AND worker_id IS NOT NULL
            AND last_dispatch_started_at IS NOT NULL
            AND last_dispatch_started_at < ?`,
      )
      .all(cutoff);
    return rows
      .map((row) => row.worker_id)
      .filter((workerId) => !this.hasWatchdogWorker(workerId) && !this.seenRecently(workerId));
  }

  // A worker the watchdog evicted a moment ago is not a "never heartbeated"
  // worker: treating it as one made the very next sweep requeue its started
  // dispatches as deep-stale, bypassing the 3x post-start threshold.
  private seenRecently(workerId: string): boolean {
    const watchdog = this.services.watchdog as {
      lastSeenAt?: (workerId: string) => number | undefined;
    };
    if (typeof watchdog.lastSeenAt !== "function") return false;
    const lastSeen = watchdog.lastSeenAt(workerId);
    return (
      lastSeen !== undefined &&
      Date.now() - lastSeen <= this.staleMs * POST_START_STALENESS_MULTIPLIER
    );
  }

  private hasWatchdogWorker(workerId: string): boolean {
    const watchdog = this.services.watchdog as { hasWorker?: (workerId: string) => boolean };
    return typeof watchdog.hasWorker === "function" ? watchdog.hasWorker(workerId) : false;
  }

  /**
   * Latest event the worker reported for this handoff (agent.heartbeat,
   * tool calls, thoughts, ...) if it is newer than the stale threshold, else
   * null. Daemon-sourced events (claim, reoffer, recovery) are not liveness.
   */
  private lastSessionActivityTs(handoffId: string, workerId: string): string | null {
    const cutoff = new Date(Date.now() - this.staleMs).toISOString();
    const row = this.services.db
      .query<{ ts: string }, [string, string, string]>(
        `SELECT ts FROM dispatch_events
          WHERE handoff_id = ? AND worker_id = ? AND source != 'daemon' AND ts > ?
          ORDER BY ts DESC LIMIT 1`,
      )
      .get(handoffId, workerId, cutoff);
    return row?.ts ?? null;
  }

  private recordRequeueSkippedLive(orphan: HandoffRow, lastActivityTs: string, ts: string): void {
    // The sweep re-evaluates every 15 s; record the skip at most once per
    // stale window per handoff so a long stall does not flood the event log.
    const now = Date.now();
    const last = this.skipLiveRecordedAt.get(orphan.handoff_id);
    if (last !== undefined && now - last < Math.max(this.staleMs, 15_000)) return;
    this.skipLiveRecordedAt.set(orphan.handoff_id, now);
    if (this.skipLiveRecordedAt.size > 1000) {
      const oldest = this.skipLiveRecordedAt.keys().next().value;
      if (oldest !== undefined) this.skipLiveRecordedAt.delete(oldest);
    }
    this.services.log.warn(
      {
        handoff_id: orphan.handoff_id,
        worker_id: orphan.worker_id,
        last_activity_ts: lastActivityTs,
      },
      "orphan-recovery: worker heartbeat stale but dispatch session still active; not requeueing",
    );
    this.services.dispatchEventLog.record({
      handoff_id: orphan.handoff_id,
      worker_id: orphan.worker_id,
      source: "daemon",
      kind: "watchdog.requeue_skipped_live",
      ts,
      meta: {
        worker_id: orphan.worker_id,
        last_activity_ts: lastActivityTs,
        stale_ms: this.staleMs,
      },
    });
  }

  private hasDispatchStarted(handoffId: string): boolean {
    const row = this.services.db
      .query<
        { found: number },
        [string]
      >(`SELECT 1 AS found FROM dispatch_events WHERE handoff_id = ? AND kind = 'dispatch.start' LIMIT 1`)
      .get(handoffId);
    return row !== null;
  }

  start(): { stop: () => void } {
    if (this.intervalMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        void this.recoverAll().catch((err: unknown) => {
          this.services.log.error({ err }, "orphan-recovery: runOnce failed");
        });
      }, this.intervalMs);
    }
    return {
      stop: (): void => {
        if (this.timer) {
          clearInterval(this.timer);
          this.timer = null;
        }
      },
    };
  }
}
