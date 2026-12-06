import type { Services } from "@penumbra/core";

/**
 * What the daemon knows about the prior (requeued) attempt of a handoff when
 * it is re-claimed. A re-claim may adopt the prior attempt's worktree only
 * when `dead` is true; otherwise two agents could end up working in one
 * directory (a falsely requeued session keeps committing there).
 */
export interface PriorAttemptEvidence {
  /** Worker that held the attempt the latest `worker.recovery.requeued` took away. */
  prior_worker_id: string | null;
  /**
   * Latest event the prior worker reported for this handoff AFTER the requeue
   * (and after its `dispatch.end`, if any) within the stale window. Events the
   * attempt sent before it was requeued are not liveness: a process that
   * crashed reported right up to its death.
   */
  last_activity_ts: string | null;
  /** The prior worker was known dead (process exit, boot reconcile) when requeued. */
  worker_known_dead: boolean;
  /** The prior worker reported `dispatch.end` for this handoff after the requeue. */
  dispatch_ended: boolean;
  /**
   * The prior worker registered again after the requeue: its process
   * restarted (a seat that crashed and came back under the same worker id).
   */
  worker_reregistered: boolean;
  /**
   * No post-requeue session activity within the stale window AND (worker
   * known dead OR dispatch ended OR worker re-registered).
   */
  dead: boolean;
}

interface RequeueRow {
  id: number;
  ts: string;
  meta_json: string | null;
}

/**
 * Liveness reads the worker-supplied event `ts`: dispatch_events has no
 * daemon receive-time column. A worker whose clock runs ahead of the daemon's
 * can therefore look live for up to that skew after it died, which errs on
 * the side of not adopting (the safe direction for this check).
 */
export function priorAttemptEvidence(
  services: Services,
  handoffId: string,
  staleMs: number,
  nowMs: number = Date.now(),
): PriorAttemptEvidence {
  const requeue = services.db
    .query<RequeueRow, [string]>(
      `SELECT id, ts, meta_json FROM dispatch_events
        WHERE handoff_id = ? AND kind = 'worker.recovery.requeued'
        ORDER BY id DESC LIMIT 1`,
    )
    .get(handoffId);
  const meta = parseMeta(requeue?.meta_json ?? null);
  const priorWorkerId = typeof meta.from_worker_id === "string" ? meta.from_worker_id : null;
  const workerKnownDead = meta.worker_known_dead === true;
  if (requeue === null || priorWorkerId === null) {
    return {
      prior_worker_id: null,
      last_activity_ts: null,
      worker_known_dead: false,
      dispatch_ended: false,
      worker_reregistered: false,
      dead: false,
    };
  }
  const ended = services.db
    .query<{ id: number }, [string, string, number]>(
      `SELECT id FROM dispatch_events
        WHERE handoff_id = ? AND worker_id = ? AND kind = 'dispatch.end' AND id > ?
        ORDER BY id DESC LIMIT 1`,
    )
    .get(handoffId, priorWorkerId, requeue.id);
  // Row ids are the daemon's receive order, so "after the requeue" does not
  // depend on the worker's clock. The ts cutoff still reads the worker clock.
  const cutoff = new Date(nowMs - staleMs).toISOString();
  const activity = services.db
    .query<{ ts: string }, [string, string, number, string]>(
      `SELECT ts FROM dispatch_events
        WHERE handoff_id = ? AND worker_id = ? AND source != 'daemon' AND id > ? AND ts > ?
        ORDER BY ts DESC LIMIT 1`,
    )
    .get(handoffId, priorWorkerId, ended?.id ?? requeue.id, cutoff);
  const lastActivityTs = activity?.ts ?? null;
  const dispatchEnded = ended !== null;
  const workerReregistered = reregisteredSince(services, priorWorkerId, requeue.ts);
  return {
    prior_worker_id: priorWorkerId,
    last_activity_ts: lastActivityTs,
    worker_known_dead: workerKnownDead,
    dispatch_ended: dispatchEnded,
    worker_reregistered: workerReregistered,
    dead: lastActivityTs === null && (workerKnownDead || dispatchEnded || workerReregistered),
  };
}

/**
 * Whether the worker registered (minted a worker token) after `sinceIso`.
 * Both sides are daemon clock. A worker also re-registers without restarting
 * when its token is rejected (401); the post-requeue activity check above
 * still keeps such a still-running attempt from being declared dead.
 */
function reregisteredSince(services: Services, workerId: string, sinceIso: string): boolean {
  const sinceMs = Date.parse(sinceIso);
  if (!Number.isFinite(sinceMs)) return false;
  try {
    const row = services.db
      .query<
        { n: number },
        [string, number]
      >(`SELECT 1 AS n FROM worker_tokens WHERE worker_id = ? AND issued_at > ? LIMIT 1`)
      .get(workerId, sinceMs);
    return row !== null;
  } catch {
    // No token table (a stripped-down DB): no proof of a restart.
    return false;
  }
}

function parseMeta(raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
