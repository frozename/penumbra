import type { CommitIntegrityEvidence, DispatchEventInput, Logger } from "@penumbra/core";

import {
  type HandoffCompletionEvidence,
  HandoffCompletionEvidenceSchema,
  POST_IMPLEMENTATION_REVIEW_RESOLVER,
} from "@penumbra/api-contract";

import type { DispatchHandoffResult } from "../cli/dispatch-handoff.js";
import type { AutocommitResult } from "./autocommit-on-chain-end.js";
import type { DiscordNotificationEvent } from "./discord-events.js";
import type { TerminalReport, TerminalReportStatus } from "./terminal-outbox.js";

import { detectClassifierDecline } from "../classifier-decline.js";
import { pendingObservationsOf } from "../cli/dispatch-handoff.js";
import { isTerminalHttpStatus, PenumbraHttpError } from "../penumbra-client.js";

/**
 * Minimal structural shape the dispatcher reads off a handoff row. Public
 * callbacks are generic over `H extends DispatcherHandoff` so consumers can
 * pass HandoffRow (or any extended shape) into dispatch/onChainEnd/etc. and
 * read their own fields without a per-callback cast.
 */
export interface DispatcherHandoff {
  handoff_id: string;
  conversation_id: string;
  project_id?: string | null;
  to_agent: string;
  message?: string;
  adapter?: string | null;
  hop_idx?: number;
  use_worktree?: boolean | null;
  isolated_install?: boolean | null;
  chain_task_type?: string | null;
  resolved_by?: string | null;
  /** From the claim response on a re-claim; see WorkerDispatcherDeps.claim. */
  prior_attempt_dead?: boolean | null;
  /** The seat's required read policy from the claim response; see
   *  WorkerDispatcherDeps.claim. The worker enforces it fail-closed. */
  seat_read_policy?: "deny_sensitive" | null;
}

export interface WorkerDispatcherDeps<H extends DispatcherHandoff = DispatcherHandoff> {
  /**
   * `prior_attempt_dead` is set on a re-claim of a requeued handoff: the
   * daemon's proof that the prior attempt is gone, required before the
   * worktree manager adopts that attempt's worktree.
   */
  claim: (handoff_id: string) => Promise<{
    status: string;
    prior_attempt_dead?: boolean;
    /** The seat's required read policy, per the daemon's claim gate. */
    seat_read_policy?: "deny_sensitive";
    /** The claimed dispatch attempt, echoed back in completion evidence. */
    dispatch_attempt?: number;
  }>;
  dispatch: (
    handoff: H,
    onChunk: (delta: string) => void,
    signal: AbortSignal,
  ) => Promise<DispatchHandoffResult>;
  postProgress: (
    handoff_id: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<void>;
  complete: (handoff_id: string) => Promise<void>;
  /**
   * Marks a handoff durably failed with an error summary. Invoked instead of
   * complete() when a dispatch ends in error so the row stays recoverable
   * (retry / sweep) instead of being masked as a successful completion.
   */
  markFailed: (handoff_id: string, reason: string) => Promise<void>;
  log: Logger;
  concurrency: number;
  /**
   * Called when a chain terminated.
   */
  onChainEnd?: (
    handoff: H,
    reason: string,
    worktreeChanged: boolean | null,
    dirty: boolean | null,
    committed: boolean | null,
    wallMs: number | null,
    frameworkOverheadMs: number | null,
    finalResponseText: string | null,
  ) => void;
  /**
   * Optional recovery hook invoked for completed chains that ended with a
   * dirty worktree but no explicit commit. The worker provides the concrete
   * git add/commit implementation; its outcome is stamped into dispatch.end
   * meta so the dispatch record shows the round was autocommitted.
   */
  autocommitOnChainEnd?: (handoff: H) => Promise<AutocommitResult | undefined>;
  /**
   * Called when this worker did not win the row: retryable claim failure,
   * terminal 409 claim conflict, or barrier-failure markFailed fallback.
   * The host (e.g. the worker bin) should mark the handoff_id as eligible for
   * re-discovery so a future SSE/poll event re-triggers handle(). Without this,
   * dedup state in the event source would suppress the row.
   */
  onClaimRetryable?: (handoff_id: string) => void;
  onEvent?: (event: DispatchEventInput) => void;
  onDispatchEvent?: (event: DiscordNotificationEvent) => void;
  dispatchStartBarrier?: (event: DispatchEventInput) => Promise<void>;
  workerId?: string;
  /**
   * Optional pre-claim grace (ms) for cross-project warm-pooled handoffs: a
   * worker that is NOT home for the handoff's project holds back this long so a
   * home-repoRoot worker (which owns the matching warm connection) wins the
   * first-poll claim and reuses it instead of cold-starting. Returns 0 to claim
   * immediately (home worker, non-warm agent, or affinity disabled). The grace
   * is awaited BEFORE the conv-lock/semaphore, so it never pins a slot; if no
   * home worker claims within it, this worker still claims (overflow preserved).
   * See worker/claim-affinity.ts.
   */
  claimGraceMs?: (handoff: H) => number;
  /**
   * Optional host-memory admission, awaited after the semaphore and before the
   * claim. Resolving false leaves the handoff unclaimed (re-offered later via
   * onClaimRetryable) instead of starting an agent into a full host. The
   * signal aborts on cancel/stop.
   */
  admitClaim?: (handoff: H, signal: AbortSignal) => Promise<boolean>;
  /** Injectable delay (test seam); defaults to setTimeout. */
  delay?: (ms: number) => Promise<void>;
  /**
   * Optional probe invoked just before dispatch.end emission. The result is
   * persisted into dispatch.end's meta so the dispatch reliability classifier
   * can detect "completed" handoffs that produced no actual file changes —
   * notably the gemini-acp pattern of reporting success without writing
   * anything. Captured here (not in the audit) because by the time an
   * operator reviews, main may have moved past the worktree's HEAD,
   * destroying the signal.
   */
  getWorktreeSnapshot?: (handoffId: string) => Promise<SnapshotResult>;
  /**
   * #297: optional hook invoked once per dispatch, immediately before its
   * dispatch.end is emitted or handed to reportTerminal. The worker uses it to
   * write buffered thought text and free per-dispatch thought-capture state.
   * A throw is logged and does not stop dispatch.end.
   */
  beforeDispatchEnd?: (handoffId: string) => void;
  /**
   * Optional durable terminal reporter (the terminal outbox). When wired,
   * finalizeDispatch hands it the pending observations, the dispatch.end
   * event, and the complete/fail call as a single report instead of posting
   * them through the lossy event queue + direct calls.
   */
  reportTerminal?: (report: TerminalReport) => Promise<TerminalReportStatus>;
  /** Per-flight timeout for mid-turn token progress posts (test seam). */
  progressPostTimeoutMs?: number;
  /** Timeout for the post-turn progress posts (tail flush, hop-end, chain-end). */
  postTurnProgressTimeoutMs?: number;
}

export interface WorkerDispatcher<H extends DispatcherHandoff = DispatcherHandoff> {
  handle(handoff: H): Promise<void>;
  /** Aborts any active dispatch for the given conversation. */
  cancel(conversation_id: string, handoff_id?: string): void;
  /** Resolves once no in-flight or queued handoffs remain. */
  idle(): Promise<void>;
  /** Aborts all active dispatches and clears state. */
  stop(): void;
  /** @internal Test-only diagnostics. Not part of the runtime contract. */
  __internals(): {
    claimRetryStateSize: number;
    pendingCancelsByHandoffSize: number;
    pendingCancelsByHandoffKeys: string[];
    pendingCancelsByConvSize: number;
    pendingCancelsByConvKeys: string[];
    pendingCancelSize: number;
    progressBufferBytes: number;
    progressBufferedChunks: number;
  };
}

interface SnapshotResult {
  worktreeChanged: boolean | null;
  dirty: boolean | null;
  committed: boolean | null;
  commitIntegrity?: CommitIntegrityEvidence | null;
}

interface ClaimRetryEntry {
  attempts: number;
  resumeAtMs: number;
}

interface PendingCancelEntry {
  tsMs: number;
}

interface ProgressState {
  bufferParts: string[];
  bufferBytes: number;
  bufferedChunks: number;
  truncated: boolean;
  seq: number;
  inflightProgress: Promise<void> | null;
  batchTimer: ReturnType<typeof setTimeout> | null;
}

interface DispatchSnapshotState {
  captured: SnapshotResult | null;
}

interface DispatchOutcomeState {
  status: "ok" | "error" | "aborted";
  result: DispatchHandoffResult | null;
  errorText: string | null;
}

interface DispatchLifecycleContext {
  abort: AbortController;
  dispatchStart: number;
  dispatchAttempt?: number;
  snapshot: DispatchSnapshotState;
  outcome: DispatchOutcomeState;
  progress: ProgressState;
  autocommit: { committed: boolean; sha: string | null };
  /** Post-adapter observe envelopes salvaged from a thrown dispatch error. */
  pendingObservations: Record<string, unknown>[];
}

interface Semaphore {
  acquire: () => Promise<void>;
  release: () => void;
}

interface ConvLocks {
  acquire: (conv: string) => Promise<() => void>;
}

const STALE_CLAIM_RETRY_MS = 5 * 60_000;
const MAX_CLAIM_RETRY_STATE = 1_000;
const STALE_PENDING_CANCEL_MS = STALE_CLAIM_RETRY_MS;
const MAX_PENDING_CANCEL_STATE = 1_000;
const CLAIM_BACKOFF_CAP_MS = 30_000;
const CLAIM_BACKOFF_BASE_MS = 1_000;
const PROGRESS_BATCH_MS = 100;
const PROGRESS_COOLDOWN_MS = 100;
const PROGRESS_POST_TIMEOUT_MS = 5_000;
const POST_TURN_PROGRESS_TIMEOUT_MS = 5_000;
const PROGRESS_BUFFER_MAX_BYTES = 16_384;
const PROGRESS_BUFFER_MAX_CHUNKS = 64;
const PROGRESS_BUFFER_TRUNCATION_MARKER = "[... truncated progress ...]\n";

// #261: fail root worktree turns that end with no tool calls and no worktree change.
const NO_PROGRESS_ERROR = "no_progress: turn ended with no tool calls and no worktree change";
const TEXT_ONLY_TASK_TYPES: ReadonlySet<string> = new Set([
  "smoke_test",
  "health_check",
  "plan_refine",
]);

function defaultDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function progressBufferText(progress: ProgressState): string {
  return progress.bufferParts.join("");
}

function progressBufferAppend(progress: ProgressState, delta: string): void {
  progress.bufferParts.push(delta);
  progress.bufferBytes += delta.length;
  progress.bufferedChunks += 1;
  progress.truncated = false;
  while (
    progress.bufferedChunks > PROGRESS_BUFFER_MAX_CHUNKS ||
    progress.bufferBytes > PROGRESS_BUFFER_MAX_BYTES
  ) {
    const removed = progress.bufferParts.shift();
    if (removed === undefined) {
      break;
    }
    progress.bufferBytes -= removed.length;
    progress.bufferedChunks -= 1;
    progress.truncated = true;
  }
  while (progress.truncated && progress.bufferParts.length >= PROGRESS_BUFFER_MAX_CHUNKS) {
    const removed = progress.bufferParts.shift();
    if (removed === undefined) {
      break;
    }
    progress.bufferBytes -= removed.length;
    progress.bufferedChunks -= 1;
  }
  if (progress.truncated && progress.bufferParts[0] !== PROGRESS_BUFFER_TRUNCATION_MARKER) {
    progress.bufferParts.unshift(PROGRESS_BUFFER_TRUNCATION_MARKER);
    progress.bufferBytes += PROGRESS_BUFFER_TRUNCATION_MARKER.length;
    progress.bufferedChunks += 1;
  }
}

function progressBufferDrain(progress: ProgressState): string {
  const text = progressBufferText(progress);
  progress.bufferParts = [];
  progress.bufferBytes = 0;
  progress.bufferedChunks = 0;
  progress.truncated = false;
  return text;
}

function createProgressTimeoutSignal(timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  if (typeof AbortSignal.timeout === "function") {
    return {
      signal: AbortSignal.timeout(timeoutMs),
      cleanup: (): void => {
        return undefined;
      },
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: (): void => {
      clearTimeout(timer);
    },
  };
}

function makeSemaphore(initial: number): Semaphore {
  let value = initial;
  const waiters: (() => void)[] = [];
  return {
    acquire: (): Promise<void> => {
      if (value > 0) {
        value--;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => waiters.push(resolve));
    },
    release: (): void => {
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        value++;
      }
    },
  };
}

function makeConvLocks(): ConvLocks {
  const locks = new Map<string, Promise<void>>();
  return {
    acquire: async (conv: string): Promise<() => void> => {
      let existing = locks.get(conv);
      while (existing !== undefined) {
        await existing;
        existing = locks.get(conv);
      }
      let release!: () => void;
      const p = new Promise<void>((r) => {
        release = r;
      });
      locks.set(conv, p);
      return (): void => {
        locks.delete(conv);
        release();
      };
    },
  };
}

function claimRetryDelayMs(attempts: number): number {
  const backoff = Math.min(
    CLAIM_BACKOFF_CAP_MS,
    CLAIM_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
  );
  const jitter = backoff * (0.2 * Math.random());
  return Math.min(CLAIM_BACKOFF_CAP_MS, Math.round(backoff + jitter));
}

// Bound claimRetryState so a handoff that fails a retryable claim and then
// goes terminal upstream (e.g. orphan sweeper marks it failed) before any
// re-claim does not leak an entry forever. STALE drops expired-backoff entries;
// MAX is a hard ceiling that drops the oldest entries first.
function evictStaleClaimRetryState(claimRetryState: Map<string, ClaimRetryEntry>): void {
  if (claimRetryState.size === 0) {
    return;
  }
  const now = Date.now();
  for (const [hid, state] of claimRetryState) {
    if (now - state.resumeAtMs > STALE_CLAIM_RETRY_MS) {
      claimRetryState.delete(hid);
    }
  }
  while (claimRetryState.size > MAX_CLAIM_RETRY_STATE) {
    const oldestKey = claimRetryState.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    claimRetryState.delete(oldestKey);
  }
}

function evictStalePendingCancelState(pendingCancels: Map<string, PendingCancelEntry>): void {
  if (pendingCancels.size === 0) {
    return;
  }
  const now = Date.now();
  for (const [key, state] of pendingCancels) {
    if (now - state.tsMs > STALE_PENDING_CANCEL_MS) {
      pendingCancels.delete(key);
    }
  }
}

function deleteOldestPendingCancel(
  byHandoff: Map<string, PendingCancelEntry>,
  byConv: Map<string, PendingCancelEntry>,
): void {
  const handoffEntry = byHandoff.entries().next().value;
  const convEntry = byConv.entries().next().value;
  if (handoffEntry === undefined && convEntry === undefined) {
    return;
  }
  if (convEntry === undefined) {
    if (handoffEntry !== undefined) {
      byHandoff.delete(handoffEntry[0]);
    }
    return;
  }
  if (handoffEntry !== undefined && handoffEntry[1].tsMs <= convEntry[1].tsMs) {
    byHandoff.delete(handoffEntry[0]);
    return;
  }
  byConv.delete(convEntry[0]);
}

function evictPendingCancelState(
  byHandoff: Map<string, PendingCancelEntry>,
  byConv: Map<string, PendingCancelEntry>,
): void {
  evictStalePendingCancelState(byHandoff);
  evictStalePendingCancelState(byConv);
  while (byHandoff.size + byConv.size > MAX_PENDING_CANCEL_STATE) {
    deleteOldestPendingCancel(byHandoff, byConv);
  }
}

function recordPendingCancel(pendingCancels: Map<string, PendingCancelEntry>, key: string): void {
  if (pendingCancels.has(key)) {
    pendingCancels.delete(key);
  }
  pendingCancels.set(key, { tsMs: Date.now() });
}

function emitClaimRetryEvent(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  err: unknown,
): void {
  deps.onDispatchEvent?.({
    kind: "claim_retry",
    handoff_id: handoff.handoff_id,
    conversation_id: handoff.conversation_id,
    project_id: handoff.project_id ?? undefined,
    agent: handoff.to_agent,
    worker_id: deps.workerId,
    error_summary: err instanceof Error ? err.message : String(err),
  });
}

interface ClaimOutcome {
  ok: true;
  priorAttemptDead?: boolean;
  seatReadPolicy?: "deny_sensitive";
  attempt?: number;
}

// The claim response contract only knows 'deny_sensitive'. A present but
// unrecognized value means the daemon's fence cannot be verified; the caller
// fails the dispatch closed instead of running un-fenced.
function unrecognizedReadPolicy(claimed: { seat_read_policy?: "deny_sensitive" }): string | null {
  const policy: unknown = claimed.seat_read_policy;
  if (policy === undefined || policy === "deny_sensitive") return null;
  if (typeof policy === "string") return policy;
  return "non-string value";
}

async function failClaimClosedOnUnknownReadPolicy(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  policy: string,
): Promise<void> {
  const reason = `unrecognized seat_read_policy in claim response: ${policy}`;
  deps.log.warn({ handoff_id: handoff.handoff_id, seat_read_policy: policy }, reason);
  try {
    await deps.markFailed(handoff.handoff_id, reason);
  } catch (err: unknown) {
    deps.log.debug(
      { handoff_id: handoff.handoff_id, err: String(err) },
      "markFailed after unrecognized seat_read_policy also failed; marking retryable",
    );
    deps.onClaimRetryable?.(handoff.handoff_id);
  }
}

function claimOutcomeOf(claimed: Awaited<ReturnType<WorkerDispatcherDeps["claim"]>>): ClaimOutcome {
  const attempt = claimed.dispatch_attempt;
  return {
    ok: true,
    ...(typeof claimed.prior_attempt_dead === "boolean"
      ? { priorAttemptDead: claimed.prior_attempt_dead }
      : {}),
    ...(claimed.seat_read_policy === "deny_sensitive"
      ? { seatReadPolicy: claimed.seat_read_policy }
      : {}),
    ...(attempt !== undefined && Number.isSafeInteger(attempt) && attempt > 0 ? { attempt } : {}),
  };
}

async function attemptClaim(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  claimRetryState: Map<string, ClaimRetryEntry>,
): Promise<ClaimOutcome | { ok: false }> {
  try {
    const claimed = await deps.claim(handoff.handoff_id);
    claimRetryState.delete(handoff.handoff_id);
    const unrecognized = unrecognizedReadPolicy(claimed);
    if (unrecognized !== null) {
      await failClaimClosedOnUnknownReadPolicy(deps, handoff, unrecognized);
      return { ok: false };
    }
    return claimOutcomeOf(claimed);
  } catch (err: unknown) {
    const status = err instanceof PenumbraHttpError ? err.status : null;
    const isTerminal = status !== null && isTerminalHttpStatus(status);
    if (isTerminal) {
      deps.log.debug(
        { handoff_id: handoff.handoff_id, status, err: String(err) },
        "claim failed; terminal",
      );
      // 409 = lost the claim race (CAS conflict / spread cap): the row lives
      // on and can be requeued or re-offered on the bus later; drop dedup state
      // so that re-emit is not suppressed. Other terminal statuses (404 row
      // gone, 4xx caller error) stay dropped.
      if (status === 409) deps.onClaimRetryable?.(handoff.handoff_id);
      return { ok: false };
    }
    scheduleClaimRetry(deps, handoff, claimRetryState, err, status);
    return { ok: false };
  }
}

function scheduleClaimRetry(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  claimRetryState: Map<string, ClaimRetryEntry>,
  err: unknown,
  status: number | null,
): void {
  const now = Date.now();
  const previous = claimRetryState.get(handoff.handoff_id);
  if (previous && now < previous.resumeAtMs) {
    deps.log.debug(
      {
        handoff_id: handoff.handoff_id,
        status,
        err: String(err),
        retry_after_ms: previous.resumeAtMs - now,
      },
      "claim failed; retryable but backoff active",
    );
    // The host may have cleared dedup state for this handoff_id (SSE reconnect,
    // daemon restart, in-memory eviction) since the prior retry was scheduled.
    // Re-arm so the row remains eligible for re-discovery past resumeAtMs even
    // though the log/dispatch_event side effects are rate-limited here.
    deps.onClaimRetryable?.(handoff.handoff_id);
    return;
  }
  const attempts = (previous?.attempts ?? 0) + 1;
  const resumeAtMs = now + claimRetryDelayMs(attempts);
  claimRetryState.set(handoff.handoff_id, { attempts, resumeAtMs });
  deps.log.warn(
    { handoff_id: handoff.handoff_id, status, err: String(err) },
    "claim failed; retryable, will be re-tried on next event",
  );
  emitClaimRetryEvent(deps, handoff, err);
  deps.onClaimRetryable?.(handoff.handoff_id);
}

function buildDispatchStartEvent(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
): DispatchEventInput {
  return {
    handoff_id: handoff.handoff_id,
    worker_id: deps.workerId,
    source: "worker",
    kind: "dispatch.start",
    ts: new Date().toISOString(),
    meta: {
      agent: handoff.to_agent,
      adapter: handoff.adapter ?? "unknown",
      prompt_bytes: Buffer.byteLength(handoff.message ?? ""),
    },
  };
}

async function runDispatchStartBarrier(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  event: DispatchEventInput,
  dispatchStart: number,
): Promise<{ ok: true } | { ok: false }> {
  if (!deps.dispatchStartBarrier) {
    deps.onEvent?.(event);
    return { ok: true };
  }
  try {
    await deps.dispatchStartBarrier(event);
    return { ok: true };
  } catch (err: unknown) {
    const errText = err instanceof Error ? err.message : String(err);
    deps.log.warn(
      { handoff_id: handoff.handoff_id, err: errText },
      "dispatch.start barrier failed; not spawning dispatch",
    );
    await finalizeBarrierFailure(deps, handoff, dispatchStart, errText);
    return { ok: false };
  }
}

// #297: run the optional pre-dispatch.end hook; a throw must never stop dispatch.end.
function runBeforeDispatchEnd(deps: WorkerDispatcherDeps, handoffId: string): void {
  if (!deps.beforeDispatchEnd) return;
  try {
    deps.beforeDispatchEnd(handoffId);
  } catch (err: unknown) {
    deps.log.warn(
      { handoff_id: handoffId, err: String(err) },
      "beforeDispatchEnd hook threw; emitting dispatch.end anyway",
    );
  }
}

async function finalizeBarrierFailure(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  dispatchStart: number,
  errText: string,
): Promise<void> {
  // Don't return silently — that strands the row until the orphan sweeper picks
  // it up. Mirror the regular dispatch-error finally: emit a dispatch.end with
  // status=error so the lifecycle is observable, then durably fail the row via
  // markFailed() (not complete() — that would mask the failure as a success).
  // If markFailed() also fails (the daemon is likely the reason the barrier
  // failed), fall back to onClaimRetryable so the worker forgets dedup state
  // and re-picks the row on the next SSE/poll event.
  const reason = `dispatch_start_barrier_failed: ${errText}`;
  runBeforeDispatchEnd(deps, handoff.handoff_id);
  deps.onEvent?.({
    handoff_id: handoff.handoff_id,
    worker_id: deps.workerId,
    source: "worker",
    kind: "dispatch.end",
    ts: new Date().toISOString(),
    meta: {
      status: "error",
      wall_ms: Date.now() - dispatchStart,
      error_summary: reason,
    },
  });
  try {
    await deps.markFailed(handoff.handoff_id, reason);
  } catch (markFailedErr: unknown) {
    deps.log.debug(
      { handoff_id: handoff.handoff_id, err: String(markFailedErr) },
      "markFailed after dispatch.start barrier failure also failed; marking retryable",
    );
    deps.onClaimRetryable?.(handoff.handoff_id);
  }
}

function emitDispatchStartDiscord(deps: WorkerDispatcherDeps, handoff: DispatcherHandoff): void {
  deps.onDispatchEvent?.({
    kind: "dispatch_start",
    handoff_id: handoff.handoff_id,
    conversation_id: handoff.conversation_id,
    project_id: handoff.project_id ?? undefined,
    agent: handoff.to_agent,
    worker_id: deps.workerId,
  });
}

function makeProgressFlusher(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  progress: ProgressState,
  abort: AbortController,
): () => void {
  const flush = (): void => {
    if (abort.signal.aborted) {
      return;
    }
    if (progress.inflightProgress !== null || progress.bufferParts.length === 0) {
      return;
    }
    const delta = progressBufferDrain(progress);
    progress.seq += 1;
    const currentSeq = progress.seq;
    progress.inflightProgress = runProgressFlight(
      deps,
      handoff,
      progress,
      abort,
      flush,
      delta,
      currentSeq,
    );
  };
  return flush;
}

async function runProgressFlight(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  progress: ProgressState,
  abort: AbortController,
  flush: () => void,
  delta: string,
  currentSeq: number,
): Promise<void> {
  const { signal, cleanup } = createProgressTimeoutSignal(
    deps.progressPostTimeoutMs ?? PROGRESS_POST_TIMEOUT_MS,
  );
  try {
    await deps.postProgress(
      handoff.handoff_id,
      {
        type: "token",
        handoff_id: handoff.handoff_id,
        seq: currentSeq,
        delta,
      },
      signal,
    );
  } catch (err: unknown) {
    const status = err instanceof PenumbraHttpError ? err.status : null;
    if (status === 410) {
      deps.log.warn(
        { handoff_id: handoff.handoff_id },
        "progress rejected (410 Gone); aborting hop",
      );
      abort.abort();
    } else {
      // A slow or failed token post drops its delta — it must never abort an
      // in-flight model turn (the 2026-10-06 incident: event-loop lag made
      // token posts exceed the timeout mid-dispatch).
      deps.log.debug(
        { handoff_id: handoff.handoff_id, seq: currentSeq, err: String(err) },
        signal.aborted ? "postProgress timed out; dropping delta" : "postProgress failed",
      );
    }
  } finally {
    cleanup();
    // Min interval between flights to avoid overwhelming the daemon.
    await defaultDelay(PROGRESS_COOLDOWN_MS);
    progress.inflightProgress = null;
    if (progress.bufferParts.length > 0) {
      flush();
    }
  }
}

async function captureSnapshotOnce(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  snapshot: DispatchSnapshotState,
): Promise<void> {
  if (snapshot.captured !== null || !deps.getWorktreeSnapshot) {
    return;
  }
  try {
    snapshot.captured = await deps.getWorktreeSnapshot(handoff.handoff_id);
  } catch (err: unknown) {
    deps.log.debug(
      { handoff_id: handoff.handoff_id, err: String(err) },
      "getWorktreeSnapshot failed; recording null",
    );
    snapshot.captured = { worktreeChanged: null, dirty: null, committed: null };
  }
}

async function reprobeSnapshot(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  snapshot: DispatchSnapshotState,
): Promise<void> {
  if (!deps.getWorktreeSnapshot) {
    return;
  }
  try {
    snapshot.captured = await deps.getWorktreeSnapshot(handoff.handoff_id);
  } catch (err: unknown) {
    deps.log.debug(
      { handoff_id: handoff.handoff_id, err: String(err) },
      "getWorktreeSnapshot failed after autocommit; keeping prior snapshot",
    );
  }
}

function snapshotOrNull(snapshot: DispatchSnapshotState): SnapshotResult {
  return snapshot.captured ?? { worktreeChanged: null, dirty: null, committed: null };
}

async function maybeAutocommit(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
  reason: string,
): Promise<void> {
  const current = snapshotOrNull(ctx.snapshot);
  if (
    reason !== "completed" ||
    current.dirty !== true ||
    current.committed !== false ||
    !deps.autocommitOnChainEnd
  ) {
    return;
  }
  try {
    const outcome = await deps.autocommitOnChainEnd(handoff);
    await reprobeSnapshot(deps, handoff, ctx.snapshot);
    if (outcome?.committed === true) {
      ctx.autocommit.committed = true;
      ctx.autocommit.sha = outcome.sha ?? null;
    }
    deps.onDispatchEvent?.({
      kind: "autocommit_on_chain_end",
      handoff_id: handoff.handoff_id,
      conversation_id: handoff.conversation_id,
      project_id: handoff.project_id ?? undefined,
      agent: handoff.to_agent,
      worker_id: deps.workerId,
    });
  } catch (err: unknown) {
    deps.log.warn(
      {
        component: "autocommit-on-chain-end",
        handoff_id: handoff.handoff_id,
        err: String(err),
      },
      "autocommit on chain end failed",
    );
  }
}

function reasonForTerminated(terminatedReason: string | undefined): string {
  const reasonMap: Record<string, string> = {
    no_mention: "completed",
    max_hops: "max_hops",
    untrusted: "cancelled",
    cancelled: "cancelled",
    error: "error",
    handoff_creation_failed: "handoff_creation_failed",
  };
  if (terminatedReason === undefined) {
    return "completed";
  }
  return reasonMap[terminatedReason] ?? "completed";
}

function terminalErrorOf(result: DispatchHandoffResult | null): unknown {
  return result?.terminalError ?? null;
}

function terminalErrorMessageOf(result: DispatchHandoffResult): string {
  const err = result.terminalError;
  if (!err) return "dispatch error";
  return err.message;
}

function frameworkOverheadMsOf(result: DispatchHandoffResult | null): number | null {
  const value = result?.meta?.framework_overhead_ms;
  return typeof value === "number" ? value : null;
}

function finalTextOf(result: DispatchHandoffResult | null): string | null {
  return typeof result?.text === "string" ? result.text : null;
}

// #261: fail root worktree turns that end with no tool calls and no worktree change.
// Scope: root hop (hop_idx === 0), worktree dispatch (use_worktree === true),
// an adapter that reports tool_calls in meta. Text-only exemptions:
// smoke_test, health_check, plan_refine. Note: review_adversarial and
// debug_diagnose are NOT exempt — #261 was a review that ran no commands.
// Known limitation: an untyped text-only worktree answer with zero tools on
// opencode-acp is failed; later hops are never relabelled.
function isNoProgressTurn(handoff: DispatcherHandoff, ctx: DispatchLifecycleContext): boolean {
  const snap = snapshotOrNull(ctx.snapshot);
  // Exempt task types skip the no-progress check entirely.
  if (TEXT_ONLY_TASK_TYPES.has(handoff.chain_task_type ?? "")) {
    return false;
  }
  if (
    ctx.outcome.status !== "ok" ||
    handoff.use_worktree !== true ||
    (handoff.hop_idx ?? 0) !== 0 ||
    ctx.outcome.result?.meta?.tool_calls !== 0
  ) {
    return false;
  }
  return snap.worktreeChanged === false && snap.dirty !== true && snap.committed !== true;
}

async function handleHopCompletion(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
  result: DispatchHandoffResult,
): Promise<void> {
  if (!result.terminatedReason) {
    return;
  }
  // Capture the worktree snapshot here so it's available to onChainEnd hooks.
  // Memoised — the finally block reuses the same value when emitting
  // dispatch.end so the probe runs at most once per dispatch.
  await captureSnapshotOnce(deps, handoff, ctx.snapshot);
  let reason = reasonForTerminated(result.terminatedReason);
  if (reason === "completed" && isNoProgressTurn(handoff, ctx)) {
    ctx.outcome.status = "error";
    ctx.outcome.errorText = NO_PROGRESS_ERROR;
    reason = "error";
  }
  await postTurnProgress(deps, handoff.handoff_id, {
    type: "chain-end",
    chain_id: handoff.conversation_id,
    reason,
    ...(reason === "error" && ctx.outcome.errorText
      ? { error: ctx.outcome.errorText }
      : result.terminalError
        ? { error: result.terminalError }
        : {}),
  });
  // onChainEnd sees the pre-autocommit state (the trigger that caused the
  // recovery). dispatch.end meta later reflects the post-autocommit state
  // because the finally block re-reads ctx.snapshot, which maybeAutocommit
  // mutates in place.
  const preAutocommit = snapshotOrNull(ctx.snapshot);
  await maybeAutocommit(deps, handoff, ctx, reason);
  deps.onChainEnd?.(
    handoff,
    reason,
    preAutocommit.worktreeChanged,
    preAutocommit.dirty,
    preAutocommit.committed,
    Date.now() - ctx.dispatchStart,
    frameworkOverheadMsOf(ctx.outcome.result),
    finalTextOf(ctx.outcome.result),
  );
}

async function flushTailProgress(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  progress: ProgressState,
  abort?: AbortController,
): Promise<void> {
  if (progress.batchTimer !== null) {
    clearTimeout(progress.batchTimer);
    progress.batchTimer = null;
  }
  if (abort?.signal.aborted) {
    return;
  }
  // Ensure last delta is flushed before hop-end.
  if (progress.inflightProgress !== null) {
    await progress.inflightProgress;
  }
  if (progress.bufferParts.length > 0) {
    const delta = progressBufferDrain(progress);
    progress.seq += 1;
    await postTurnProgress(deps, handoff.handoff_id, {
      type: "token",
      handoff_id: handoff.handoff_id,
      seq: progress.seq,
      delta,
    });
  }
}

// Post-turn progress posts are best-effort with a bounded timeout: once the
// dispatch result is known, a slow or failed daemon post must not flip the
// outcome to 'error' or block finalization past the shutdown cap.
async function postTurnProgress(
  deps: WorkerDispatcherDeps,
  handoffId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const { signal, cleanup } = createProgressTimeoutSignal(
    deps.postTurnProgressTimeoutMs ?? POST_TURN_PROGRESS_TIMEOUT_MS,
  );
  try {
    await deps.postProgress(handoffId, payload, signal);
  } catch (err: unknown) {
    deps.log.debug(
      { handoff_id: handoffId, type: payload.type, err: String(err) },
      "post-turn progress post failed",
    );
  } finally {
    cleanup();
  }
}

function emitAdapterRetryExhausted(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  errorSummary?: string,
): void {
  deps.onDispatchEvent?.({
    kind: "adapter_retry_exhausted",
    handoff_id: handoff.handoff_id,
    conversation_id: handoff.conversation_id,
    project_id: handoff.project_id ?? undefined,
    agent: handoff.to_agent,
    worker_id: deps.workerId,
    ...(errorSummary !== undefined ? { error_summary: errorSummary } : {}),
  });
}

async function runDispatchBody(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
): Promise<void> {
  const flush = makeProgressFlusher(deps, handoff, ctx.progress, ctx.abort);
  await deps.postProgress(handoff.handoff_id, {
    type: "hop-start",
    handoff_id: handoff.handoff_id,
    // Fallback to conversation_id if no explicit chain_id.
    chain_id: handoff.conversation_id,
    idx: handoff.hop_idx ?? 0,
    agent_name: handoff.to_agent,
    status: "in_progress",
  });
  const onChunk = (delta: string): void => {
    progressBufferAppend(ctx.progress, delta);
    if (ctx.progress.inflightProgress === null && ctx.progress.batchTimer === null) {
      ctx.progress.batchTimer = setTimeout(() => {
        ctx.progress.batchTimer = null;
        if (ctx.abort.signal.aborted) {
          return;
        }
        flush();
      }, PROGRESS_BATCH_MS);
    }
  };
  const result = await deps.dispatch(handoff, onChunk, ctx.abort.signal);
  ctx.outcome.result = result;
  classifyResult(deps, handoff, ctx, result);
  await flushTailProgress(deps, handoff, ctx.progress, ctx.abort);
  await postTurnProgress(deps, handoff.handoff_id, {
    type: "hop-end",
    handoff_id: handoff.handoff_id,
    chain_id: handoff.conversation_id,
    text: result.text,
    next_handoff_id: result.next?.handoff_id ?? result.cappedHandoffId ?? null,
    error:
      result.terminatedReason === "error"
        ? (result.adapterError?.message ?? "dispatch error")
        : result.terminatedReason === "handoff_creation_failed"
          ? (result.terminalError ?? "handoff creation failed")
          : null,
  });
  await handleHopCompletion(deps, handoff, ctx, result);
}

function classifyResult(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
  result: DispatchHandoffResult,
): void {
  if (ctx.abort.signal.aborted) {
    ctx.outcome.status = "aborted";
    return;
  }
  if (result.terminatedReason === "cancelled") {
    ctx.outcome.status = "aborted";
    return;
  }
  if (
    result.terminatedReason === "error" ||
    result.terminatedReason === "handoff_creation_failed"
  ) {
    ctx.outcome.status = "error";
    ctx.outcome.errorText =
      result.terminatedReason === "handoff_creation_failed"
        ? terminalErrorMessageOf(result)
        : (result.adapterError?.message ?? "dispatch error");
    if (result.terminatedReason === "error") {
      emitAdapterRetryExhausted(deps, handoff, result.adapterError?.message);
    }
  }
}

function handleDispatchException(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
  err: unknown,
): void {
  ctx.outcome.status = ctx.abort.signal.aborted ? "aborted" : "error";
  ctx.outcome.errorText = err instanceof Error ? err.message : String(err);
  // A throw after the turn finished can still carry its undelivered observe
  // envelopes (e.g. createHandoff hit a dead daemon) — salvage them for the
  // terminal report.
  ctx.pendingObservations.push(...pendingObservationsOf(err));
  const status = err instanceof PenumbraHttpError ? err.status : null;
  if (status === 410) {
    deps.log.debug(
      { handoff_id: handoff.handoff_id },
      "progress rejected (handoff already terminal)",
    );
    return;
  }
  deps.log.warn({ handoff_id: handoff.handoff_id, err: String(err) }, "dispatch threw");
  emitAdapterRetryExhausted(deps, handoff, ctx.outcome.errorText);
}

interface ClassifierDecline {
  classifier_declined: true;
  decline_reason: "provider_safety_refusal";
}

function getMetaClassifierDecline(result: DispatchHandoffResult | null): ClassifierDecline | null {
  if (result?.meta?.classifier_declined !== true) {
    return null;
  }
  return {
    classifier_declined: true,
    decline_reason: "provider_safety_refusal",
  };
}

function resolveClassifierDecline(ctx: DispatchLifecycleContext): ClassifierDecline | null {
  const fromMeta = getMetaClassifierDecline(ctx.outcome.result);
  if (fromMeta) {
    return fromMeta;
  }
  const fromHeuristic = detectClassifierDecline({
    finalText: ctx.outcome.result?.text ?? null,
    errorText: ctx.outcome.errorText,
  });
  return fromHeuristic ?? null;
}

function buildDispatchEndMeta(ctx: DispatchLifecycleContext): Record<string, unknown> {
  const snap = snapshotOrNull(ctx.snapshot);
  const overhead = frameworkOverheadMsOf(ctx.outcome.result);
  const decline = resolveClassifierDecline(ctx);
  const terminalError = terminalErrorOf(ctx.outcome.result);
  return {
    status: ctx.outcome.status,
    wall_ms: Date.now() - ctx.dispatchStart,
    ...(overhead !== null ? { framework_overhead_ms: overhead } : {}),
    ...(snap.worktreeChanged !== null ? { worktree_changed: snap.worktreeChanged } : {}),
    ...(snap.dirty !== null ? { dirty: snap.dirty } : {}),
    ...(snap.committed !== null ? { committed: snap.committed } : {}),
    ...(snap.commitIntegrity ? { commit_integrity: snap.commitIntegrity } : {}),
    ...(ctx.autocommit.committed ? { autocommitted: true } : {}),
    ...(ctx.autocommit.sha !== null ? { autocommit_sha: ctx.autocommit.sha } : {}),
    ...(decline ?? {}),
    ...(terminalError !== null ? { terminal_error: terminalError } : {}),
  };
}

async function finalizeDispatch(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
): Promise<void> {
  // Reuse the snapshot captured before onChainEnd if it ran; otherwise probe
  // now (e.g. paths where the try block threw before reaching the chain-end
  // hook).
  await captureSnapshotOnce(deps, handoff, ctx.snapshot);
  runBeforeDispatchEnd(deps, handoff.handoff_id);
  const dispatchEnd: DispatchEventInput = {
    handoff_id: handoff.handoff_id,
    worker_id: deps.workerId,
    source: "worker",
    kind: "dispatch.end",
    ts: new Date().toISOString(),
    meta: buildDispatchEndMeta(ctx),
  };
  if (deps.reportTerminal) {
    await reportTerminal(deps, handoff, ctx, dispatchEnd);
    return;
  }
  deps.onEvent?.(dispatchEnd);
  // Fail closed: anything that is not a clean success routes through
  // markFailed. "aborted" used to fall through to complete(), which durably
  // masked an in-flight hop whose daemon row was still `dispatched` — a
  // shutdown abort stamps no cancel_requested_at, so markCompleted wins.
  if (ctx.outcome.status !== "ok") {
    await failDispatch(deps, handoff, ctx);
    return;
  }
  try {
    await deps.complete(handoff.handoff_id);
  } catch (err: unknown) {
    if (err instanceof PenumbraHttpError && err.status === 409) {
      deps.log.debug(
        { handoff_id: handoff.handoff_id, err: String(err) },
        "completeHandoff conflict (likely already terminal)",
      );
      return;
    }
    deps.log.warn({ handoff_id: handoff.handoff_id, err: String(err) }, "completeHandoff failed");
  }
}

// A reviewer's final reply is its verdict when it is a bare JSON object or
// exactly one fenced code block (untagged or tagged json) holding one. Any
// surrounding prose leaves the review inconclusive.
function unfencedReply(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```") || !trimmed.endsWith("```")) return trimmed;
  const infoEnd = trimmed.indexOf("\n");
  if (infoEnd === -1) return trimmed;
  const info = trimmed.slice(3, infoEnd).trim();
  const body = trimmed.slice(infoEnd + 1, -3);
  if ((info !== "" && info !== "json") || body.includes("```")) return trimmed;
  return body;
}

function parseReviewVerdict(text: string | undefined): unknown {
  if (!text || text.length > 4096) return null;
  try {
    return JSON.parse(unfencedReply(text)) as unknown;
  } catch {
    return null;
  }
}

function completionResult(handoff: DispatcherHandoff, ctx: DispatchLifecycleContext): unknown {
  if (handoff.resolved_by === POST_IMPLEMENTATION_REVIEW_RESOLVER) {
    return { kind: "review", review: parseReviewVerdict(ctx.outcome.result?.text) };
  }
  const snapshot = snapshotOrNull(ctx.snapshot);
  const integrity = snapshot.commitIntegrity;
  if (
    handoff.chain_task_type !== "implement_small" ||
    !snapshot.committed ||
    snapshot.dirty !== false ||
    !integrity?.base_is_ancestor ||
    integrity.mismatched_total !== 0 ||
    integrity.mismatched_commits.length !== 0
  )
    return null;
  return { kind: "implementation", target: { base: integrity.base_sha, head: integrity.head_sha } };
}

function completionEvidenceFields(
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
): Pick<TerminalReport, "evidence"> {
  if (ctx.outcome.status !== "ok" || ctx.dispatchAttempt === undefined) return {};
  const attempt = ctx.dispatchAttempt;
  const parsed = HandoffCompletionEvidenceSchema.safeParse({
    attempt,
    result: completionResult(handoff, ctx),
  });
  const evidence: HandoffCompletionEvidence = parsed.success
    ? parsed.data
    : { attempt, result: null };
  return { evidence };
}

// The durable reporter owns the terminal outcome: pending observations,
// dispatch.end, and the complete/fail call travel as one persisted report so
// a transient daemon outage cannot lose them. dispatch.end goes in the
// report only, not the lossy in-memory queue.
async function reportTerminal(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
  dispatchEnd: DispatchEventInput,
): Promise<void> {
  const report: TerminalReport = {
    handoff_id: handoff.handoff_id,
    ...(deps.workerId ? { worker_id: deps.workerId } : {}),
    // Fail closed: anything that is not a clean success reports 'fail' —
    // a cancel must never be upgraded to a completion by the outbox.
    outcome: ctx.outcome.status === "ok" ? "complete" : "fail",
    ...(ctx.outcome.status !== "ok" ? { reason: failureReasonOf(ctx) } : {}),
    ...completionEvidenceFields(handoff, ctx),
    observations: [...ctx.pendingObservations, ...(ctx.outcome.result?.pendingObservations ?? [])],
    dispatch_end: dispatchEnd,
  };
  try {
    await deps.reportTerminal?.(report);
  } catch (err: unknown) {
    deps.log.warn(
      { handoff_id: handoff.handoff_id, err: String(err) },
      "reportTerminal threw; terminal report may need sweeper recovery",
    );
  }
}

// An errored OR aborted dispatch must NOT be marked completed: that durably
// masks the failure and suppresses retry/recovery (sweepers, re-dispatch).
// Route it through markFailed with the error summary instead. Idempotent
// against an already-terminal row (e.g. dispatchHandoff already failed it)
// via 409.
function failureReasonOf(ctx: DispatchLifecycleContext): string {
  // An aborted dispatch is reported as "cancelled", never as the adapter's
  // abort text ("claude: aborted"), which reads as a seat fault downstream.
  if (ctx.outcome.status === "aborted") return "cancelled";
  return ctx.outcome.errorText ?? "dispatch error";
}

async function failDispatch(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
): Promise<void> {
  const reason = failureReasonOf(ctx);
  try {
    await deps.markFailed(handoff.handoff_id, reason);
  } catch (err: unknown) {
    if (err instanceof PenumbraHttpError && err.status === 409) {
      deps.log.debug(
        { handoff_id: handoff.handoff_id, err: String(err) },
        "markFailed conflict (likely already terminal)",
      );
      return;
    }
    deps.log.warn({ handoff_id: handoff.handoff_id, err: String(err) }, "markFailed failed");
  }
}

async function runDispatchLifecycle(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  ctx: DispatchLifecycleContext,
): Promise<void> {
  const startEvent = buildDispatchStartEvent(deps, handoff);
  const barrier = await runDispatchStartBarrier(deps, handoff, startEvent, ctx.dispatchStart);
  if (!barrier.ok) {
    return;
  }
  emitDispatchStartDiscord(deps, handoff);
  try {
    await runDispatchBody(deps, handoff, ctx);
  } catch (err: unknown) {
    handleDispatchException(deps, handoff, ctx, err);
  } finally {
    if (ctx.progress.batchTimer !== null) {
      clearTimeout(ctx.progress.batchTimer);
      ctx.progress.batchTimer = null;
    }
    await finalizeDispatch(deps, handoff, ctx);
  }
}

function consumePendingCancel(
  pending: { byHandoff: Map<string, PendingCancelEntry>; byConv: Map<string, PendingCancelEntry> },
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  abort: AbortController,
): void {
  evictPendingCancelState(pending.byHandoff, pending.byConv);
  if (!pending.byHandoff.has(handoff.handoff_id) && !pending.byConv.has(handoff.conversation_id)) {
    return;
  }
  deps.log.info(
    { conversation_id: handoff.conversation_id, handoff_id: handoff.handoff_id },
    "applying pre-dispatch cancellation",
  );
  pending.byHandoff.delete(handoff.handoff_id);
  pending.byConv.delete(handoff.conversation_id);
  abort.abort();
}

interface DispatcherState {
  deps: WorkerDispatcherDeps;
  convLocks: ConvLocks;
  semaphore: Semaphore;
  activeAborts: Map<string, { handoff_id: string; abort: AbortController }>;
  claimRetryState: Map<string, ClaimRetryEntry>;
  pendingCancelsByHandoff: Map<string, PendingCancelEntry>;
  pendingCancelsByConv: Map<string, PendingCancelEntry>;
  inflight: Set<Promise<void>>;
  currentProgress: ProgressState | null;
  delay: (ms: number) => Promise<void>;
}

// A cancel that lands before or during the wait falls through to the claim so
// the lifecycle resolves it exactly like any other pre-dispatch cancel.
async function deferredByAdmission(
  deps: WorkerDispatcherDeps,
  handoff: DispatcherHandoff,
  signal: AbortSignal,
): Promise<boolean> {
  if (!deps.admitClaim) return false;
  const admitted = await deps.admitClaim(handoff, signal);
  if (admitted || signal.aborted) return false;
  deps.log.warn(
    { handoff_id: handoff.handoff_id },
    "claim deferred: host memory admission not reached; leaving handoff unclaimed",
  );
  deps.onClaimRetryable?.(handoff.handoff_id);
  return true;
}

async function handleOne(state: DispatcherState, handoff: DispatcherHandoff): Promise<void> {
  evictStaleClaimRetryState(state.claimRetryState);
  // Cross-project claim affinity. Hold back before claiming so a home-repoRoot
  // worker wins the first-poll race and reuses its warm connection. Awaited
  // BEFORE the conv-lock + semaphore so the grace never pins a slot; if no
  // home worker claims within it, this worker proceeds and claims (overflow
  // capacity preserved).
  const graceMs = state.deps.claimGraceMs?.(handoff) ?? 0;
  if (graceMs > 0) {
    await state.delay(graceMs);
  }
  const releaseLock = await state.convLocks.acquire(handoff.conversation_id);
  await state.semaphore.acquire();
  const abort = new AbortController();
  consumePendingCancel(
    { byHandoff: state.pendingCancelsByHandoff, byConv: state.pendingCancelsByConv },
    state.deps,
    handoff,
    abort,
  );
  state.activeAborts.set(handoff.conversation_id, { handoff_id: handoff.handoff_id, abort });
  try {
    if (await deferredByAdmission(state.deps, handoff, abort.signal)) return;
    const claim = await attemptClaim(state.deps, handoff, state.claimRetryState);
    if (!claim.ok) {
      return;
    }
    const ctx: DispatchLifecycleContext = {
      abort,
      dispatchStart: Date.now(),
      dispatchAttempt: claim.attempt,
      snapshot: { captured: null },
      outcome: { status: "ok", result: null, errorText: null },
      autocommit: { committed: false, sha: null },
      pendingObservations: [],
      progress: {
        bufferParts: [],
        bufferBytes: 0,
        bufferedChunks: 0,
        truncated: false,
        seq: 0,
        inflightProgress: null,
        batchTimer: null,
      },
    };
    state.currentProgress = ctx.progress;
    await runDispatchLifecycle(
      state.deps,
      {
        ...handoff,
        ...(claim.priorAttemptDead === undefined
          ? {}
          : { prior_attempt_dead: claim.priorAttemptDead }),
        ...(claim.seatReadPolicy === undefined ? {} : { seat_read_policy: claim.seatReadPolicy }),
      },
      ctx,
    );
  } finally {
    state.currentProgress = null;
    state.activeAborts.delete(handoff.conversation_id);
    state.semaphore.release();
    releaseLock();
  }
}

function emitCancelEvent(
  deps: WorkerDispatcherDeps,
  conversation_id: string,
  handoff_id: string | undefined,
  entry: { handoff_id: string; abort: AbortController } | undefined,
  matched: boolean,
): void {
  deps.onEvent?.({
    handoff_id: handoff_id ?? entry?.handoff_id ?? "",
    worker_id: deps.workerId,
    source: "worker",
    kind: "cancel.dispatched",
    ts: new Date().toISOString(),
    meta: { matched },
  });
}

function handleCancel(state: DispatcherState, conversation_id: string, handoff_id?: string): void {
  const entry = state.activeAborts.get(conversation_id);
  // Match the active dispatch by handoff_id when the caller provided one
  // (daemon control events always do). If hid is omitted (legacy in-process
  // callers), fall back to conv-scoped match. This guards against stale
  // cancel events — replayed by the daemon's durable-flush on every SSE
  // reconnect — killing a fresh dispatch that happens to share conv_id.
  const matched =
    entry !== undefined && (handoff_id === undefined || entry.handoff_id === handoff_id);
  emitCancelEvent(state.deps, conversation_id, handoff_id, entry, matched);
  if (matched) {
    state.deps.log.info(
      { conversation_id, handoff_id },
      "aborting active dispatch via control event",
    );
    entry.abort.abort();
    return;
  }
  if (handoff_id !== undefined) {
    recordPendingCancel(state.pendingCancelsByHandoff, handoff_id);
  } else {
    recordPendingCancel(state.pendingCancelsByConv, conversation_id);
  }
  evictPendingCancelState(state.pendingCancelsByHandoff, state.pendingCancelsByConv);
}

function dispatchToInflight(state: DispatcherState, handoff: DispatcherHandoff): void {
  // handleOne has its own try/finally and cannot reject in practice today, but
  // a defensive .catch keeps the floating Promise from ever surfacing as an
  // unhandledRejection if a future refactor changes that.
  const p = handleOne(state, handoff).catch((err: unknown) => {
    state.deps.log.warn(
      { handoff_id: handoff.handoff_id, err: String(err) },
      "handleOne unexpectedly rejected",
    );
  });
  state.inflight.add(p);
  void p.finally(() => state.inflight.delete(p));
}

export function createWorkerDispatcher<H extends DispatcherHandoff = DispatcherHandoff>(
  deps: WorkerDispatcherDeps<H>,
): WorkerDispatcher<H> {
  // Public API is generic over H so callers can type their dispatch/onChainEnd
  // hooks against their own row shape (HandoffRow + extensions). Internally
  // the dispatcher only reads DispatcherHandoff fields, so we launder once at
  // the boundary instead of threading H through every helper.
  const internalDeps = deps as unknown as WorkerDispatcherDeps;
  const state: DispatcherState = {
    deps: internalDeps,
    convLocks: makeConvLocks(),
    semaphore: makeSemaphore(deps.concurrency),
    activeAborts: new Map(),
    claimRetryState: new Map(),
    pendingCancelsByHandoff: new Map(),
    pendingCancelsByConv: new Map(),
    inflight: new Set(),
    currentProgress: null,
    delay: deps.delay ?? defaultDelay,
  };
  return {
    handle(handoff: H): Promise<void> {
      dispatchToInflight(state, handoff);
      // Don't await — let the caller decide via idle().
      return Promise.resolve();
    },
    cancel(conversation_id: string, handoff_id?: string): void {
      handleCancel(state, conversation_id, handoff_id);
    },
    async idle(): Promise<void> {
      while (state.inflight.size > 0) {
        await Promise.allSettled(Array.from(state.inflight));
      }
      state.pendingCancelsByHandoff.clear();
      state.pendingCancelsByConv.clear();
    },
    stop(): void {
      for (const entry of state.activeAborts.values()) {
        entry.abort.abort();
      }
      state.activeAborts.clear();
      state.pendingCancelsByHandoff.clear();
      state.pendingCancelsByConv.clear();
      state.claimRetryState.clear();
    },
    __internals: () => ({
      claimRetryStateSize: state.claimRetryState.size,
      pendingCancelsByHandoffSize: state.pendingCancelsByHandoff.size,
      pendingCancelsByHandoffKeys: Array.from(state.pendingCancelsByHandoff.keys()),
      pendingCancelsByConvSize: state.pendingCancelsByConv.size,
      pendingCancelsByConvKeys: Array.from(state.pendingCancelsByConv.keys()),
      pendingCancelSize: state.pendingCancelsByHandoff.size + state.pendingCancelsByConv.size,
      progressBufferBytes: state.currentProgress?.bufferBytes ?? 0,
      progressBufferedChunks: state.currentProgress?.bufferedChunks ?? 0,
    }),
  };
}
