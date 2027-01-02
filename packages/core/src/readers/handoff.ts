import type { WorkspaceContext } from "@penumbra/api-contract";
import type { Database } from "bun:sqlite";

import type { HandoffRow, HandoffStatus } from "../schemas/handoff.js";

import { attributionFilterClauses } from "../attribution/store.js";
import { parseStoredWorkspaceContext } from "../db/workspace-context-column.js";
import { workerHeartbeatStaleMs } from "../worker-heartbeat-stale.js";
import { WORKTREE_GC_LIVE_DISPATCH_HARD_BOUND_MS } from "../worktree/gc-candidates.js";

const ACTIVE_CANCELLATION_STATUSES = [
  "pending",
  "approved",
  "redirected",
  "dispatched",
] as const satisfies readonly HandoffStatus[];
const ACTIVE_CANCELLATION_STATUS_PLACEHOLDERS = ACTIVE_CANCELLATION_STATUSES.map(() => "?").join(
  ",",
);

export interface HandoffReaderOpts {
  db: Database;
}

function coerceBoolCol(v: unknown): boolean | null {
  if (v === 1) return true;
  if (v === 0) return false;
  if (v === null || v === undefined) return null;
  return v as boolean;
}

function normalizeHandoffRow(row: HandoffRow): HandoffRow {
  return {
    ...row,
    use_worktree: coerceBoolCol(row.use_worktree),
    isolated_install: coerceBoolCol(row.isolated_install) ?? undefined,
    open_pr_on_review: coerceBoolCol(row.open_pr_on_review) ?? undefined,
  };
}

function claimableForSeatsWhere(placeholders: string): string {
  return `status IN ('approved','redirected')
              AND dispatch_attempts < max_dispatch_attempts
              AND to_agent IN (${placeholders})`;
}

export class HandoffReader {
  private readonly db: Database;
  constructor(opts: HandoffReaderOpts) {
    this.db = opts.db;
  }

  listPending(opts?: {
    conversation_id?: string;
    to_agent?: string;
    project_id?: string | null;
  }): HandoffRow[] {
    const conditions = [`h.status='pending'`];
    const params: string[] = [];

    if (opts?.conversation_id) {
      conditions.push("h.conversation_id=?");
      params.push(opts.conversation_id);
    }

    if (opts?.to_agent) {
      conditions.push("h.to_agent=?");
      params.push(opts.to_agent);
    }

    if (opts?.project_id === null) {
      conditions.push("h.project_id IS NULL");
    } else if (typeof opts?.project_id === "string") {
      conditions.push("h.project_id=?");
      params.push(opts.project_id);
    }

    const orderByFairRootLoad = `ORDER BY (
      SELECT COUNT(*) FROM handoffs h2
      WHERE h2.status='dispatched' AND h2.root_handoff_id = h.root_handoff_id
    ) ASC,
    h.ts ASC`;
    // Correlated COUNT(*) keeps the claim queue fair while SQLite still uses
    // idx_handoffs_root_status for the dispatched-row lookup in EXPLAIN.
    const sql = `SELECT h.* FROM handoffs h WHERE ${conditions.join(" AND ")} ${orderByFairRootLoad}`;
    return this.db
      .query<HandoffRow, string[]>(sql)
      .all(...params)
      .map(normalizeHandoffRow);
  }

  listByStatus(opts: {
    statuses: HandoffStatus[];
    conversation_id?: string;
    project_id?: string | null;
    to_agent?: string;
  }): HandoffRow[] {
    if (opts.statuses.length === 0) {
      throw new Error("listByStatus: statuses must not be empty");
    }

    const conditions = [`h.status IN (${opts.statuses.map(() => "?").join(",")})`];
    const params: string[] = [...opts.statuses];

    if (opts.conversation_id) {
      conditions.push("h.conversation_id=?");
      params.push(opts.conversation_id);
    }

    if (opts.project_id === null) {
      conditions.push("h.project_id IS NULL");
    } else if (typeof opts.project_id === "string") {
      conditions.push("h.project_id=?");
      params.push(opts.project_id);
    }

    if (opts.to_agent) {
      conditions.push("h.to_agent=?");
      params.push(opts.to_agent);
    }

    const sql = `SELECT h.* FROM handoffs h WHERE ${conditions.join(" AND ")} ORDER BY (
      SELECT COUNT(*) FROM handoffs h2
      WHERE h2.status='dispatched' AND h2.root_handoff_id = h.root_handoff_id
    ) ASC,
    h.ts ASC`;
    return this.db
      .query<HandoffRow, string[]>(sql)
      .all(...params)
      .map(normalizeHandoffRow);
  }

  /** Oldest-first claimable rows for a provider's seats. */
  listClaimableForSeats(opts: { seatNames: string[]; limit: number }): HandoffRow[] {
    if (opts.seatNames.length === 0 || opts.limit <= 0) return [];
    const placeholders = opts.seatNames.map(() => "?").join(",");
    return this.db
      .query<HandoffRow, (string | number)[]>(
        `SELECT * FROM handoffs
            WHERE ${claimableForSeatsWhere(placeholders)}
            ORDER BY ts ASC, handoff_id ASC
            LIMIT ?`,
      )
      .all(...opts.seatNames, opts.limit)
      .map(normalizeHandoffRow);
  }

  countClaimableForSeats(seatNames: string[]): number {
    if (seatNames.length === 0) return 0;
    const placeholders = seatNames.map(() => "?").join(",");
    const row = this.db
      .query<{ n: number }, string[]>(
        `SELECT COUNT(*) AS n FROM handoffs
            WHERE ${claimableForSeatsWhere(placeholders)}`,
      )
      .get(...seatNames);
    return row?.n ?? 0;
  }

  /** Returns dispatched rows whose worker_id is in the stale set.
   *  `claimedBefore` bounds to rows claimed strictly before it (ISO); rows
   *  never stamped with last_dispatch_started_at predate the column and
   *  still qualify. */
  listOrphanedDispatches(
    staleWorkerIds: string[],
    limit?: number,
    opts?: { claimedBefore?: string },
  ): HandoffRow[] {
    if (staleWorkerIds.length === 0) return [];
    const placeholders = staleWorkerIds.map(() => "?").join(",");
    const params: (string | number)[] = [...staleWorkerIds];
    let sql = `SELECT * FROM handoffs WHERE status='dispatched' AND worker_id IN (${placeholders})`;
    if (opts?.claimedBefore !== undefined) {
      sql += " AND (last_dispatch_started_at IS NULL OR last_dispatch_started_at < ?)";
      params.push(opts.claimedBefore);
    }
    sql += " ORDER BY ts ASC";
    if (limit !== undefined) {
      sql += " LIMIT ?";
      params.push(limit);
    }
    return this.db
      .query<HandoffRow, (string | number)[]>(sql)
      .all(...params)
      .map(normalizeHandoffRow);
  }

  countCompletedSince(opts: {
    since: string;
    conversation_id?: string;
    project_id?: string | null;
    to_agent?: string;
    attribution_session?: string;
    attribution_run?: string;
  }): number {
    const conditions = [`status='completed'`, `COALESCE(resolved_at, ts) >= ?`];
    const params: string[] = [opts.since];

    if (opts.conversation_id) {
      conditions.push("conversation_id=?");
      params.push(opts.conversation_id);
    }

    if (opts.project_id === null) {
      conditions.push("project_id IS NULL");
    } else if (typeof opts.project_id === "string") {
      conditions.push("project_id=?");
      params.push(opts.project_id);
    }

    if (opts.to_agent) {
      conditions.push("to_agent=?");
      params.push(opts.to_agent);
    }

    const attribution = attributionFilterClauses({
      session: opts.attribution_session,
      run: opts.attribution_run,
    });
    conditions.push(...attribution.where);
    params.push(...attribution.params);

    const sql = `SELECT COUNT(*) AS count FROM handoffs WHERE ${conditions.join(" AND ")}`;
    const row = this.db.query<{ count: number }, string[]>(sql).get(...params);
    return row?.count ?? 0;
  }

  get(handoff_id: string): HandoffRow | null {
    const row = this.db
      .query<HandoffRow, [string]>(`SELECT * FROM handoffs WHERE handoff_id=?`)
      .get(handoff_id);
    return row ? normalizeHandoffRow(row) : null;
  }

  /** The stored non-git context, or null for a git handoff or an unknown id. */
  getWorkspaceContext(handoff_id: string): WorkspaceContext | null {
    const row = this.db
      .query<
        { workspace_context_json: string | null },
        [string]
      >(`SELECT workspace_context_json FROM handoffs WHERE handoff_id=?`)
      .get(handoff_id);
    return parseStoredWorkspaceContext(handoff_id, row?.workspace_context_json);
  }

  findByBranchName(branch_name: string): HandoffRow | null {
    const row = this.db
      .query<HandoffRow, [string]>(`SELECT * FROM handoffs WHERE branch_name=? LIMIT 1`)
      .get(branch_name);
    return row ? normalizeHandoffRow(row) : null;
  }

  getLatestForConversation(conversation_id: string): HandoffRow | null {
    const row = this.db
      .query<
        HandoffRow,
        [string]
      >(`SELECT * FROM handoffs WHERE conversation_id=? ORDER BY ts DESC LIMIT 1`)
      .get(conversation_id);
    return row ? normalizeHandoffRow(row) : null;
  }

  getRootForConversation(conversation_id: string): HandoffRow | null {
    const row = this.db
      .query<
        HandoffRow,
        [string]
      >(`SELECT * FROM handoffs WHERE conversation_id = ? AND parent_handoff_id IS NULL ORDER BY ts ASC LIMIT 1`)
      .get(conversation_id);
    return row ? normalizeHandoffRow(row) : null;
  }

  /** Lists active handoffs (non-terminal) that have a cancel request. */
  listActiveCancellations(): { conversation_id: string; handoff_id: string }[] {
    return this.db
      .query<{ conversation_id: string; handoff_id: string }, HandoffStatus[]>(
        `SELECT conversation_id, handoff_id FROM handoffs 
         WHERE cancel_requested_at IS NOT NULL 
         AND status IN (${ACTIVE_CANCELLATION_STATUS_PLACEHOLDERS})`,
      )
      .all(...ACTIVE_CANCELLATION_STATUSES);
  }

  listDispatchedCancellationsForWorker(
    worker_id: string,
    opts: { tokenHash: string; now?: Date },
  ): { conversation_id: string; handoff_id: string }[] {
    const now = opts.now ?? new Date();
    const liveDispatchCutoffIso = new Date(
      now.getTime() - WORKTREE_GC_LIVE_DISPATCH_HARD_BOUND_MS,
    ).toISOString();
    const workerLiveSinceMs = now.getTime() - workerHeartbeatStaleMs();
    const isoMs = (column: string): string =>
      `CAST(ROUND((julianday(${column}) - 2440587.5) * 86400000) AS INTEGER)`;
    return this.db
      .query<{ conversation_id: string; handoff_id: string }, (string | number)[]>(
        `SELECT h.conversation_id, h.handoff_id
           FROM handoffs h
          WHERE h.worker_id = ?
            AND h.cancel_requested_at IS NOT NULL
            AND (
              h.status = 'dispatched'
              OR (
                h.status IN ('expired', 'failed')
                AND h.last_dispatch_started_at >= ?
                AND EXISTS (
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
                )
                AND EXISTS (
                  SELECT 1 FROM worker_tokens wt
                   WHERE wt.worker_id = h.worker_id
                     AND wt.token_hash = ?
                     AND wt.revoked_at IS NULL
                     AND wt.last_seen_at >= ?
                     AND wt.issued_at <= ${isoMs("h.last_dispatch_started_at")}
                )
                AND NOT EXISTS (
                  SELECT 1 FROM dispatch_events cancel_done
                   WHERE cancel_done.handoff_id = h.handoff_id
                     AND cancel_done.worker_id = h.worker_id
                     AND cancel_done.source = 'worker'
                     AND cancel_done.kind = 'cancel.dispatched'
                     AND json_extract(cancel_done.meta_json, '$.matched') = 0
                     AND ${isoMs("cancel_done.ts")} >= (
                       SELECT token_incarnation.issued_at
                         FROM worker_tokens token_incarnation
                        WHERE token_incarnation.worker_id = h.worker_id
                          AND token_incarnation.token_hash = ?
                          AND token_incarnation.revoked_at IS NULL
                     )
                )
              )
            )`,
      )
      .all(worker_id, liveDispatchCutoffIso, opts.tokenHash, workerLiveSinceMs, opts.tokenHash);
  }

  /**
   * Walks parent_handoff_id upward, counting hops until a root handoff
   * (parent_handoff_id IS NULL) is reached. Caps at SPAWN_DEPTH_SANITY_CAP
   * (64) to defend against malformed cycles. Returns 0 for root handoffs
   * and for unknown handoff_ids.
   *
   * Used by chain.start to enforce a cumulative recursion depth cap on
   * ACP-spawned chains.
   */
  getSpawnDepth(handoff_id: string): number {
    const SPAWN_DEPTH_SANITY_CAP = 64;
    const stmt = this.db.query<{ parent_handoff_id: string | null }, [string]>(
      `SELECT parent_handoff_id FROM handoffs WHERE handoff_id=?`,
    );
    let cur: string = handoff_id;
    for (let i = 0; i < SPAWN_DEPTH_SANITY_CAP; i++) {
      const row = stmt.get(cur);
      if (!row?.parent_handoff_id) return i;
      cur = row.parent_handoff_id;
    }
    return SPAWN_DEPTH_SANITY_CAP;
  }
}
