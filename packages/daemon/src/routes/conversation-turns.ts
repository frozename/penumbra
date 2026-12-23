import type { HandoffRow, HandoffStatus, Services } from "@penumbra/core";
import type { StartIdempotencyClaim } from "@penumbra/core/idempotency";

import {
  ConversationTurnRequestSchema,
  type HandoffContinuation,
  TaskClassSchema,
} from "@penumbra/api-contract";

import { getPrincipal } from "../auth.js";
import { json } from "./_helpers.js";
import { probeBranch } from "./chains-branch-precheck.js";
import { chainStartFromInput } from "./chains.js";
import {
  continuationsFor,
  planContinuation,
  priorAgentSession,
  resumeUnsupportedResponse,
} from "./conversation-continuation.js";
import {
  isolationRequirementOf,
  raiseChainStartRequirementForStarter,
} from "./isolation-requirement.js";
import { readStartAttribution, withAcceptedAttribution } from "./start-attribution.js";
import { startIdempotently } from "./start-idempotency.js";

/**
 * WP-016 POST /conversations/:id/turns (PENUMBRA_CHAIN_CONTINUE_ENABLED): a
 * follow-up turn on a conversation whose handoffs are all terminal. The turn
 * is a chain start built from the conversation's latest handoff (same agent,
 * project, trust, task type and worktree lineage), plus a continuation plan
 * that tells the claiming worker whether to resume the prior agent session or
 * replay the earlier turns into a fresh one.
 */

const ACTIVE_STATUSES: HandoffStatus[] = ["pending", "approved", "redirected", "dispatched"];

function errorResponse(status: number, code: string, message: string, extra = {}): Response {
  return json({ error: { code, message, ...extra } }, status);
}

function asFlag(value: unknown): boolean | undefined {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return undefined;
}

// Ties on ts (one clock tick) fall back to insertion order.
function latestHandoff(services: Services, conversation_id: string): HandoffRow | null {
  const row = services.db
    .query<
      { handoff_id: string },
      [string]
    >("SELECT handoff_id FROM handoffs WHERE conversation_id = ? ORDER BY ts DESC, rowid DESC LIMIT 1")
    .get(conversation_id);
  return row === null ? null : services.handoffReader.get(row.handoff_id);
}

function latestTaskClass(services: Services, conversation_id: string): string | undefined {
  const row = services.db
    .query<{ task_class: string }, [string]>(
      `SELECT l.task_class FROM lane_ledger l
         JOIN handoffs h ON h.handoff_id = l.implementer_handoff
         WHERE h.conversation_id = ?
         ORDER BY l.ts_opened DESC LIMIT 1`,
    )
    .get(conversation_id);
  const parsed = TaskClassSchema.safeParse(row?.task_class);
  return parsed.success ? parsed.data : undefined;
}

// dispatch_land and worktree-gc delete a branch only once its commits are in
// the base, so after either the default base already holds the prior work.
function priorBranchLanded(services: Services, prior: HandoffRow, branch: string): boolean {
  const landed = services.db
    .query<{ found: number }, [string, string, string]>(
      `SELECT 1 AS found FROM t0_events
         WHERE event_type = 'dispatch.landed' AND session_id = ?
           AND (json_extract(payload_json, '$.handoff_id') = ?
             OR json_extract(payload_json, '$.branch') = ?)
         LIMIT 1`,
    )
    .get(prior.conversation_id, prior.handoff_id, branch);
  if (landed !== null) return true;
  const reaped = services.db
    .query<{ found: number }, [string]>(
      `SELECT 1 AS found FROM dispatch_events
         WHERE handoff_id = ? AND kind = 'worktree.gc' AND source = 'daemon'
           AND json_extract(meta_json, '$.land_status') = 'landed'
         LIMIT 1`,
    )
    .get(prior.handoff_id);
  return reaped !== null;
}

/**
 * The branch the new worktree is cut from: the prior turn's, while it exists.
 * A missing branch falls back to the project's default base only when that
 * base holds the prior work (the branch landed) or there was none (the prior
 * turn never started); otherwise the conversation's work is gone and the turn
 * is refused.
 */
async function branchBaseFor(
  services: Services,
  prior: HandoffRow,
): Promise<string | null | Response> {
  const branch = prior.branch_name ?? null;
  if (asFlag(prior.use_worktree) === false || branch === null) return null;
  const repoRoot =
    prior.project_id === null
      ? services.worktreeManager.mainRepoDir
      : services.worktreeManager.projectRootFor(prior.project_id);
  if ((await probeBranch(repoRoot, branch)) !== "absent") return branch;
  const started = (prior.last_dispatch_started_at ?? null) !== null;
  if (!started || priorBranchLanded(services, prior, branch)) return null;
  return errorResponse(
    409,
    "prior_branch_missing",
    "the prior turn's branch is gone and its work never landed; start a new chain in the conversation to continue without it",
    { continues_handoff_id: prior.handoff_id, branch_name: branch },
  );
}

function priorRefusal(services: Services, conversation_id: string): Response | HandoffRow {
  const prior = latestHandoff(services, conversation_id);
  if (prior === null) {
    return errorResponse(404, "not_found", "the conversation has no handoffs");
  }
  const active = services.handoffReader.listByStatus({
    statuses: ACTIVE_STATUSES,
    conversation_id,
  });
  if (active.length > 0) {
    return errorResponse(
      409,
      "conversation_active",
      "the conversation still has a handoff in flight; steer it or wait for it to finish",
      { active_handoff_id: active[0]?.handoff_id ?? null },
    );
  }
  if (prior.dispatch_kind !== null && prior.dispatch_kind !== undefined) {
    return errorResponse(
      409,
      "conversation_not_continuable",
      `a ${prior.dispatch_kind} conversation cannot take a follow-up turn`,
      { dispatch_kind: prior.dispatch_kind },
    );
  }
  return prior;
}

function chainStartBody(
  services: Services,
  prior: HandoffRow,
  message: string,
  branchBase: string | null,
): Record<string, unknown> {
  const requirement = isolationRequirementOf(services, prior.handoff_id);
  const taskClass = latestTaskClass(services, prior.conversation_id);
  const fields: Record<string, unknown> = {
    initial_agent: prior.to_agent,
    message,
    conversation_id: prior.conversation_id,
    project_id: prior.project_id,
    trust_mode: prior.chain_trust_mode ?? undefined,
    task_type: prior.chain_task_type ?? undefined,
    max_hops: prior.chain_max_hops ?? undefined,
    use_worktree: asFlag(prior.use_worktree),
    isolated_install: asFlag(prior.isolated_install),
    open_pr_on_review: asFlag(prior.open_pr_on_review),
    permission_profile: prior.permission_profile ?? undefined,
    caller_cwd: prior.caller_cwd ?? undefined,
    branch_base: branchBase ?? undefined,
    task_class: taskClass,
    isolation_requirement: requirement ?? undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function turnSummary(continuation: HandoffContinuation, branchBase: string | null): object {
  return {
    continues_handoff_id: continuation.continues_handoff_id,
    resume: continuation.resume,
    planned: continuation.planned,
    agent_session_id: continuation.agent_session_id,
    reason: continuation.reason,
    branch_base: branchBase,
  };
}

async function startTurn(
  req: Request,
  conversation_id: string,
  raw: unknown,
  services: Services,
  idempotency: StartIdempotencyClaim | null,
): Promise<Response> {
  const attribution = readStartAttribution(req, raw, services);
  if (!attribution.ok) return attribution.response;
  const parsed = ConversationTurnRequestSchema.safeParse(
    withAcceptedAttribution(raw, attribution.attribution),
  );
  if (!parsed.success) {
    return errorResponse(400, "validation_error", "body failed schema validation", {
      field_errors: parsed.error.issues.map((i) => ({
        path: i.path.map(String),
        message: i.message,
      })),
    });
  }
  const prior = priorRefusal(services, conversation_id);
  if (prior instanceof Response) return prior;
  const plan = planContinuation({
    prior,
    resume: parsed.data.resume,
    session: parsed.data.resume === "never" ? null : priorAgentSession(services, prior),
  });
  if (plan.resume === "require" && plan.planned !== "resume") {
    return resumeUnsupportedResponse(plan);
  }
  const branchBase = await branchBaseFor(services, prior);
  if (branchBase instanceof Response) return branchBase;
  const body = chainStartBody(services, prior, parsed.data.message, branchBase);
  const accepted = withAcceptedAttribution(body, parsed.data.attribution ?? null);
  const response = await chainStartFromInput(
    raiseChainStartRequirementForStarter(accepted, req, services),
    services,
    { applyMaestroBudgetGate: true, requireActiveWorker: true, idempotency, continuation: plan },
  );
  if (!response.ok) return response;
  const started = (await response.json()) as Record<string, unknown>;
  const handoffId = typeof started.handoff_id === "string" ? started.handoff_id : "";
  const recorded = continuationsFor(services, [handoffId]).get(handoffId) ?? plan;
  return json({ ...started, continuation: turnSummary(recorded, branchBase) }, 201);
}

// One turn at a time per conversation in this daemon, so two concurrent
// follow-ups cannot both pass the in-flight check.
const turnQueues = new WeakMap<object, Map<string, Promise<void>>>();

async function oneTurnAtATime<T>(scope: object, key: string, run: () => Promise<T>): Promise<T> {
  let queues = turnQueues.get(scope);
  if (queues === undefined) {
    queues = new Map();
    turnQueues.set(scope, queues);
  }
  const current = (queues.get(key) ?? Promise.resolve()).then(run);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, settled);
  try {
    return await current;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

export async function conversationTurnsRoute(
  req: Request,
  conversation_id: string,
  services: Services,
): Promise<Response> {
  if (!services.settings.chainContinue) return new Response("not found", { status: 404 });
  if (getPrincipal(req)?.kind === "worker") {
    return errorResponse(
      403,
      "shared_token_required",
      "follow-up turns are started by the operator, not by a worker credential",
    );
  }
  const raw = await readJson(req);
  if (raw === null) {
    return errorResponse(400, "invalid_json", "request body was not valid JSON");
  }
  // The key namespace is shared by every conversation, so the hash covers the
  // conversation as well as the body.
  const hashed = { conversation_id, body: raw };
  return await oneTurnAtATime(services.db, conversation_id, () =>
    startIdempotently(req, services, "conversations.turns", hashed, (claim) =>
      startTurn(req, conversation_id, raw, services, claim),
    ),
  );
}
