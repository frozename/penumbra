import type { Database } from "bun:sqlite";

import { statSync } from "node:fs";

import type { OrphanWorktreeHandle, WorktreeHandle } from "./manager.js";

import { workerHeartbeatStaleMs } from "../worker-heartbeat-stale.js";
import { resolveHandoffBranchName } from "./branch-name.js";

const TERMINAL_STATUSES = new Set(["completed", "failed", "rejected", "expired"]);

export const WORKTREE_GC_LIVE_DISPATCH_HARD_BOUND_MS = 24 * 60 * 60_000;

export interface WorktreeGcDispatchLiveness {
  hasOpenDispatch: boolean;
  dispatchStartedAtMs: number | null;
  hasRecentWorkerEvent: boolean;
  hasFreshWorkerHeartbeat: boolean;
}

export interface WorktreeGcDispatchLivenessInput {
  handoffId: string;
  workerId: string | null | undefined;
  dispatchClaimedAtMs: number | null;
  nowMs: number;
}

export type WorktreeGcDispatchLivenessProbe = (
  input: WorktreeGcDispatchLivenessInput,
) => WorktreeGcDispatchLiveness;

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function freshWorkerHeartbeatMs(
  db: Database,
  workerId: string,
  dispatchClaimedAtMs: number | null,
): number | null {
  const params: (string | number)[] = [workerId];
  let claimFilter = "";
  if (dispatchClaimedAtMs !== null) {
    claimFilter = " AND issued_at <= ?";
    params.push(dispatchClaimedAtMs);
  }
  const row = db
    .query<{ last_seen_at: number | null }, (string | number)[]>(
      `SELECT MAX(last_seen_at) AS last_seen_at
         FROM worker_tokens
        WHERE worker_id=? AND revoked_at IS NULL${claimFilter}`,
    )
    .get(...params);
  return row?.last_seen_at ?? null;
}

export function createWorktreeGcDispatchLivenessProbe(
  db: Database,
  opts: { recentActivityMs?: number } = {},
): WorktreeGcDispatchLivenessProbe {
  const recentActivityMs = opts.recentActivityMs ?? workerHeartbeatStaleMs();
  return (input) => {
    const events = db
      .query<
        {
          dispatch_start_ts: string | null;
          worker_end_ts: string | null;
          last_worker_event_ts: string | null;
          drain_released: number | null;
        },
        [string]
      >(
        `SELECT
           MAX(CASE WHEN kind='dispatch.start' THEN ts END) AS dispatch_start_ts,
           MAX(CASE WHEN kind='dispatch.end' AND source='worker' THEN ts END) AS worker_end_ts,
           MAX(CASE WHEN source='worker' AND kind NOT IN ('cancel.received', 'cancel.dispatched') THEN ts END) AS last_worker_event_ts,
           MAX(CASE WHEN kind='worker.recovery.drain_released' THEN 1 ELSE 0 END) AS drain_released
         FROM dispatch_events
         WHERE handoff_id=?`,
      )
      .get(input.handoffId);

    const dispatchStartTs = events?.dispatch_start_ts ?? null;
    const workerEndTs = events?.worker_end_ts ?? null;
    const dispatchStartedAtMs = parseIsoMs(dispatchStartTs);
    const lastWorkerEventAtMs = parseIsoMs(events?.last_worker_event_ts ?? null);
    const workerHeartbeatAtMs = input.workerId
      ? freshWorkerHeartbeatMs(db, input.workerId, input.dispatchClaimedAtMs)
      : null;

    return {
      hasOpenDispatch:
        dispatchStartTs !== null &&
        (workerEndTs === null || workerEndTs < dispatchStartTs) &&
        events?.drain_released !== 1,
      dispatchStartedAtMs,
      hasRecentWorkerEvent:
        lastWorkerEventAtMs !== null && input.nowMs - lastWorkerEventAtMs <= recentActivityMs,
      hasFreshWorkerHeartbeat:
        workerHeartbeatAtMs !== null && input.nowMs - workerHeartbeatAtMs <= recentActivityMs,
    };
  };
}

export type WorktreeGcCandidateReason =
  | "terminal_tracked"
  | "terminal_orphan"
  | "missing_handoff_orphan";

export interface WorktreeGcCandidate {
  handoff_id: string;
  branch: string;
  status: string;
  resolved_at: string;
  path: string;
  age_ms: number;
  reason: WorktreeGcCandidateReason;
}

interface HandoffLookup {
  get(handoffId: string): {
    handoff_id?: string;
    branch_name?: string | null;
    status: string;
    resolved_at: string | null;
    ts?: string;
    worker_id?: string | null;
    last_dispatch_started_at?: string | null;
  } | null;
}

type HandoffRowForGc = NonNullable<ReturnType<HandoffLookup["get"]>>;

export interface SelectWorktreeGcCandidatesOpts {
  trackedHandles: WorktreeHandle[];
  orphanHandles: OrphanWorktreeHandle[];
  handoffReader: HandoffLookup;
  gracePeriodMs: number;
  nowMs: number;
  getFileMtime?: (targetPath: string) => number;
  dispatchLiveness?: WorktreeGcDispatchLivenessProbe;
  liveDispatchHardBoundMs?: number;
}

type TerminalHandoff = { status: string; resolved_at: string };

function liveDispatchProtected(
  handoff: HandoffRowForGc,
  handoffId: string,
  opts: SelectWorktreeGcCandidatesOpts,
): boolean {
  if (!opts.dispatchLiveness) return false;
  const dispatchClaimedAtMs = parseIsoMs(handoff.last_dispatch_started_at ?? null);
  const liveness = opts.dispatchLiveness({
    handoffId,
    workerId: handoff.worker_id ?? null,
    dispatchClaimedAtMs,
    nowMs: opts.nowMs,
  });
  if (!liveness.hasOpenDispatch) return false;
  if (!liveness.hasRecentWorkerEvent && !liveness.hasFreshWorkerHeartbeat) return false;

  const startedAtMs =
    liveness.dispatchStartedAtMs ?? dispatchClaimedAtMs ?? parseIsoMs(handoff.ts ?? null);
  const hardBoundMs = opts.liveDispatchHardBoundMs ?? WORKTREE_GC_LIVE_DISPATCH_HARD_BOUND_MS;
  if (startedAtMs !== null && opts.nowMs - startedAtMs >= hardBoundMs) return false;
  return true;
}

function terminalHandoffPastGrace(
  handoff: { status: string; resolved_at: string | null } | null,
  nowMs: number,
  gracePeriodMs: number,
): TerminalHandoff | null {
  if (!handoff || !TERMINAL_STATUSES.has(handoff.status)) return null;
  const resolvedAtStr = handoff.resolved_at;
  if (resolvedAtStr === null) return null;
  const resolvedAtMs = new Date(resolvedAtStr).getTime();
  if (nowMs - resolvedAtMs < gracePeriodMs) return null;
  return { status: handoff.status, resolved_at: resolvedAtStr };
}

function pushTrackedCandidate(
  candidates: WorktreeGcCandidate[],
  handle: WorktreeHandle,
  opts: SelectWorktreeGcCandidatesOpts,
): void {
  const handoff = opts.handoffReader.get(handle.handoffId);
  const terminal = terminalHandoffPastGrace(handoff, opts.nowMs, opts.gracePeriodMs);
  if (!terminal) return;
  if (handoff && liveDispatchProtected(handoff, handle.handoffId, opts)) return;
  candidates.push({
    handoff_id: handle.handoffId,
    branch: handle.branchName,
    status: terminal.status,
    resolved_at: terminal.resolved_at,
    path: handle.path,
    age_ms: opts.nowMs - new Date(terminal.resolved_at).getTime(),
    reason: "terminal_tracked",
  });
}

function pushOrphanCandidate(
  candidates: WorktreeGcCandidate[],
  orphan: OrphanWorktreeHandle,
  opts: SelectWorktreeGcCandidatesOpts,
): void {
  const handoff = opts.handoffReader.get(orphan.handoffId);
  if (handoff) {
    const terminal = terminalHandoffPastGrace(handoff, opts.nowMs, opts.gracePeriodMs);
    if (!terminal) return;
    if (liveDispatchProtected(handoff, orphan.handoffId, opts)) return;
    candidates.push({
      handoff_id: orphan.handoffId,
      branch: resolveHandoffBranchName({
        handoff_id: handoff.handoff_id ?? orphan.handoffId,
        branch_name: handoff.branch_name ?? null,
      }),
      status: terminal.status,
      resolved_at: terminal.resolved_at,
      path: orphan.path,
      age_ms: opts.nowMs - new Date(terminal.resolved_at).getTime(),
      reason: "terminal_orphan",
    });
    return;
  }

  let mtimeMs: number;
  try {
    mtimeMs = (opts.getFileMtime ?? fileMtimeMs)(orphan.path);
  } catch {
    return;
  }
  if (opts.nowMs - mtimeMs < opts.gracePeriodMs) return;

  candidates.push({
    handoff_id: orphan.handoffId,
    branch: resolveHandoffBranchName({ handoff_id: orphan.handoffId, branch_name: null }),
    status: "missing",
    resolved_at: new Date(mtimeMs).toISOString(),
    path: orphan.path,
    age_ms: opts.nowMs - mtimeMs,
    reason: "missing_handoff_orphan",
  });
}

export function selectWorktreeGcCandidates(
  opts: SelectWorktreeGcCandidatesOpts,
): WorktreeGcCandidate[] {
  const candidates: WorktreeGcCandidate[] = [];
  for (const handle of opts.trackedHandles) pushTrackedCandidate(candidates, handle, opts);
  for (const orphan of opts.orphanHandles) pushOrphanCandidate(candidates, orphan, opts);
  candidates.sort((a, b) => a.age_ms - b.age_ms);
  return candidates;
}

function fileMtimeMs(targetPath: string): number {
  return statSync(targetPath).mtimeMs;
}
