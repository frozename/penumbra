import type { z } from "zod";

/**
 * Settle-before-kill rule for agentic (`read_policy: deny_sensitive`) seats.
 *
 * The agentic preload stops starting POSTs once its post window closes, and
 * the stdio-acp wire watchdog (`requestTimeoutMs`) bounds how long one call
 * may sit idle. The worker's wall-clock kill (`max_wall_clock_ms`, enforced in
 * the agentchat dispatch guard) must therefore land only after the last call
 * the seat could have started has settled: window + request timeout + margin
 * must stay strictly below the wall clock. A seat that breaks the inequality
 * could be killed mid-call, so it is refused at config load, not discovered
 * at dispatch.
 */

/** Matches the agentic preload's own default when the seat arguments omit the window. */
export const AGENTIC_DEFAULT_POST_WINDOW_MS = 1_200_000;
/** Matches the stdio-acp adapter's default wire watchdog when the seat omits requestTimeoutMs. */
export const AGENTIC_DEFAULT_REQUEST_TIMEOUT_MS = 1_200_000;
/** Settle margin between the last possible call's watchdog and the wall-clock kill. */
export const AGENTIC_SETTLE_MARGIN_MS = 30_000;

const POST_WINDOW_ARG = "PENUMBRA_AGENTIC_POST_WINDOW_MS=";

export interface AgenticSettleInput {
  read_policy?: string;
  max_wall_clock_ms?: number;
  options?: { args?: readonly string[]; requestTimeoutMs?: number } | Record<string, unknown>;
}

export type AgenticSettleVerdict =
  | { ok: true; applies: false }
  | { ok: true; applies: true; windowMs: number; requestTimeoutMs: number; wallClockMs: number }
  | { ok: false; path: string[]; message: string };

function postWindowFromArgs(args: unknown): number | "invalid" {
  if (!Array.isArray(args)) return AGENTIC_DEFAULT_POST_WINDOW_MS;
  let window: number | "invalid" = AGENTIC_DEFAULT_POST_WINDOW_MS;
  for (const arg of args) {
    if (typeof arg !== "string" || !arg.startsWith(POST_WINDOW_ARG)) continue;
    // Last assignment wins, as it does for env(1).
    const raw = arg.slice(POST_WINDOW_ARG.length);
    const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    window = Number.isSafeInteger(value) && value > 0 ? value : "invalid";
  }
  return window;
}

export function evaluateAgenticSettleRule(seat: AgenticSettleInput): AgenticSettleVerdict {
  if (seat.read_policy !== "deny_sensitive") return { ok: true, applies: false };
  const options = (seat.options ?? {}) as Record<string, unknown>;
  const wallClockMs = seat.max_wall_clock_ms;
  if (wallClockMs === undefined) {
    return {
      ok: false,
      path: ["max_wall_clock_ms"],
      message:
        "read_policy seats must declare max_wall_clock_ms so the settle-before-kill rule can be checked",
    };
  }
  const windowMs = postWindowFromArgs(options["args"]);
  if (windowMs === "invalid") {
    return {
      ok: false,
      path: ["options", "args"],
      message: "PENUMBRA_AGENTIC_POST_WINDOW_MS in the seat arguments must be a positive integer",
    };
  }
  const configuredTimeout = options["requestTimeoutMs"];
  const requestTimeoutMs =
    typeof configuredTimeout === "number" ? configuredTimeout : AGENTIC_DEFAULT_REQUEST_TIMEOUT_MS;
  const settleMs = windowMs + requestTimeoutMs + AGENTIC_SETTLE_MARGIN_MS;
  if (settleMs >= wallClockMs) {
    return {
      ok: false,
      path: ["max_wall_clock_ms"],
      message: `settle-before-kill: post window ${String(windowMs)} ms + request timeout ${String(requestTimeoutMs)} ms + ${String(AGENTIC_SETTLE_MARGIN_MS)} ms margin = ${String(settleMs)} ms must be below max_wall_clock_ms ${String(wallClockMs)} ms`,
    };
  }
  return { ok: true, applies: true, windowMs, requestTimeoutMs, wallClockMs };
}

/** superRefine hook shared by the daemon and worker agent schemas. */
export function refineAgenticSettleRule(seat: AgenticSettleInput, ctx: z.RefinementCtx): void {
  const verdict = evaluateAgenticSettleRule(seat);
  if (verdict.ok) return;
  ctx.addIssue({ code: "custom", path: verdict.path, message: verdict.message });
}
