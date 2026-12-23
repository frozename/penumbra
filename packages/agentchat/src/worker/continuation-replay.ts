import type { HandoffContinuation } from "@penumbra/api-contract";

import type { DispatchContinuation, ReplayContext, ReplayTurn } from "../sdk/continuation.js";

import { injectionRuleHits } from "./injection-scan.js";

/**
 * WP-016: the earlier turns a follow-up turn replays when the prior agent
 * session cannot be resumed — the user's messages as they were sent (the t0
 * user-prompt events, not the handoff messages, which can carry injected
 * recall) and every agent response, verbatim and oldest first. Built by the
 * claiming worker at dispatch time: the conversation is idle while the turn
 * is open, so everything recorded except the turn itself is earlier.
 */

export const REPLAY_TURNS_MAX = 200;
export const REPLAY_TEXT_BUDGET = 24_000;
export const REPLAY_TURN_TEXT_MAX = 8_000;

export interface ReplayPromptEvent {
  event_id: string;
  ts: string;
  payload: unknown;
}

export interface ReplayResponseEvent {
  ts: string;
  agent: string;
  text: string;
  error?: unknown;
  handoff_id?: string | null;
}

interface TimedTurn extends ReplayTurn {
  ts: string;
  order: number;
}

function promptText(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const prompt = (payload as { prompt?: unknown }).prompt;
  return typeof prompt === "string" && prompt.trim().length > 0 ? prompt : null;
}

function clip(text: string): string {
  if (text.length <= REPLAY_TURN_TEXT_MAX) return text;
  const dropped = text.length - REPLAY_TURN_TEXT_MAX;
  return `${text.slice(0, REPLAY_TURN_TEXT_MAX)}\n[${String(dropped)} more characters left out]`;
}

// Fail-closed, like recall: a turn that trips a rule, or that the scan cannot
// read, is left out whole.
function passesInjectionScan(text: string): boolean {
  try {
    return injectionRuleHits(text).length === 0;
  } catch {
    return false;
  }
}

function collectTurns(args: {
  prompts: readonly ReplayPromptEvent[];
  responses: readonly ReplayResponseEvent[];
  current: { handoff_id: string; triggered_by_event_id: string | null };
}): { turns: TimedTurn[]; scanned_out: number } {
  const candidates: TimedTurn[] = [];
  for (const event of args.prompts) {
    const text =
      event.event_id === args.current.triggered_by_event_id ? null : promptText(event.payload);
    if (text !== null) candidates.push({ ts: event.ts, order: 0, speaker: "user", text });
  }
  for (const response of args.responses) {
    const usable =
      response.handoff_id !== args.current.handoff_id &&
      response.error === undefined &&
      response.text.trim().length > 0;
    if (usable)
      candidates.push({ ts: response.ts, order: 1, speaker: response.agent, text: response.text });
  }
  const turns = candidates.filter((turn) => passesInjectionScan(turn.text));
  turns.sort((a, b) => {
    if (a.ts === b.ts) return a.order - b.order;
    return a.ts < b.ts ? -1 : 1;
  });
  return { turns, scanned_out: candidates.length - turns.length };
}

// The newest turns that fit the budget; the newest one always does, clipped.
function keepNewest(turns: readonly TimedTurn[], maxTurns: number): ReplayTurn[] {
  const kept: ReplayTurn[] = [];
  let used = 0;
  for (const turn of [...turns].reverse()) {
    if (kept.length >= maxTurns) break;
    const text = clip(turn.text);
    if (kept.length > 0 && used + text.length > REPLAY_TEXT_BUDGET) break;
    used += text.length;
    kept.unshift({ speaker: turn.speaker, text });
  }
  return kept;
}

export function buildReplay(args: {
  prompts: readonly ReplayPromptEvent[];
  responses: readonly ReplayResponseEvent[];
  current: { handoff_id: string; triggered_by_event_id: string | null };
  maxTurns?: number;
}): ReplayContext {
  const { turns, scanned_out } = collectTurns(args);
  const kept = keepNewest(turns, args.maxTurns ?? REPLAY_TURNS_MAX);
  return {
    turns: kept,
    omitted_turns: turns.length - kept.length,
    scanned_out_turns: scanned_out,
  };
}

export interface ContinuationReplayClient {
  getChainMessages(
    conversation_id: string,
    opts: { types: string[]; tail: true; limit: number },
  ): Promise<{ events: ReplayPromptEvent[] }>;
  getChainResponses(
    conversation_id: string,
    which: "all",
  ): Promise<{ responses: ReplayResponseEvent[] }>;
}

/**
 * The dispatch-side continuation for a claimed handoff, or undefined when the
 * row is not a follow-up turn. A scoped seat (explicit-only context) gets no
 * earlier turns, only their count, because it never receives ambient context.
 *
 * A turn planned to resume needs the replay only if session/load fails, and a
 * scoped seat only counts the turns, so a failed read does not fail those
 * dispatches: they run on with the replay marked unavailable. A planned replay
 * fails instead of running cold.
 */
export async function loadDispatchContinuation(
  client: ContinuationReplayClient,
  handoff: {
    handoff_id: string;
    conversation_id: string;
    triggered_by_event_id: string | null;
    continuation?: HandoffContinuation | null;
  },
  contextMode: "explicit-only" | "ambient",
): Promise<DispatchContinuation | undefined> {
  const continuation = handoff.continuation;
  if (continuation === undefined || continuation === null) return undefined;
  let messages: Awaited<ReturnType<ContinuationReplayClient["getChainMessages"]>>;
  let responses: Awaited<ReturnType<ContinuationReplayClient["getChainResponses"]>>;
  try {
    [messages, responses] = await Promise.all([
      client.getChainMessages(handoff.conversation_id, {
        types: ["user-prompt"],
        tail: true,
        limit: 500,
      }),
      client.getChainResponses(handoff.conversation_id, "all"),
    ]);
  } catch (err) {
    if (continuation.planned === "replay" && contextMode === "ambient") throw err;
    const unavailable: ReplayContext = {
      turns: [],
      omitted_turns: 0,
      scanned_out_turns: 0,
      unavailable: true,
    };
    return { ...continuation, replay: unavailable };
  }
  const replay = buildReplay({
    prompts: messages.events,
    responses: responses.responses,
    current: handoff,
    ...(contextMode === "explicit-only" ? { maxTurns: 0 } : {}),
  });
  return { ...continuation, replay };
}

/**
 * The transcript and continuation a claimed handoff dispatches with. A
 * follow-up turn takes no transcript: a resumed session already holds the
 * earlier turns, and a replay carries them.
 */
export async function dispatchTurnContext(
  client: ContinuationReplayClient,
  handoff: Parameters<typeof loadDispatchContinuation>[1],
  contextMode: "explicit-only" | "ambient",
  transcript: readonly { handoff_id: string; agent: string; text: string }[],
): Promise<{
  transcript: { agent: string; text: string }[];
  continuation: DispatchContinuation | undefined;
}> {
  const continuation = await loadDispatchContinuation(client, handoff, contextMode);
  if (contextMode === "explicit-only" || continuation !== undefined) {
    return { transcript: [], continuation };
  }
  return {
    // dispatchHandoff re-adds the current handoff's own row.
    transcript: transcript
      .filter((entry) => entry.handoff_id !== handoff.handoff_id)
      .map((entry) => ({ agent: entry.agent, text: entry.text })),
    continuation,
  };
}
