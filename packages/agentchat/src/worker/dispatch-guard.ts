import type { NotificationEvent } from "./capture-port.js";

export type DispatchGuardErrorCode =
  | "tool_failure_loop"
  | "guard_refusal_loop"
  | "max_wall_clock_exceeded"
  | "max_tokens_exceeded";

export class DispatchGuardError extends Error {
  constructor(
    readonly code: DispatchGuardErrorCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "DispatchGuardError";
  }
}

export interface DispatchGuardBounds {
  max_wall_clock_ms?: number;
  max_tokens?: number;
  tool_failure_loop?: {
    consecutive_identical?: number;
    window_failures?: number;
    window_ms?: number;
  };
}

type ToolCallUpdateNotification = NotificationEvent & { kind: "tool_call_update" };

function isToolCallUpdateNotification(
  event: NotificationEvent,
): event is ToolCallUpdateNotification {
  return event.kind === "tool_call_update";
}

export interface DispatchGuard {
  readonly signal: AbortSignal;
  readonly error: DispatchGuardError | null;
  observe: (event: NotificationEvent) => void;
  dispose: () => void;
}

const DEFAULT_CONSECUTIVE_IDENTICAL = 25;
const DEFAULT_WINDOW_FAILURES = 200;
const DEFAULT_WINDOW_MS = 10 * 60_000;

function outputSize(output: unknown): number {
  if (output === undefined || output === null) return 0;
  if (typeof output === "string") return Buffer.byteLength(output, "utf8");
  try {
    return Buffer.byteLength(JSON.stringify(output) ?? "", "utf8");
  } catch {
    return Buffer.byteLength(String(output), "utf8");
  }
}

function extractErrorCode(value: unknown, depth = 0, seen = new Set<object>()): string | null {
  if (typeof value !== "object" || value === null || depth > 4 || seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractErrorCode(item, depth + 1, seen);
      if (found !== null) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const direct = record.code;
  if (typeof direct === "string" || typeof direct === "number") return String(direct);
  for (const item of Object.values(record)) {
    const found = extractErrorCode(item, depth + 1, seen);
    if (found !== null) return found;
  }
  return null;
}

function failureSignature(toolName: string | null | undefined, output: unknown): string {
  const tool = toolName && toolName.length > 0 ? toolName : "<unknown>";
  const code = extractErrorCode(output);
  const signature = code === null ? `size:${String(outputSize(output))}` : `code:${code}`;
  return `${tool}\0${signature}`;
}

const GUARD_REFUSAL_LOOP_MARKER = "guard_refusal_loop:";

function guardRefusalLoopDetail(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): string | null {
  if (typeof value === "string") {
    if (!value.startsWith(GUARD_REFUSAL_LOOP_MARKER)) return null;
    const detail = value.slice(GUARD_REFUSAL_LOOP_MARKER.length).trim();
    return detail.length > 0 ? detail : "bridge reported a refusal loop";
  }
  if (typeof value !== "object" || value === null || depth > 5 || seen.has(value)) return null;
  seen.add(value);
  const values = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  for (const item of values) {
    const found = guardRefusalLoopDetail(item, depth + 1, seen);
    if (found !== null) return found;
  }
  return null;
}

interface GuardState {
  error: DispatchGuardError | null;
  lastFailureSignature: string | null;
  consecutiveIdentical: number;
  failureTimes: number[];
  failedToolCallIds: Set<string>;
  toolNames: Map<string, string>;
  cumulativeUsageTokens: number;
  bridgeCumulativeUsageBase: number;
  lastBridgeCumulativeUsageTokens: number | null;
}

function nonEmptyToolName(toolName: string | null | undefined): string | null {
  return typeof toolName === "string" && toolName.length > 0 ? toolName : null;
}

export function createDispatchGuard(
  parent: AbortSignal,
  bounds: DispatchGuardBounds = {},
  deps: { now?: () => number } = {},
): DispatchGuard {
  const now = deps.now ?? Date.now;
  const controller = new AbortController();
  const state: GuardState = {
    error: null,
    lastFailureSignature: null,
    consecutiveIdentical: 0,
    failureTimes: [],
    failedToolCallIds: new Set(),
    toolNames: new Map(),
    cumulativeUsageTokens: 0,
    bridgeCumulativeUsageBase: 0,
    lastBridgeCumulativeUsageTokens: null,
  };
  const consecutiveLimit =
    bounds.tool_failure_loop?.consecutive_identical ?? DEFAULT_CONSECUTIVE_IDENTICAL;
  const windowFailureLimit = bounds.tool_failure_loop?.window_failures ?? DEFAULT_WINDOW_FAILURES;
  const windowMs = bounds.tool_failure_loop?.window_ms ?? DEFAULT_WINDOW_MS;

  const trip = (error: DispatchGuardError): void => {
    if (state.error !== null) return;
    state.error = error;
    if (!controller.signal.aborted) controller.abort(error);
  };

  const onParentAbort = (): void => {
    if (!controller.signal.aborted) controller.abort(parent.reason);
  };
  if (parent.aborted) {
    onParentAbort();
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true });
  }

  const wallClockMs = bounds.max_wall_clock_ms;
  const wallClockTimer =
    wallClockMs === undefined
      ? null
      : setTimeout(() => {
          trip(
            new DispatchGuardError(
              "max_wall_clock_exceeded",
              `dispatch exceeded max_wall_clock_ms=${String(wallClockMs)}`,
            ),
          );
        }, wallClockMs);
  wallClockTimer?.unref?.();

  const observeFailure = (event: ToolCallUpdateNotification): void => {
    const refusalLoopDetail = guardRefusalLoopDetail(event.output);
    if (refusalLoopDetail !== null) {
      trip(new DispatchGuardError("guard_refusal_loop", refusalLoopDetail));
      return;
    }
    if (event.toolCallId !== undefined) {
      if (state.failedToolCallIds.has(event.toolCallId)) return;
      state.failedToolCallIds.add(event.toolCallId);
    }
    const at = now();
    state.failureTimes.push(at);
    while (state.failureTimes.length > 0 && at - (state.failureTimes[0] ?? at) > windowMs) {
      state.failureTimes.shift();
    }

    const toolName =
      nonEmptyToolName(event.toolName) ??
      (event.toolCallId === undefined ? null : (state.toolNames.get(event.toolCallId) ?? null));
    const signature = failureSignature(toolName, event.output);
    state.consecutiveIdentical =
      signature === state.lastFailureSignature ? state.consecutiveIdentical + 1 : 1;
    state.lastFailureSignature = signature;

    if (state.consecutiveIdentical >= consecutiveLimit) {
      const tool = toolName ?? "<unknown>";
      trip(
        new DispatchGuardError(
          "tool_failure_loop",
          `${String(consecutiveLimit)} consecutive identical failures for ${tool}`,
        ),
      );
      return;
    }
    if (state.failureTimes.length > windowFailureLimit) {
      trip(
        new DispatchGuardError(
          "tool_failure_loop",
          `more than ${String(windowFailureLimit)} tool failures in ${String(windowMs)}ms`,
        ),
      );
    }
  };

  return {
    signal: controller.signal,
    get error(): DispatchGuardError | null {
      return state.error;
    },
    observe(event: NotificationEvent): void {
      if (state.error !== null) return;
      if (event.kind === "usage_update" && bounds.max_tokens !== undefined) {
        let cumulative: number;
        if (typeof event.cumulative_used === "number" && Number.isFinite(event.cumulative_used)) {
          if (
            state.lastBridgeCumulativeUsageTokens !== null &&
            event.cumulative_used < state.lastBridgeCumulativeUsageTokens
          ) {
            state.bridgeCumulativeUsageBase += state.lastBridgeCumulativeUsageTokens;
          }
          state.lastBridgeCumulativeUsageTokens = event.cumulative_used;
          cumulative = state.bridgeCumulativeUsageBase + event.cumulative_used;
        } else {
          cumulative =
            state.cumulativeUsageTokens + (typeof event.used === "number" ? event.used : 0);
        }
        state.cumulativeUsageTokens = cumulative;
        if (cumulative >= bounds.max_tokens) {
          trip(
            new DispatchGuardError(
              "max_tokens_exceeded",
              `dispatch used ${String(cumulative)} cumulative tokens; max_tokens=${String(bounds.max_tokens)}`,
            ),
          );
        }
        return;
      }
      if (event.kind === "tool_call") {
        const toolName = nonEmptyToolName(event.toolName);
        if (event.toolCallId !== undefined && toolName !== null) {
          state.toolNames.set(event.toolCallId, toolName);
        }
        return;
      }
      if (!isToolCallUpdateNotification(event)) return;
      if (event.status === "failed") {
        observeFailure(event);
      } else if (event.status === "completed" || event.status === "canceled") {
        state.lastFailureSignature = null;
        state.consecutiveIdentical = 0;
      }
      if (
        event.toolCallId !== undefined &&
        (event.status === "failed" || event.status === "completed" || event.status === "canceled")
      ) {
        state.toolNames.delete(event.toolCallId);
      }
    },
    dispose(): void {
      if (wallClockTimer !== null) clearTimeout(wallClockTimer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}
