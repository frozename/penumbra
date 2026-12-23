import type { WorkerAdmission } from "@penumbra/api-contract";
import type { HandoffRow, Services, Watchdog } from "@penumbra/core";

import type { OrphanHandoffRecoveryService } from "./orphan-handoff-recovery.js";

import { workerHeartbeatStaleMs } from "../worker-heartbeat-stale.js";

interface WatchdogFailureNotification {
  kind: "watchdog_failure";
  worker_id: string;
  handoff_id: string;
  conversation_id: string;
  project_id: string | null;
  agent: string | null;
  error_summary: string;
}

// The supervisor ticks the watchdog every 15 s. A gap of more than twice that
// between ticks means the daemon's own event loop was stalled (host overload,
// swap), and heartbeats that workers sent meanwhile are still queued unread.
const DEFAULT_TICK_INTERVAL_MS = 15_000;
const STALL_GAP_MULTIPLIER = 2;
// Evicted workers are remembered for this many stale thresholds so the orphan
// sweep can tell "evicted a moment ago" apart from "never heartbeated since
// boot"; past it the entry carries no information.
const EVICTED_MEMORY_MULTIPLIER = 6;

export class WatchdogService implements Watchdog {
  private readonly admission = new Map<string, WorkerAdmission>();
  private lastHeartbeats = new Map<string, number>();
  private evictedLastSeen = new Map<string, number>();
  // Last time the daemon's event loop was observed running (a tick or a
  // staleness read); a long gap since then is a daemon stall.
  private lastTickAt: number | null = null;
  private unreportedStallMs = 0;
  private readonly timeoutMs: number;
  private readonly tickIntervalMs: number;

  constructor(
    private readonly services: Services,
    timeoutMs?: number,
    opts?: { tickIntervalMs?: number },
  ) {
    this.timeoutMs = timeoutMs ?? workerHeartbeatStaleMs();
    this.tickIntervalMs = opts?.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  }

  workerAdmission(): (WorkerAdmission & { worker_id: string })[] {
    return Array.from(this.admission, ([worker_id, sample]) => ({ ...sample, worker_id }));
  }

  recordHeartbeat(worker_id: string, sample?: WorkerAdmission): void {
    if (sample) this.admission.set(worker_id, sample);
    else this.admission.delete(worker_id);
    this.lastHeartbeats.set(worker_id, Date.now());
    this.evictedLastSeen.delete(worker_id);
  }

  /**
   * Last heartbeat time for a worker, including one the watchdog evicted as
   * stale. Undefined when this daemon has not heard from the worker (recently).
   */
  lastSeenAt(worker_id: string): number | undefined {
    return this.lastHeartbeats.get(worker_id) ?? this.evictedLastSeen.get(worker_id);
  }

  hasActiveWorker(timeoutMs: number): boolean {
    const now = Date.now();
    for (const lastSeen of this.lastHeartbeats.values()) {
      if (now - lastSeen <= timeoutMs) return true;
    }
    return false;
  }

  getStaleWorkers(timeoutMs: number): string[] {
    return this.getStaleHeartbeatAges(timeoutMs).map(({ worker_id }) => worker_id);
  }

  getStaleHeartbeatAges(timeoutMs: number): { worker_id: string; last_seen_age_ms: number }[] {
    const now = Date.now();
    // The orphan sweep runs on its own interval and can be due before the
    // watchdog tick after a daemon stall: credit the stall here too, so a
    // reader never sees heartbeat ages that include the daemon's own freeze.
    this.unreportedStallMs += this.applyDaemonStallCredit(now);
    const stale = [];
    for (const [worker_id, lastSeen] of this.lastHeartbeats) {
      const last_seen_age_ms = now - lastSeen;
      if (last_seen_age_ms > timeoutMs) stale.push({ worker_id, last_seen_age_ms });
    }
    return stale;
  }

  hasWorker(worker_id: string): boolean {
    return this.lastHeartbeats.has(worker_id);
  }

  tick = (): Promise<void> => {
    const now = Date.now();
    const tickTs = new Date(now).toISOString();
    const daemonStallMs = this.creditDaemonStall(now);
    this.pruneEvicted(now);
    const snapshot = new Map(this.lastHeartbeats);
    let staleCount = 0;

    const recoveryService = this.services.orphanHandoffRecovery as
      | OrphanHandoffRecoveryService
      | undefined;

    for (const [worker_id, lastSeen] of snapshot) {
      if (now - lastSeen > this.timeoutMs) {
        staleCount++;
        this.services.log.warn(
          { worker_id },
          "worker watchdog timeout; processing associated handoffs",
        );
        this.processStaleWorker(worker_id, lastSeen, now, tickTs, recoveryService);
        this.lastHeartbeats.delete(worker_id);
        this.admission.delete(worker_id);
        this.evictedLastSeen.set(worker_id, lastSeen);
      }
    }
    this.services.dispatchEventLog.record({
      handoff_id: "",
      source: "daemon",
      kind: "watchdog.tick",
      ts: tickTs,
      meta: {
        workers_checked: snapshot.size,
        stale_count: staleCount,
        ...(daemonStallMs > 0 ? { daemon_stall_ms: daemonStallMs } : {}),
      },
    });
    return Promise.resolve();
  };

  /**
   * When the daemon itself was frozen, workers' heartbeats could not be
   * received, so the frozen span must not count toward their staleness. Shift
   * every last-seen forward by the stall and report it; returns 0 otherwise.
   */
  private creditDaemonStall(now: number): number {
    const stallMs = this.unreportedStallMs + this.applyDaemonStallCredit(now);
    this.unreportedStallMs = 0;
    return stallMs;
  }

  private applyDaemonStallCredit(now: number): number {
    const previous = this.lastTickAt;
    this.lastTickAt = now;
    if (previous === null) return 0;
    const gap = now - previous;
    if (gap <= this.tickIntervalMs * STALL_GAP_MULTIPLIER) return 0;
    const stallMs = gap - this.tickIntervalMs;
    for (const [worker_id, lastSeen] of this.lastHeartbeats) {
      this.lastHeartbeats.set(worker_id, Math.min(now, lastSeen + stallMs));
    }
    for (const [worker_id, lastSeen] of this.evictedLastSeen) {
      this.evictedLastSeen.set(worker_id, Math.min(now, lastSeen + stallMs));
    }
    this.services.log.warn(
      { daemon_stall_ms: stallMs, tick_gap_ms: gap },
      "watchdog: daemon event loop stalled; not charging the stall to worker heartbeats",
    );
    return stallMs;
  }

  private pruneEvicted(now: number): void {
    const horizon = this.timeoutMs * EVICTED_MEMORY_MULTIPLIER;
    for (const [worker_id, lastSeen] of this.evictedLastSeen) {
      if (now - lastSeen > horizon) this.evictedLastSeen.delete(worker_id);
    }
  }

  private processStaleWorker(
    worker_id: string,
    lastSeen: number,
    now: number,
    tickTs: string,
    recoveryService: OrphanHandoffRecoveryService | undefined,
  ): void {
    if (recoveryService) {
      const { _exhaustedRows } = recoveryService.runOnce(worker_id);
      for (const row of _exhaustedRows) {
        this.notifyTerminalHandoff(row, "worker timeout");
      }
      return;
    }
    // Fallback if no recovery service wired (e.g. some test fixtures)
    const affectedHandoffs = this.services.db
      .query<
        HandoffRow,
        [string]
      >("SELECT * FROM handoffs WHERE worker_id=? AND status='dispatched'")
      .all(worker_id);

    for (const row of affectedHandoffs) {
      this.services.handoffWriter.markFailed(row.handoff_id, {
        reason: "worker timeout",
        ts: tickTs,
        resolved_by: "watchdog",
        expected_worker_id: worker_id,
      });
      this.services.dispatchEventLog.record({
        handoff_id: row.handoff_id,
        worker_id,
        source: "daemon",
        kind: "watchdog.auto_fail",
        ts: tickTs,
        meta: { worker_id, ms_since_heartbeat: now - lastSeen },
      });
      this.notifyTerminalHandoff(row, "worker timeout");
    }
  }

  notifyTerminalHandoff(
    row: Pick<
      HandoffRow,
      "handoff_id" | "conversation_id" | "project_id" | "to_agent" | "worker_id"
    >,
    error_summary: string,
  ): void {
    if (!row.worker_id) return;
    this.emitFailureNotification({
      kind: "watchdog_failure",
      worker_id: row.worker_id,
      handoff_id: row.handoff_id,
      conversation_id: row.conversation_id,
      project_id: row.project_id,
      agent: row.to_agent,
      error_summary,
    });

    this.services.conversationStream.emit(row.conversation_id, {
      type: "chain-end",
      chain_id: row.conversation_id,
      reason: "error",
    });
  }

  private emitFailureNotification(event: WatchdogFailureNotification): void {
    const notificationEvents = this.services.notificationEvents;
    if (!notificationEvents) return;

    try {
      notificationEvents.emit(event);
    } catch {
      // Notification bus errors must not propagate and kill the watchdog tick.
    }
  }
}
