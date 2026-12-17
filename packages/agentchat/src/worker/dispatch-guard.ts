import { createHash } from "node:crypto";

import type { NotificationEvent } from "./capture-port.js";

import { failureSignature } from "./dispatch-guard-output.js";
import {
  classifyToolWait,
  completedToolSignature,
  CompletedToolSignatureTracker,
  toolMayChangeFiles,
} from "./dispatch-guard-progress.js";

export type DispatchGuardErrorCode =
  | "tool_failure_loop"
  | "guard_refusal_loop"
  | "no_progress_loop"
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
  no_progress_loop?: {
    consecutive_identical_replies?: number;
    repeated_tool_signatures?: number;
    window_ms?: number;
    wait_idle_ms?: number;
  };
  options?: {
    requestTimeoutMs?: number;
  };
}

type ToolCallNotification = NotificationEvent & { kind: "tool_call" };
type ToolCallUpdateNotification = NotificationEvent & { kind: "tool_call_update" };
type UsageUpdateNotification = NotificationEvent & { kind: "usage_update" };
type AssistantContentNotification = NotificationEvent & {
  kind: "agent_message_chunk" | "agent_thought_chunk";
};

function isToolCallNotification(event: NotificationEvent): event is ToolCallNotification {
  return event.kind === "tool_call";
}

function isUsageUpdateNotification(event: NotificationEvent): event is UsageUpdateNotification {
  return event.kind === "usage_update";
}

function isToolCallUpdateNotification(
  event: NotificationEvent,
): event is ToolCallUpdateNotification {
  return event.kind === "tool_call_update";
}

function isAssistantContentNotification(
  event: NotificationEvent,
): event is AssistantContentNotification {
  return event.kind === "agent_message_chunk" || event.kind === "agent_thought_chunk";
}

export interface DispatchGuard {
  readonly signal: AbortSignal;
  readonly error: DispatchGuardError | null;
  observe: (event: NotificationEvent) => void;
  endTurn: () => void;
  resetProgress: () => void;
  dispose: () => void;
}

const DEFAULT_CONSECUTIVE_IDENTICAL = 25;
const DEFAULT_WINDOW_FAILURES = 200;
const DEFAULT_WINDOW_MS = 10 * 60_000;
const DEFAULT_NO_PROGRESS_IDENTICAL_REPLIES = 20;
const DEFAULT_NO_PROGRESS_WINDOW_MS = 20 * 60_000;
const DEFAULT_NO_PROGRESS_WAIT_IDLE_MS = 45 * 60_000;
const DEFAULT_REPEATED_TOOL_SIGNATURES = 20;
const DEFAULT_WIRE_STALL_MS = 20 * 60_000;
const WIRE_STALL_RACE_MARGIN_MS = 2 * 60_000;
const RECENT_WIRE_ACTIVITY_MS = 2 * 60_000;
const MIN_IDENTICAL_REPLY_CHARS = 64;
const MAX_ASSISTANT_CONTENT_SIGNATURES = 64;
const MAX_ASSISTANT_BUFFER_CHARS = 128_000;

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
  toolKinds: Map<string, string>;
  toolInputs: Map<string, unknown>;
  toolStartedAt: Map<string, number>;
  cumulativeUsageTokens: number;
  bridgeCumulativeUsageBase: number;
  lastBridgeCumulativeUsageTokens: number | null;
  lastProgressAt: number;
  lastCompletedToolWasWait: boolean;
  lastRuntimeExemptSignature: string | null;
  consecutiveRuntimeExemptRepeats: number;
  pendingToolCallIds: Set<string>;
  assistantContentSignatures: Map<string, true>;
  assistantBufferKind: AssistantContentNotification["kind"] | null;
  assistantBufferText: string;
  lastIdenticalReplySignature: string | null;
  consecutiveIdenticalReplies: number;
  lastUsageProgressTokens: number | null;
  noProgressArmed: boolean;
  lastWireActivityAt: number;
  toolOrContentSeen: boolean;
}

interface GuardContext {
  state: GuardState;
  now: () => number;
  consecutiveLimit: number;
  windowFailureLimit: number;
  windowMs: number;
  noProgressIdenticalReplyLimit: number;
  noProgressWindowMs: number;
  noProgressWaitIdleMs: number;
  repeatedToolSignatureLimit: number;
  wireStallMs: number;
  completedToolSignatures: CompletedToolSignatureTracker;
  bounds: DispatchGuardBounds;
  trip: (error: DispatchGuardError) => void;
}

function nonEmptyToolName(toolName: string | null | undefined): string | null {
  return typeof toolName === "string" && toolName.length > 0 ? toolName : null;
}

function observeFailure(ctx: GuardContext, event: ToolCallUpdateNotification): void {
  const refusalLoopDetail = guardRefusalLoopDetail(event.output);
  if (refusalLoopDetail !== null) {
    ctx.trip(new DispatchGuardError("guard_refusal_loop", refusalLoopDetail));
    return;
  }
  if (event.toolCallId !== undefined) {
    if (ctx.state.failedToolCallIds.has(event.toolCallId)) return;
    ctx.state.failedToolCallIds.add(event.toolCallId);
  }
  const at = ctx.now();
  ctx.state.failureTimes.push(at);
  while (
    ctx.state.failureTimes.length > 0 &&
    at - (ctx.state.failureTimes[0] ?? at) > ctx.windowMs
  ) {
    ctx.state.failureTimes.shift();
  }

  const toolName =
    nonEmptyToolName(event.toolName) ??
    (event.toolCallId === undefined ? null : (ctx.state.toolNames.get(event.toolCallId) ?? null));
  const signature = failureSignature(toolName, event.output);
  ctx.state.consecutiveIdentical =
    signature === ctx.state.lastFailureSignature ? ctx.state.consecutiveIdentical + 1 : 1;
  ctx.state.lastFailureSignature = signature;

  if (ctx.state.consecutiveIdentical >= ctx.consecutiveLimit) {
    const tool = toolName ?? "<unknown>";
    ctx.trip(
      new DispatchGuardError(
        "tool_failure_loop",
        `${String(ctx.consecutiveLimit)} consecutive identical failures for ${tool}`,
      ),
    );
    return;
  }
  if (ctx.state.failureTimes.length > ctx.windowFailureLimit) {
    ctx.trip(
      new DispatchGuardError(
        "tool_failure_loop",
        `more than ${String(ctx.windowFailureLimit)} tool failures in ${String(ctx.windowMs)}ms`,
      ),
    );
  }
}

function cumulativeUsageTokens(state: GuardState, event: UsageUpdateNotification): number {
  if (typeof event.cumulative_used === "number" && Number.isFinite(event.cumulative_used)) {
    if (
      state.lastBridgeCumulativeUsageTokens !== null &&
      event.cumulative_used < state.lastBridgeCumulativeUsageTokens
    ) {
      state.bridgeCumulativeUsageBase += state.lastBridgeCumulativeUsageTokens;
    }
    state.lastBridgeCumulativeUsageTokens = event.cumulative_used;
    return state.bridgeCumulativeUsageBase + event.cumulative_used;
  }
  return state.cumulativeUsageTokens + (typeof event.used === "number" ? event.used : 0);
}

function observeUsage(ctx: GuardContext, event: UsageUpdateNotification, maxTokens: number): void {
  const cumulative = cumulativeUsageTokens(ctx.state, event);
  ctx.state.cumulativeUsageTokens = cumulative;
  if (cumulative < maxTokens) return;
  ctx.trip(
    new DispatchGuardError(
      "max_tokens_exceeded",
      `dispatch used ${String(cumulative)} cumulative tokens; max_tokens=${String(maxTokens)}`,
    ),
  );
}

function observeUsageProgress(ctx: GuardContext, event: UsageUpdateNotification): void {
  const tokens =
    typeof event.cumulative_used === "number" && Number.isFinite(event.cumulative_used)
      ? event.cumulative_used
      : event.used;
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) return;
  if (
    !ctx.state.toolOrContentSeen &&
    ((ctx.state.lastUsageProgressTokens === null && tokens > 0) ||
      (ctx.state.lastUsageProgressTokens !== null && tokens > ctx.state.lastUsageProgressTokens))
  ) {
    ctx.state.lastProgressAt = ctx.now();
  }
  ctx.state.lastUsageProgressTokens = tokens;
}

function rememberToolCall(state: GuardState, event: ToolCallNotification): void {
  if (event.toolCallId === undefined) return;
  const toolName = nonEmptyToolName(event.toolName);
  if (toolName !== null) state.toolNames.set(event.toolCallId, toolName);
  const toolKind = nonEmptyToolName(event.toolKind);
  if (toolKind !== null) state.toolKinds.set(event.toolCallId, toolKind);
  state.toolInputs.set(event.toolCallId, event.input ?? null);
}

function mergeToolCallUpdate(state: GuardState, event: ToolCallUpdateNotification): void {
  if (event.toolCallId === undefined) return;
  const toolName = nonEmptyToolName(event.toolName);
  if (toolName !== null) state.toolNames.set(event.toolCallId, toolName);
  const toolKind = nonEmptyToolName(event.toolKind);
  if (toolKind !== null) state.toolKinds.set(event.toolCallId, toolKind);
  if (event.input !== undefined && event.input !== null) {
    state.toolInputs.set(event.toolCallId, event.input);
  }
}

function terminalToolStatus(
  status: ToolCallUpdateNotification["status"],
): status is "completed" | "failed" | "canceled" {
  return status === "completed" || status === "failed" || status === "canceled";
}

function resetIdenticalReplyTracking(state: GuardState): void {
  state.lastIdenticalReplySignature = null;
  state.consecutiveIdenticalReplies = 0;
}

function resolveToolInput(state: GuardState, event: ToolCallUpdateNotification): unknown {
  if (event.input !== undefined && event.input !== null) return event.input;
  if (event.toolCallId !== undefined && state.toolInputs.has(event.toolCallId)) {
    return state.toolInputs.get(event.toolCallId);
  }
  return null;
}

function resolveToolKind(state: GuardState, event: ToolCallUpdateNotification): string | null {
  return (
    nonEmptyToolName(event.toolKind) ??
    (event.toolCallId === undefined ? null : (state.toolKinds.get(event.toolCallId) ?? null))
  );
}

function toolRuntimeMs(
  state: GuardState,
  event: ToolCallUpdateNotification,
  now: number,
): number | null {
  if (event.toolCallId === undefined) return null;
  const startedAt = state.toolStartedAt.get(event.toolCallId);
  return startedAt === undefined ? null : Math.max(0, now - startedAt);
}

function observeRuntimeExemptRepeat(
  ctx: GuardContext,
  signature: string,
  waitClassification: ReturnType<typeof classifyToolWait>,
  fileChanging: boolean,
): boolean {
  if (waitClassification !== "long_runtime" || fileChanging) {
    ctx.state.lastRuntimeExemptSignature = null;
    ctx.state.consecutiveRuntimeExemptRepeats = 0;
    return false;
  }
  ctx.state.consecutiveRuntimeExemptRepeats =
    signature === ctx.state.lastRuntimeExemptSignature
      ? ctx.state.consecutiveRuntimeExemptRepeats + 1
      : 1;
  ctx.state.lastRuntimeExemptSignature = signature;
  const ceiling = ctx.repeatedToolSignatureLimit * 3;
  if (ctx.state.consecutiveRuntimeExemptRepeats < ceiling) return false;
  ctx.trip(
    new DispatchGuardError(
      "no_progress_loop",
      `${String(ceiling)} consecutive runtime-exempt repeats of one completed tool signature with no file change`,
    ),
  );
  return true;
}

function observeCompletedTool(ctx: GuardContext, event: ToolCallUpdateNotification): void {
  const toolName =
    nonEmptyToolName(event.toolName) ??
    (event.toolCallId === undefined ? null : (ctx.state.toolNames.get(event.toolCallId) ?? null));
  const input = resolveToolInput(ctx.state, event);
  const signature = completedToolSignature(toolName, input, event.output, event.status);
  const toolKind = resolveToolKind(ctx.state, event);
  const fileChanging = toolMayChangeFiles(toolName, input, toolKind);
  const at = ctx.now();
  const waitClassification = classifyToolWait(
    toolName,
    input,
    toolRuntimeMs(ctx.state, event, at),
    toolKind,
  );
  const observation = ctx.completedToolSignatures.observe(
    signature,
    fileChanging,
    at,
    waitClassification === null || fileChanging,
  );
  ctx.state.lastCompletedToolWasWait = waitClassification !== null;
  if (observeRuntimeExemptRepeat(ctx, signature, waitClassification, fileChanging)) return;

  if (observation.unseen || observation.fileChanging) {
    ctx.state.lastProgressAt = at;
    resetIdenticalReplyTracking(ctx.state);
  }
  if (observation.fileChanging) return;
  if (
    observation.consecutiveCount < ctx.repeatedToolSignatureLimit &&
    observation.windowCount < ctx.repeatedToolSignatureLimit
  ) {
    return;
  }
  ctx.trip(
    new DispatchGuardError(
      "no_progress_loop",
      `${String(ctx.repeatedToolSignatureLimit)} repeats of one completed tool signature with no file change`,
    ),
  );
}

function observeToolCall(ctx: GuardContext, event: ToolCallNotification): void {
  if (event.toolCallId !== undefined) {
    ctx.state.pendingToolCallIds.add(event.toolCallId);
    if (!ctx.state.toolStartedAt.has(event.toolCallId)) {
      ctx.state.toolStartedAt.set(event.toolCallId, ctx.now());
    }
  }
  rememberToolCall(ctx.state, event);
}

function observeToolCallUpdate(ctx: GuardContext, event: ToolCallUpdateNotification): void {
  mergeToolCallUpdate(ctx.state, event);
  if (!terminalToolStatus(event.status)) {
    if (event.toolCallId !== undefined) {
      ctx.state.pendingToolCallIds.add(event.toolCallId);
      if (!ctx.state.toolStartedAt.has(event.toolCallId)) {
        ctx.state.toolStartedAt.set(event.toolCallId, ctx.now());
      }
    }
    return;
  }

  if (event.toolCallId !== undefined) ctx.state.pendingToolCallIds.delete(event.toolCallId);
  switch (event.status) {
    case "failed":
      observeFailure(ctx, event);
      break;
    case "completed":
      ctx.state.lastFailureSignature = null;
      ctx.state.consecutiveIdentical = 0;
      observeCompletedTool(ctx, event);
      break;
    case "canceled":
      ctx.state.lastFailureSignature = null;
      ctx.state.consecutiveIdentical = 0;
      break;
  }
  if (event.toolCallId !== undefined) {
    ctx.state.toolNames.delete(event.toolCallId);
    ctx.state.toolKinds.delete(event.toolCallId);
    ctx.state.toolInputs.delete(event.toolCallId);
    ctx.state.toolStartedAt.delete(event.toolCallId);
  }
  if (ctx.state.error === null && ctx.state.pendingToolCallIds.size === 0) {
    evaluateNoProgressWindow(ctx);
  }
}

interface AssistantContentSignature {
  key: string;
  textLength: number;
}

function normalizedAssistantContent(content: string): string {
  return content.normalize("NFKC").replaceAll(/\s+/g, " ").trim();
}

function signatureForAssistantContent(content: unknown): AssistantContentSignature | null {
  if (typeof content !== "string") return null;
  const normalized = normalizedAssistantContent(content);
  if (normalized.length === 0) return null;
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  return { key: `${String(normalized.length)}:${digest}`, textLength: normalized.length };
}

function rememberAssistantContentSignature(state: GuardState, key: string): boolean {
  const unseen = !state.assistantContentSignatures.has(key);
  if (!unseen) state.assistantContentSignatures.delete(key);
  state.assistantContentSignatures.set(key, true);
  while (state.assistantContentSignatures.size > MAX_ASSISTANT_CONTENT_SIGNATURES) {
    const oldest = state.assistantContentSignatures.keys().next().value;
    if (oldest === undefined) break;
    state.assistantContentSignatures.delete(oldest);
  }
  return unseen;
}

function observeIdenticalReply(ctx: GuardContext, signature: AssistantContentSignature): void {
  if (signature.textLength < MIN_IDENTICAL_REPLY_CHARS) return;
  ctx.state.consecutiveIdenticalReplies =
    signature.key === ctx.state.lastIdenticalReplySignature
      ? ctx.state.consecutiveIdenticalReplies + 1
      : 1;
  ctx.state.lastIdenticalReplySignature = signature.key;
  if (ctx.state.consecutiveIdenticalReplies < ctx.noProgressIdenticalReplyLimit) return;
  ctx.trip(
    new DispatchGuardError(
      "no_progress_loop",
      `${String(ctx.noProgressIdenticalReplyLimit)} consecutive identical model replies with no tool progress`,
    ),
  );
}

function finalizeAssistantContent(ctx: GuardContext): void {
  const kind = ctx.state.assistantBufferKind;
  const text = ctx.state.assistantBufferText;
  ctx.state.assistantBufferKind = null;
  ctx.state.assistantBufferText = "";
  if (kind === null || text.length === 0) return;
  const signature = signatureForAssistantContent(text);
  if (signature === null) return;
  if (rememberAssistantContentSignature(ctx.state, signature.key)) {
    ctx.state.lastProgressAt = ctx.now();
  }
  if (kind === "agent_message_chunk") observeIdenticalReply(ctx, signature);
}

function boundedAssistantBufferText(existing: string, addition: string): string {
  const combined = existing + addition;
  if (combined.length <= MAX_ASSISTANT_BUFFER_CHARS) return combined;
  const prefixChars = Math.ceil(MAX_ASSISTANT_BUFFER_CHARS / 2);
  const suffixChars = Math.floor(MAX_ASSISTANT_BUFFER_CHARS / 2);
  return combined.slice(0, prefixChars) + combined.slice(combined.length - suffixChars);
}

export const dispatchGuardTestHooks = {
  assistantBufferTextFromChunks(chunks: readonly string[]): string {
    let buffer = "";
    for (const chunk of chunks) buffer = boundedAssistantBufferText(buffer, chunk);
    return buffer;
  },
  maxAssistantBufferChars: MAX_ASSISTANT_BUFFER_CHARS,
};

function observeAssistantContent(ctx: GuardContext, event: AssistantContentNotification): void {
  if (ctx.state.assistantBufferKind !== null && ctx.state.assistantBufferKind !== event.kind) {
    finalizeAssistantContent(ctx);
  }
  ctx.state.assistantBufferKind = event.kind;
  const content = event.content ?? "";
  if (content.length === 0) return;
  ctx.state.assistantBufferText = boundedAssistantBufferText(
    ctx.state.assistantBufferText,
    content,
  );
}

function evaluateNoProgressWindow(ctx: GuardContext): void {
  if (!ctx.state.noProgressArmed) return;
  if (ctx.state.pendingToolCallIds.size > 0) return;
  const now = ctx.now();
  const idleMs = now - ctx.state.lastProgressAt;
  const idleBudgetMs = ctx.state.lastCompletedToolWasWait
    ? ctx.noProgressWaitIdleMs
    : ctx.noProgressWindowMs;
  if (idleMs <= idleBudgetMs) return;
  const wireIdleMs = now - ctx.state.lastWireActivityAt;
  // A silent prompt belongs to the adapter's precise stall timer. The upper
  // bound stays as the backstop for a broken stall timer.
  if (
    wireIdleMs >= RECENT_WIRE_ACTIVITY_MS &&
    wireIdleMs < ctx.wireStallMs + WIRE_STALL_RACE_MARGIN_MS
  ) {
    return;
  }
  ctx.trip(
    new DispatchGuardError(
      "no_progress_loop",
      `no progress signal for ${String(idleMs)}ms; no tool activity or new assistant content for ${String(idleBudgetMs)}ms`,
    ),
  );
}

function observeGuardEvent(ctx: GuardContext, event: NotificationEvent): void {
  if (ctx.state.error !== null) return;
  ctx.state.noProgressArmed = true;
  if (event.kind !== "agent_heartbeat") ctx.state.lastWireActivityAt = ctx.now();
  if (isUsageUpdateNotification(event)) {
    finalizeAssistantContent(ctx);
    const maxTokens = ctx.bounds.max_tokens;
    if (maxTokens !== undefined) observeUsage(ctx, event, maxTokens);
    observeUsageProgress(ctx, event);
    return;
  }
  if (event.kind === "agent_heartbeat") {
    evaluateNoProgressWindow(ctx);
    return;
  }
  if (isAssistantContentNotification(event)) {
    if ((event.content ?? "").length > 0) ctx.state.toolOrContentSeen = true;
    observeAssistantContent(ctx, event);
    return;
  }
  if (isToolCallNotification(event)) {
    ctx.state.toolOrContentSeen = true;
    finalizeAssistantContent(ctx);
    observeToolCall(ctx, event);
    return;
  }
  if (!isToolCallUpdateNotification(event)) return;
  ctx.state.toolOrContentSeen = true;
  finalizeAssistantContent(ctx);
  observeToolCallUpdate(ctx, event);
}

function resetProgressState(ctx: GuardContext): void {
  ctx.state.lastProgressAt = ctx.now();
  ctx.state.lastCompletedToolWasWait = false;
  ctx.state.lastRuntimeExemptSignature = null;
  ctx.state.consecutiveRuntimeExemptRepeats = 0;
  ctx.state.pendingToolCallIds.clear();
  ctx.state.toolNames.clear();
  ctx.state.toolKinds.clear();
  ctx.state.toolInputs.clear();
  ctx.state.toolStartedAt.clear();
  ctx.state.assistantContentSignatures.clear();
  ctx.state.assistantBufferKind = null;
  ctx.state.assistantBufferText = "";
  resetIdenticalReplyTracking(ctx.state);
  ctx.state.lastUsageProgressTokens = null;
  ctx.state.noProgressArmed = false;
  ctx.state.lastWireActivityAt = ctx.now();
  ctx.state.toolOrContentSeen = false;
  ctx.completedToolSignatures.clear();
}

function initialGuardState(startedAt: number): GuardState {
  return {
    error: null,
    lastFailureSignature: null,
    consecutiveIdentical: 0,
    failureTimes: [],
    failedToolCallIds: new Set(),
    toolNames: new Map(),
    toolKinds: new Map(),
    toolInputs: new Map(),
    toolStartedAt: new Map(),
    cumulativeUsageTokens: 0,
    bridgeCumulativeUsageBase: 0,
    lastBridgeCumulativeUsageTokens: null,
    lastProgressAt: startedAt,
    lastCompletedToolWasWait: false,
    lastRuntimeExemptSignature: null,
    consecutiveRuntimeExemptRepeats: 0,
    pendingToolCallIds: new Set(),
    assistantContentSignatures: new Map(),
    assistantBufferKind: null,
    assistantBufferText: "",
    lastIdenticalReplySignature: null,
    consecutiveIdenticalReplies: 0,
    lastUsageProgressTokens: null,
    noProgressArmed: false,
    lastWireActivityAt: startedAt,
    toolOrContentSeen: false,
  };
}

export function createDispatchGuard(
  parent: AbortSignal,
  bounds: DispatchGuardBounds = {},
  deps: { now?: () => number } = {},
): DispatchGuard {
  const now = deps.now ?? Date.now;
  const controller = new AbortController();
  const state = initialGuardState(now());

  const trip = (error: DispatchGuardError): void => {
    if (state.error !== null) return;
    state.error = error;
    if (!controller.signal.aborted) controller.abort(error);
  };
  const noProgressWindowMs = bounds.no_progress_loop?.window_ms ?? DEFAULT_NO_PROGRESS_WINDOW_MS;
  const noProgressWaitIdleMs =
    bounds.no_progress_loop?.wait_idle_ms ?? DEFAULT_NO_PROGRESS_WAIT_IDLE_MS;
  const repeatedToolSignatureLimit =
    bounds.no_progress_loop?.repeated_tool_signatures ?? DEFAULT_REPEATED_TOOL_SIGNATURES;
  const configuredWireStallMs = bounds.options?.requestTimeoutMs;
  const wireStallMs =
    typeof configuredWireStallMs === "number" &&
    Number.isFinite(configuredWireStallMs) &&
    configuredWireStallMs > 0
      ? configuredWireStallMs
      : DEFAULT_WIRE_STALL_MS;
  const ctx: GuardContext = {
    state,
    now,
    consecutiveLimit:
      bounds.tool_failure_loop?.consecutive_identical ?? DEFAULT_CONSECUTIVE_IDENTICAL,
    windowFailureLimit: bounds.tool_failure_loop?.window_failures ?? DEFAULT_WINDOW_FAILURES,
    windowMs: bounds.tool_failure_loop?.window_ms ?? DEFAULT_WINDOW_MS,
    noProgressIdenticalReplyLimit:
      bounds.no_progress_loop?.consecutive_identical_replies ??
      DEFAULT_NO_PROGRESS_IDENTICAL_REPLIES,
    noProgressWindowMs,
    noProgressWaitIdleMs,
    repeatedToolSignatureLimit,
    wireStallMs,
    completedToolSignatures: new CompletedToolSignatureTracker(
      noProgressWindowMs,
      repeatedToolSignatureLimit,
    ),
    bounds,
    trip,
  };

  const onParentAbort = (): void => {
    if (!controller.signal.aborted) controller.abort(parent.reason);
  };
  if (parent.aborted) {
    onParentAbort();
  } else {
    parent.addEventListener("abort", onParentAbort, { once: true });
  }

  // Settle-before-kill rule (agentic read_policy seats): this wall-clock trip
  // aborts the dispatch, which kills the agent child mid-call if one is in
  // flight. The config schemas, and the dispatch-time recheck in
  // assertAgenticSettleRule, refuse a read_policy seat unless
  //   post window + requestTimeoutMs + 30 s < max_wall_clock_ms.
  // That arithmetic is all that is guaranteed, and it rests on two
  // assumptions: (1) the window and the wall clock start together, but the
  // preload measures its window from module load, so spawn and boot time
  // before then (up to the boot timeout) is taken out of the 30 s margin; and
  // (2) requestTimeoutMs bounds a call, but it is a wire-inactivity watchdog,
  // so a call that keeps streaming can outlive it and still be killed here.
  // The rule makes a mid-call kill unlikely, not impossible. The adapter's
  // cancel grace then holds the provider slot while the gateway finishes any
  // abandoned upstream call.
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
  wallClockTimer?.unref();

  const progressTickMs = Math.min(
    60_000,
    Math.max(100, Math.floor(Math.min(noProgressWindowMs, noProgressWaitIdleMs) / 4)),
  );
  const progressTimer = setInterval(() => {
    if (state.error === null) evaluateNoProgressWindow(ctx);
  }, progressTickMs);
  progressTimer.unref();

  return {
    signal: controller.signal,
    get error(): DispatchGuardError | null {
      return state.error;
    },
    observe(event: NotificationEvent): void {
      observeGuardEvent(ctx, event);
    },
    endTurn(): void {
      if (state.error !== null) return;
      finalizeAssistantContent(ctx);
    },
    resetProgress(): void {
      if (state.error !== null) return;
      resetProgressState(ctx);
    },
    dispose(): void {
      if (wallClockTimer !== null) clearTimeout(wallClockTimer);
      clearInterval(progressTimer);
      parent.removeEventListener("abort", onParentAbort);
    },
  };
}
