import type { DispatchEventKind, Services } from "@penumbra/core";

import {
  type ConversationTurnContinuation,
  type HandoffContinuation,
  HandoffContinuationSchema,
  type ResumeMode,
} from "@penumbra/api-contract";
import { z } from "zod";

import { json } from "./_helpers.js";

/**
 * The follow-up turn's continuation plan, carried entirely by the
 * dispatch event stream (no handoffs column, no migration), the same way #713
 * carries the isolation requirement. The daemon writes one
 * `dispatch.continuation` event beside the row it creates, inside the chain
 * start transaction, and every read surface attaches it to the row it serves.
 */
export const CONTINUATION_EVENT_KIND = "dispatch.continuation" as const satisfies DispatchEventKind;
const SESSION_START_EVENT_KIND = "acp.session.start" as const satisfies DispatchEventKind;
const LOOKUP_CHUNK_SIZE = 400;

export function recordContinuation(
  services: Pick<Services, "dispatchEventLog">,
  handoff_id: string,
  continuation: HandoffContinuation,
  ts: string,
): void {
  services.dispatchEventLog.record({
    handoff_id,
    source: "daemon",
    kind: CONTINUATION_EVENT_KIND,
    ts,
    meta: continuation,
  });
}

function parseMeta(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** The recorded plan per handoff id, one batched query per chunk of ids. */
export function continuationsFor(
  services: Pick<Services, "db">,
  handoff_ids: readonly string[],
): Map<string, HandoffContinuation> {
  const out = new Map<string, HandoffContinuation>();
  for (let start = 0; start < handoff_ids.length; start += LOOKUP_CHUNK_SIZE) {
    const chunk = handoff_ids.slice(start, start + LOOKUP_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = services.db
      .query<{ handoff_id: string; meta_json: string | null }, string[]>(
        `SELECT handoff_id, meta_json FROM dispatch_events
           WHERE handoff_id IN (${placeholders}) AND kind = ? AND source = 'daemon'
           ORDER BY handoff_id ASC, id ASC`,
      )
      .all(...chunk, CONTINUATION_EVENT_KIND);
    for (const row of rows) {
      if (out.has(row.handoff_id)) continue;
      const parsed = HandoffContinuationSchema.safeParse(parseMeta(row.meta_json));
      if (parsed.success) out.set(row.handoff_id, parsed.data);
    }
  }
  return out;
}

export type WithContinuation<T> = T & { continuation?: HandoffContinuation };

export function attachContinuation<T extends { handoff_id: string }>(
  services: Pick<Services, "db">,
  rows: readonly T[],
): WithContinuation<T>[] {
  const found = continuationsFor(services, [...new Set(rows.map((row) => row.handoff_id))]);
  return rows.map((row) => {
    const continuation = found.get(row.handoff_id);
    return continuation === undefined ? row : { ...row, continuation };
  });
}

export function attachContinuationToRow<T extends { handoff_id: string }>(
  services: Pick<Services, "db">,
  row: T,
): WithContinuation<T> {
  const continuation = continuationsFor(services, [row.handoff_id]).get(row.handoff_id);
  return continuation === undefined ? row : { ...row, continuation };
}

/** The `continuation` a turn answers: the recorded plan and the base its worktree is cut from. */
export function turnContinuation(
  continuation: HandoffContinuation,
  branchBase: string | null,
): ConversationTurnContinuation {
  return {
    continues_handoff_id: continuation.continues_handoff_id,
    resume: continuation.resume,
    planned: continuation.planned,
    agent_session_id: continuation.agent_session_id,
    reason: continuation.reason,
    branch_base: branchBase,
  };
}

export interface PriorAgentSession {
  session_id: string;
  load_session: boolean;
}

const SessionStartMetaSchema = z.object({
  session_id: z.string().min(1).max(512),
  load_session: z.boolean().optional(),
});

/**
 * The agent session the prior handoff's last attempt ran in: its newest
 * acp.session.start event, counted only when the worker that held the handoff
 * posted it.
 */
export function priorAgentSession(
  services: Pick<Services, "db">,
  prior: { handoff_id: string; worker_id: string | null },
): PriorAgentSession | null {
  if (prior.worker_id === null) return null;
  const row = services.db
    .query<{ meta_json: string | null }, [string, string, string]>(
      `SELECT meta_json FROM dispatch_events
         WHERE handoff_id = ? AND kind = ? AND source = 'worker' AND worker_id = ?
         ORDER BY id DESC LIMIT 1`,
    )
    .get(prior.handoff_id, SESSION_START_EVENT_KIND, prior.worker_id);
  if (row === null) return null;
  const parsed = SessionStartMetaSchema.safeParse(parseMeta(row.meta_json));
  if (!parsed.success) return null;
  return { session_id: parsed.data.session_id, load_session: parsed.data.load_session === true };
}

export function planContinuation(opts: {
  prior: { handoff_id: string; to_agent: string };
  resume: ResumeMode;
  session: PriorAgentSession | null;
}): HandoffContinuation {
  const base = {
    v: 1 as const,
    continues_handoff_id: opts.prior.handoff_id,
    resume: opts.resume,
    agent: opts.prior.to_agent,
  };
  if (opts.resume === "never") {
    return { ...base, agent_session_id: null, planned: "replay", reason: "resume_not_requested" };
  }
  if (opts.session === null) {
    return { ...base, agent_session_id: null, planned: "replay", reason: "no_agent_session" };
  }
  if (!opts.session.load_session) {
    return {
      ...base,
      agent_session_id: null,
      planned: "replay",
      reason: "agent_without_session_load",
    };
  }
  return { ...base, agent_session_id: opts.session.session_id, planned: "resume", reason: null };
}

export function resumeUnsupportedResponse(continuation: HandoffContinuation): Response {
  return json(
    {
      error: {
        code: "resume_unsupported",
        message: `the prior agent session cannot be resumed (${continuation.reason ?? "unknown"}) and resume is "require"`,
        continues_handoff_id: continuation.continues_handoff_id,
        reason: continuation.reason,
      },
    },
    409,
  );
}

/**
 * Re-plans once routing picked the seat: another agent cannot load the prior
 * agent's session, so a changed agent replays (or, under `require`, refuses).
 */
export function continuationForRoutedAgent(
  continuation: HandoffContinuation | null,
  routedAgent: string,
): { continuation: HandoffContinuation | null; response: Response | null } {
  if (continuation === null || continuation.agent === routedAgent) {
    return { continuation, response: null };
  }
  const replanned: HandoffContinuation = {
    ...continuation,
    agent: routedAgent,
    agent_session_id: null,
    planned: "replay",
    reason: continuation.planned === "resume" ? "agent_changed" : continuation.reason,
  };
  if (replanned.resume === "require") {
    return { continuation: null, response: resumeUnsupportedResponse(replanned) };
  }
  return { continuation: replanned, response: null };
}
