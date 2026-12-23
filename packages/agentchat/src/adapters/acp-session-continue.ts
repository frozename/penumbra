import type { ContinuationReason } from "@penumbra/api-contract";

import type { DispatchInput } from "../sdk/adapter.js";

import {
  type DispatchContinuation,
  emitSessionContinue,
  replayContinuation,
} from "../sdk/continuation.js";

/**
 * WP-016: how a stdio ACP dispatch opens its session for a follow-up turn.
 * `load` issues session/load for the prior agent session; `replay` opens a
 * fresh session and replays the earlier turns into the prompt; `none` is an
 * ordinary dispatch.
 */
export type SessionContinueDecision =
  | { kind: "none" }
  | { kind: "load"; sessionId: string }
  | { kind: "replay"; reason: ContinuationReason };

export function decideSessionContinue(
  continuation: DispatchContinuation | undefined,
  opts: { agentName: string | undefined; loadSession: boolean },
): SessionContinueDecision {
  if (continuation === undefined) return { kind: "none" };
  if (continuation.planned !== "resume" || continuation.agent_session_id === null) {
    return { kind: "replay", reason: continuation.reason ?? "no_agent_session" };
  }
  if (opts.agentName !== undefined && continuation.agent !== opts.agentName) {
    return { kind: "replay", reason: "agent_changed" };
  }
  if (!opts.loadSession) return { kind: "replay", reason: "agent_without_session_load" };
  return { kind: "load", sessionId: continuation.agent_session_id };
}

// A boot-deadline timeout has already killed the server; there is nothing
// left to open a fresh session on.
function isBootTimeout(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("stdio-acp: boot timed out");
}

export interface ContinuedSession {
  sessionId: string;
  /** The input the prompt turn runs with: the replay prompt when one was composed. */
  promptInput: DispatchInput;
}

export async function openContinuedSession(args: {
  input: DispatchInput;
  adapterKind: string;
  agentName: string | undefined;
  loadSession: boolean;
  createSession: () => Promise<string>;
  loadAgentSession: (sessionId: string) => Promise<void>;
}): Promise<ContinuedSession> {
  const continuation = args.input.continuation;
  const decision = decideSessionContinue(continuation, args);
  if (continuation === undefined || decision.kind === "none") {
    return { sessionId: await args.createSession(), promptInput: args.input };
  }
  let reason: ContinuationReason;
  if (decision.kind === "load") {
    try {
      await args.loadAgentSession(decision.sessionId);
      emitSessionContinue(args.input, {
        adapter: args.adapterKind,
        outcome: "resumed",
        continues_handoff_id: continuation.continues_handoff_id,
        session_id: decision.sessionId,
      });
      return { sessionId: decision.sessionId, promptInput: args.input };
    } catch (err) {
      if (isBootTimeout(err)) throw err;
      reason = "session_load_failed";
    }
  } else {
    reason = decision.reason;
  }
  // Under resume "require" this throws before a fresh session is opened.
  if (continuation.resume === "require") {
    replayContinuation(args.input, continuation, args.adapterKind, reason);
  }
  const sessionId = await args.createSession();
  return {
    sessionId,
    promptInput: replayContinuation(args.input, continuation, args.adapterKind, reason),
  };
}
