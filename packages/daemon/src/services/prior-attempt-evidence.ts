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
  /** Latest event the prior worker reported for this handoff within the stale window. */
  last_activity_ts: string | null;
  /** The prior worker was known dead (process exit, boot reconcile) when requeued. */
  worker_known_dead: boolean;
  /** The prior worker reported `dispatch.end` for this handoff after the requeue. */
  dispatch_ended: boolean;
  /** No session activity within the stale window AND (worker known dead OR dispatch ended). */
  dead: boolean;
}

interface RequeueRow {
  id: number;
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
      `SELECT id, meta_json FROM dispatch_events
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
      dead: false,
    };
  }
  const cutoff = new Date(nowMs - staleMs).toISOString();
  const activity = services.db
    .query<{ ts: string }, [string, string, string]>(
      `SELECT ts FROM dispatch_events
        WHERE handoff_id = ? AND worker_id = ? AND source != 'daemon' AND ts > ?
        ORDER BY ts DESC LIMIT 1`,
    )
    .get(handoffId, priorWorkerId, cutoff);
  const ended = services.db
    .query<{ id: number }, [string, string, number]>(
      `SELECT id FROM dispatch_events
        WHERE handoff_id = ? AND worker_id = ? AND kind = 'dispatch.end' AND id > ?
        LIMIT 1`,
    )
    .get(handoffId, priorWorkerId, requeue.id);
  const lastActivityTs = activity?.ts ?? null;
  const dispatchEnded = ended !== null;
  return {
    prior_worker_id: priorWorkerId,
    last_activity_ts: lastActivityTs,
    worker_known_dead: workerKnownDead,
    dispatch_ended: dispatchEnded,
    dead: lastActivityTs === null && (workerKnownDead || dispatchEnded),
  };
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
