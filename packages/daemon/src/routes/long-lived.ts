import type { Services } from "@penumbra/core";

import {
  handleLongLivedApproveAction,
  handleLongLivedAudit,
  handleLongLivedInjectGoal,
  handleLongLivedPause,
  handleLongLivedPendingActions,
  handleLongLivedRejectAction,
  handleLongLivedResume,
  handleLongLivedRetire,
  handleLongLivedStateGet,
  handleLongLivedStateSet,
  handleLongLivedTicks,
} from "@penumbra/mcp";
import { ZodError } from "zod";

import { reconcileOrphanTickRows } from "../long-lived/tick-gate.js";
import { json } from "./_helpers.js";
import { SSE_HEADERS } from "./_sse.js";
import { ambientStarterRequirement } from "./isolation-requirement.js";
import { longLivedKindRefusal } from "./non-git-start-guard.js";
interface LongLivedAgentListRow {
  id: string;
  display_name: string;
  status: string;
  schedule_cron: string | null;
  last_tick_started_at: number | null;
  last_tick_completed_at: number | null;
  last_tick_outcome: string | null;
  last_intent_summary: string | null;
  consecutive_failures: number;
  circuit_breaker_threshold: number;
  retired_at: number | null;
  subscriptions_json: string | null;
  mcp_allowlist_json: string;
  approval_required_globs_json: string;
  cooldown_overrides_json: string;
  working_memory_json: string;
}

interface LongLivedAgentRow extends LongLivedAgentListRow {
  degraded_reason: string | null;
  bounds_wall_clock_ms: number | null;
  bounds_cost_cents: number | null;
  bounds_max_sub_dispatches: number | null;
  standing_brief: string;
  created_at: number;
  updated_at: number;
}

interface LongLivedTickRow {
  id: string;
  agent_id: string;
  chain_id: string | null;
  trigger_kind: string;
  trigger_payload_json: string | null;
  intent_summary: string | null;
  started_at: number;
  completed_at: number | null;
  outcome: string | null;
  cost_cents: number | null;
  error_summary: string | null;
  working_memory_diff_json: string | null;
}

interface LongLivedActionRow {
  id: string;
  agent_id: string;
  tick_id: string;
  action_kind: string;
  action_target: string;
  payload_json: string;
  rationale: string | null;
  status: string;
  expires_at: number;
  decided_by: string | null;
  decided_at: number | null;
  executed_in_tick_id: string | null;
  created_at: number;
}

interface LongLivedAuditRow {
  id: number;
  agent_id: string;
  tick_id: string | null;
  pending_action_id: string | null;
  action_kind: string;
  action_target: string;
  decision: string;
  reason: string | null;
  created_at: number;
}

type ErrorCode = string;
type ErrorDetails = Record<string, unknown>;

function errorBody(
  code: ErrorCode,
  details?: ErrorDetails,
): { error: { code: ErrorCode } & ErrorDetails } {
  return { error: { code, ...(details ?? {}) } };
}

/**
 * #713: a tick's chain start runs on the long-lived reactor's queue, long
 * after this request is gone, and scheduled ticks have no starter to inherit
 * from at all — the ambient requirement cannot be threaded through. Fail
 * closed at the request boundary instead: a caller inside a t1_required
 * dispatch may not fire a tick that would spawn an unconstrained chain.
 */
export function ambientIsolationTickRefusal(req: Request, services: Services): Response | null {
  if (ambientStarterRequirement(req, services) !== "t1_required") return null;
  return json(
    errorBody("ambient_isolation_required", {
      message:
        "long-lived ticks cannot be triggered from inside a t1_required dispatch: the tick chain start would be unconstrained",
    }),
    409,
  );
}

function classifyErrorStatus(code: string, fallback: number): number {
  if (code === "agent_retired") return 410;
  if (code === "not_found" || code === "agent_not_found") return 404;
  if (
    code === "not_active" ||
    code === "not_pending" ||
    code === "invalid_long_lived_status_transition"
  ) {
    return 409;
  }
  return fallback;
}

function errorJson(error: unknown, fallbackStatus = 500): Response {
  if (error instanceof ZodError) {
    return json(errorBody("validation_error", { issues: error.issues }), 400);
  }
  if (error instanceof Error) {
    const code = error.message;
    return json(errorBody(code), classifyErrorStatus(code, fallbackStatus));
  }
  return json(errorBody(String(error)), fallbackStatus);
}

const MANUAL_TICK_RATE_LIMIT_MS = 1_000;
const manualTickLastByDb = new WeakMap<object, Map<string, number>>();

function checkAndRecordManualTickWindow(db: object, agentId: string, nowMs: number): number | null {
  let byAgent = manualTickLastByDb.get(db);
  if (!byAgent) {
    byAgent = new Map<string, number>();
    manualTickLastByDb.set(db, byAgent);
  }
  const lastMs = byAgent.get(agentId);
  if (lastMs !== undefined) {
    const elapsedMs = nowMs - lastMs;
    if (elapsedMs < MANUAL_TICK_RATE_LIMIT_MS) return MANUAL_TICK_RATE_LIMIT_MS - elapsedMs;
  }
  byAgent.set(agentId, nowMs);
  return null;
}

function parseJson(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

export function longLivedListRoute(_req: Request, services: Services): Response {
  const agents = services.db
    .query<LongLivedAgentListRow, []>(
      `SELECT id, display_name, status, schedule_cron,
            last_tick_started_at, last_tick_completed_at, last_tick_outcome, last_intent_summary,
            consecutive_failures, circuit_breaker_threshold, retired_at,
            subscriptions_json, mcp_allowlist_json, approval_required_globs_json, cooldown_overrides_json,
            working_memory_json
     FROM long_lived_agents
     ORDER BY id`,
    )
    .all()
    .map((row) => ({
      ...row,
      subscriptions: parseJson(row.subscriptions_json),
      mcp_allowlist: parseJson(row.mcp_allowlist_json) ?? [],
      approval_required_globs: parseJson(row.approval_required_globs_json) ?? [],
      cooldown_overrides: parseJson(row.cooldown_overrides_json) ?? {},
      working_memory: parseJson(row.working_memory_json),
    }));
  return json({ agents });
}

export function longLivedGetRoute(_req: Request, id: string, services: Services): Response {
  const agent = services.db
    .query<LongLivedAgentRow, [string]>(
      `SELECT id, display_name, status, degraded_reason, consecutive_failures, circuit_breaker_threshold,
            schedule_cron, subscriptions_json, mcp_allowlist_json, approval_required_globs_json,
            cooldown_overrides_json, bounds_wall_clock_ms, bounds_cost_cents, bounds_max_sub_dispatches,
            working_memory_json, standing_brief, last_tick_started_at, last_tick_completed_at,
            last_tick_outcome, last_intent_summary, created_at, updated_at, retired_at
     FROM long_lived_agents
     WHERE id = ?
     LIMIT 1`,
    )
    .get(id);
  if (!agent) return json(errorBody("not_found"), 404);

  const recentTicks = services.db
    .query<LongLivedTickRow, [string]>(
      `SELECT id, agent_id, chain_id, trigger_kind, trigger_payload_json, intent_summary, started_at,
            completed_at, outcome, cost_cents, error_summary, working_memory_diff_json
     FROM long_lived_ticks
     WHERE agent_id = ?
     ORDER BY started_at DESC
     LIMIT 20`,
    )
    .all(id)
    .map((row) => ({
      ...row,
      trigger_payload: parseJson(row.trigger_payload_json),
      working_memory_diff: parseJson(row.working_memory_diff_json),
    }));

  const pendingActions = services.db
    .query<LongLivedActionRow, [string]>(
      `SELECT id, agent_id, tick_id, action_kind, action_target, payload_json, rationale,
            status, expires_at, decided_by, decided_at, executed_in_tick_id, created_at
     FROM long_lived_pending_actions
     WHERE agent_id = ?
     ORDER BY created_at DESC`,
    )
    .all(id)
    .map((row) => ({
      ...row,
      payload: parseJson(row.payload_json),
    }));

  const recentAudit = services.db
    .query<LongLivedAuditRow, [string]>(
      `SELECT id, agent_id, tick_id, pending_action_id, action_kind, action_target, decision, reason, created_at
     FROM long_lived_action_audit
     WHERE agent_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 50`,
    )
    .all(id);

  return json({
    agent: {
      ...agent,
      subscriptions: parseJson(agent.subscriptions_json),
      mcp_allowlist: parseJson(agent.mcp_allowlist_json) ?? [],
      approval_required_globs: parseJson(agent.approval_required_globs_json) ?? [],
      cooldown_overrides: parseJson(agent.cooldown_overrides_json) ?? {},
      working_memory: parseJson(agent.working_memory_json),
    },
    recent_ticks: recentTicks,
    pending_actions: pendingActions,
    recent_audit: recentAudit,
  });
}

export function longLivedStreamRoute(_req: Request, _id: string, _services: Services): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode(": ok\n\n"));
      controller.close();
    },
  });
  return new Response(stream, {
    headers: SSE_HEADERS,
  });
}

// #713: pause and retire are deliberately NOT refused under a t1_required
// ambient dispatch — they only ever stop work, so they cannot start an
// unconstrained chain the way tick, inject-goal, approve, resume or a
// working_memory write can.
export function longLivedPauseRoute(_req: Request, id: string, services: Services): Response {
  try {
    return json(handleLongLivedPause(services.db, { id }));
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedResumeRoute(req: Request, id: string, services: Services): Response {
  try {
    // Resume re-arms the cron of a paused agent, so the next scheduled tick
    // runs the same unconstrained chain the tick refusal exists to block.
    const refusal = ambientIsolationTickRefusal(req, services);
    if (refusal) return refusal;
    return json(handleLongLivedResume(services.db, { id }));
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedRetireRoute(_req: Request, id: string, services: Services): Response {
  try {
    return json(handleLongLivedRetire(services.db, { id }));
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedTickRoute(req: Request, id: string, services: Services): Response {
  try {
    const refusal =
      ambientIsolationTickRefusal(req, services) ??
      longLivedKindRefusal(services, id, "long-lived ticks");
    if (refusal) return refusal;
    const row = services.db
      .query<{ status: string }, [string]>("SELECT status FROM long_lived_agents WHERE id = ?")
      .get(id);
    if (!row) return json(errorBody("not_found"), 404);
    if (row.status !== "active") return json(errorBody("not_active", { status: row.status }), 409);
    if (!services.longLivedReactor) return json(errorBody("reactor_unavailable"), 503);
    const retryAfterMs = checkAndRecordManualTickWindow(services.db, id, Date.now());
    if (retryAfterMs !== null) {
      return json(errorBody("rate_limited", { retry_after_ms: retryAfterMs }), 429);
    }
    return json(services.longLivedReactor.manualTick(id));
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedReconcileOrphansRoute(_req: Request, services: Services): Response {
  try {
    return json({ reconciled: reconcileOrphanTickRows(services.db, services.clock().getTime()) });
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedStateGetRoute(_req: Request, id: string, services: Services): Response {
  try {
    return json(handleLongLivedStateGet(services.db, { id }));
  } catch (error) {
    if (error instanceof ZodError) {
      return json(errorBody("corrupt_working_memory", { issues: error.issues }), 500);
    }
    return errorJson(error);
  }
}

export async function longLivedStateSetRoute(
  req: Request,
  id: string,
  services: Services,
): Promise<Response> {
  try {
    const body = (await req.json()) as Record<string, unknown>;
    // #713: a working_memory write can plant pending_goals that the next
    // scheduled tick renders into its prompt and runs unconstrained, so it
    // carries the same risk as inject-goal under a t1_required dispatch.
    const partial = body["partial"];
    const touchesWorkingMemory =
      typeof partial === "object" && partial !== null && "working_memory" in partial;
    if (touchesWorkingMemory) {
      const refusal = ambientIsolationTickRefusal(req, services);
      if (refusal) return refusal;
    }
    return json(handleLongLivedStateSet(services.db, { id, ...body }));
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedPendingActionsRoute(
  req: Request,
  id: string,
  services: Services,
): Response {
  try {
    const url = new URL(req.url);
    return json(
      handleLongLivedPendingActions(services.db, {
        id,
        status: url.searchParams.get("status"),
      }),
    );
  } catch (error) {
    return errorJson(error);
  }
}

export async function longLivedApproveActionRoute(
  req: Request,
  actionId: string,
  services: Services,
): Promise<Response> {
  try {
    // Approving a pending action fires an injected-goal tick, so it carries
    // the same unconstrained-chain risk as the tick and inject routes.
    const refusal = ambientIsolationTickRefusal(req, services);
    if (refusal) return refusal;
    const action = services.db
      .query<
        { agent_id: string },
        [string]
      >("SELECT agent_id FROM long_lived_pending_actions WHERE id = ?")
      .get(actionId);
    if (!action) return json(errorBody("not_found"), 404);

    const body = (await req.json().catch(() => null)) as { decided_by?: unknown } | null;
    const decidedBy =
      typeof body?.decided_by === "string" && body.decided_by.length > 0 ? body.decided_by : "user";
    const injectedGoalTick = services.longLivedReactor
      ? (services.longLivedReactor as { injectedGoalTick?: (agentId: string) => unknown })
          .injectedGoalTick
      : undefined;
    const response = handleLongLivedApproveAction(
      services.db,
      {
        emit: (event): void => {
          services.handoffEvents.emit({
            event: event.type,
            payload: event.payload,
            agent_id: event.agent_id,
          } as unknown as never);
        },
        now: (): number => services.clock().getTime(),
      },
      { action_id: actionId, decided_by: decidedBy },
    );
    injectedGoalTick?.(action.agent_id);
    return json(response);
  } catch (error) {
    return errorJson(error);
  }
}

export async function longLivedRejectActionRoute(
  req: Request,
  actionId: string,
  services: Services,
): Promise<Response> {
  try {
    const body = (await req.json().catch(() => null)) as {
      reason?: unknown;
      decided_by?: unknown;
    } | null;
    const decidedBy =
      typeof body?.decided_by === "string" && body.decided_by.length > 0 ? body.decided_by : "user";
    return json(
      handleLongLivedRejectAction(
        services.db,
        {
          emit: (): void => undefined,
          now: (): number => services.clock().getTime(),
        },
        {
          action_id: actionId,
          reason:
            typeof body?.reason === "string" && body.reason.length > 0 ? body.reason : undefined,
          decided_by: decidedBy,
        },
      ),
    );
  } catch (error) {
    return errorJson(error);
  }
}

export async function longLivedInjectGoalRoute(
  req: Request,
  id: string,
  services: Services,
): Promise<Response> {
  try {
    const refusal =
      ambientIsolationTickRefusal(req, services) ??
      longLivedKindRefusal(services, id, "goal injection");
    if (refusal) return refusal;
    const injectedGoalTick = services.longLivedReactor
      ? (services.longLivedReactor as { injectedGoalTick?: (agentId: string) => unknown })
          .injectedGoalTick
      : undefined;
    const body = (await req.json()) as Record<string, unknown>;
    const rawGoal = body.goal;
    const goal = typeof rawGoal === "string" ? rawGoal : "";
    return json(
      handleLongLivedInjectGoal(
        services.db,
        {
          fireTick: ({ agent_id }): void => {
            injectedGoalTick?.(agent_id);
          },
          now: (): number => services.clock().getTime(),
        },
        { id, goal },
      ),
    );
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedAuditRoute(req: Request, id: string, services: Services): Response {
  try {
    const url = new URL(req.url);
    const since = url.searchParams.get("since");
    const limit = url.searchParams.get("limit");
    return json(
      handleLongLivedAudit(services.db, {
        id,
        since: since === null ? undefined : Number(since),
        limit: limit === null ? undefined : Number(limit),
      }),
    );
  } catch (error) {
    return errorJson(error);
  }
}

export function longLivedTicksRoute(req: Request, id: string, services: Services): Response {
  try {
    const url = new URL(req.url);
    const since = url.searchParams.get("since");
    const limit = url.searchParams.get("limit");
    return json(
      handleLongLivedTicks(services.db, {
        id,
        since: since === null ? undefined : Number(since),
        limit: limit === null ? undefined : Number(limit),
      }),
    );
  } catch (error) {
    return errorJson(error);
  }
}
