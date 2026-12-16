import type { IsolationRequirement, IsolationState } from "@penumbra/api-contract";

/**
 * #713 must-block enforcement: the pure decision layer between a sandbox
 * refusal and what the spawn does next. This module never spawns and never
 * imports the spawn layer — a sandbox refusal on an isolation-required
 * dispatch can only retry or block here, it cannot reach a host executor.
 */

export const ISOLATION_BLOCKED_EXIT_CODE = 75;
export const NO_BUILD_CLASS_OFFERED_REASON = "no_build_class_offered";
export const NO_T1_BACKEND_REASON = "no_t1_backend";
/** The only remote-heavy backend that provides the isolation t1_required demands. */
export const T1_ISOLATING_BACKEND = "llamactl";

export type IsolationEvent =
  | { kind: "sandbox.refused"; meta: { reason: string; retry_after_ms?: number } }
  | { kind: "sandbox.blocked"; meta: { reason: string; state?: IsolationState } };

export type IsolationEmit = ((event: IsolationEvent) => void) | undefined;

export type IsolationRoutingView =
  | { kind: "remote"; backend: string }
  | { kind: "local"; reason: string };

/**
 * Whether must-block enforcement is active for this spawn. Precedence:
 * the per-handoff requirement always wins; `on_refusal: "block"` additionally
 * enforces handoffs that carry no requirement. Both default to off.
 */
export function isolationEnforcementActive(
  requirement: IsolationRequirement | null | undefined,
  onRefusal: "local" | "block" | null | undefined,
): boolean {
  return requirement === "t1_required" || onRefusal === "block";
}

/**
 * The must-block gate consulted before any local execution: returns the
 * reason the spawn is blocked, or null when the routing may proceed.
 * `not_heavy` is the only local route that stays local; build-class and
 * project-build-typecheck commands name the missing build class; a remote
 * attempt only satisfies t1_required on the isolating backend.
 */
export function isolationGateBlock(input: {
  enforcement: boolean;
  t1Required: boolean;
  routing: IsolationRoutingView;
  jobClass: string | null;
}): string | null {
  if (!input.enforcement) return null;
  if (input.routing.kind === "remote") {
    // Only the llamactl (Cell) backend isolates; a t1_required dispatch may not
    // fall back to a testhost or shadow attempt. on_refusal block alone does not
    // demand T1: a runnable remote check still runs, it just never falls back.
    return input.t1Required && input.routing.backend !== T1_ISOLATING_BACKEND
      ? NO_T1_BACKEND_REASON
      : null;
  }
  const { reason } = input.routing;
  if (reason === "not_heavy") return null;
  if (reason === "tsc_build_local" || input.jobClass === "build")
    return NO_BUILD_CLASS_OFFERED_REASON;
  return reason;
}

const RETRY_AFTER_RE = /retry_after_ms=(\d+)/;

/** Extracts the client's `retry_after_ms=<n>` hint from a refusal reason. */
export function parseRetryAfterMs(reason: string): number | undefined {
  const match = RETRY_AFTER_RE.exec(reason);
  if (match === null) return undefined;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export type IsolationRefusalDecision =
  | { action: "local" }
  | { action: "retry"; retryAfterMs: number }
  | { action: "block"; timedOut: boolean };

/**
 * What a refusal does under enforcement. Enforcement off keeps the historical
 * local fallback; a refusal with no retry hint blocks immediately; a hinted
 * retry only happens when it fits inside the attempt's remaining wall clock,
 * otherwise the wait would outlive the attempt and blocks as a timeout.
 */
export function refusalDecision(input: {
  enforcement: boolean;
  retryAfterMs: number | undefined;
  elapsedMs: number;
  budgetMs: number;
}): IsolationRefusalDecision {
  if (!input.enforcement) return { action: "local" };
  if (input.retryAfterMs === undefined) return { action: "block", timedOut: false };
  if (input.elapsedMs + input.retryAfterMs > input.budgetMs) {
    return { action: "block", timedOut: true };
  }
  return { action: "retry", retryAfterMs: input.retryAfterMs };
}

export interface IsolationBlockedResult {
  exitCode: number;
  signal: null;
  output: string;
  truncated: false;
  durationMs: number;
  argv: string[];
  envKeys: string[];
  isolationState: IsolationState;
  isolationBlockReason: string;
}

/**
 * The terminal shape of a must-block: exit 75 (the sandbox "did not run"
 * marker) with a visible reason, plus the additive isolation state. Emits the
 * sandbox.blocked event exactly once.
 */
export function isolationBlockedResult(input: {
  reason: string;
  jobClass: string | null;
  state: IsolationState;
  durationMs: number;
  argv: string[];
  envKeys: string[];
  emit: IsolationEmit;
}): IsolationBlockedResult {
  const subject = input.jobClass ?? "command";
  input.emit?.({ kind: "sandbox.blocked", meta: { reason: input.reason, state: input.state } });
  return {
    exitCode: ISOLATION_BLOCKED_EXIT_CODE,
    signal: null,
    output: `penumbra: ${subject} blocked by isolation policy (${input.reason}): isolation is required and cannot be met; refusing to run on the host\n`,
    truncated: false,
    durationMs: input.durationMs,
    argv: input.argv,
    envKeys: input.envKeys,
    isolationState: input.state,
    isolationBlockReason: input.reason,
  };
}

export type IsolationRetryOutcome<T> =
  | { kind: "ran"; attempt: T }
  | { kind: "aborted" }
  | { kind: "blocked"; reason: string; state: IsolationState };

/**
 * The bounded retry loop for refusals on an enforced spawn: every refusal is
 * reported as sandbox.refused, a hinted retry waits and re-runs while the
 * attempt's wall clock allows, and exhaustion ends in a sandbox.blocked event
 * plus a blocked outcome. `observe` classifies each attempt's verdict; only
 * `ran: true` ends the loop.
 *
 * `retry` receives the wall clock left for its launch: a launch that merely
 * fits the budget check would otherwise start a full-length run near the
 * deadline and push the dispatch past its own budget. A launch with no runway
 * left is never started.
 */
export async function runIsolationRetries<T>(
  input: IsolationRetryInput<T>,
): Promise<IsolationRetryOutcome<T>> {
  let reason = input.reason;
  for (;;) {
    const retryAfterMs = parseRetryAfterMs(reason);
    input.emit?.({ kind: "sandbox.refused", meta: refusedMeta(reason, retryAfterMs) });
    const decision = refusalDecision({
      enforcement: true,
      retryAfterMs,
      elapsedMs: input.nowMs(),
      budgetMs: input.budgetMs,
    });
    if (decision.action === "block") return emitBlocked(input.emit, reason, decision.timedOut);
    if (decision.action === "local") {
      throw new Error("isolation retry driver requires active enforcement");
    }
    const runway = await waitThenRunway({
      budgetMs: input.budgetMs,
      nowMs: input.nowMs,
      sleepMs: input.sleepMs,
      isAborted: input.isAborted,
      retryAfterMs: decision.retryAfterMs,
    });
    if (runway === "aborted") return { kind: "aborted" };
    if (runway === "spent") return emitBlocked(input.emit, reason, true);
    const attempt = await input.retry(runway);
    const observed = input.observe(attempt);
    if (observed.ran) return { kind: "ran", attempt };
    reason = observed.reason;
  }
}

interface IsolationRetryInput<T> {
  reason: string;
  budgetMs: number;
  nowMs: () => number;
  sleepMs: (ms: number) => Promise<void>;
  isAborted: () => boolean;
  emit: IsolationEmit;
  retry: (maxDurationMs: number) => Promise<T>;
  observe: (attempt: T) => { ran: true } | { ran: false; reason: string };
}

/**
 * Waits out the refusal's hint, then reports the runway left for the next
 * launch: the milliseconds it may run for, or "spent" when the budget is gone
 * and launching would only over-run the attempt's deadline.
 */
async function waitThenRunway(input: {
  budgetMs: number;
  nowMs: () => number;
  sleepMs: (ms: number) => Promise<void>;
  isAborted: () => boolean;
  retryAfterMs: number;
}): Promise<number | "aborted" | "spent"> {
  await input.sleepMs(input.retryAfterMs);
  if (input.isAborted()) return "aborted";
  const remainingMs = input.budgetMs - input.nowMs();
  return remainingMs <= 0 ? "spent" : remainingMs;
}

function refusedMeta(
  reason: string,
  retryAfterMs: number | undefined,
): { reason: string; retry_after_ms?: number } {
  return { reason, ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }) };
}

function emitBlocked(
  emit: IsolationEmit,
  reason: string,
  timedOut: boolean,
): IsolationRetryOutcome<never> {
  const state: IsolationState = timedOut ? "blocked_isolation_timeout" : "blocked_isolation";
  emit?.({ kind: "sandbox.blocked", meta: { reason, state } });
  return { kind: "blocked", reason, state };
}
