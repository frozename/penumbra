import {
  INFERENCE_SCOPE_EVENT_KIND,
  type InferenceScope,
  InferenceScopeEventMetaSchema,
  InferenceScopeSchema,
} from "@penumbra/api-contract";
import { resolveSeatPricingKind, seatAllowsProject, type Services } from "@penumbra/core";

import { json } from "./_helpers.js";
import { ambientHandoffIdFromRequest } from "./isolation-requirement.js";

/**
 * The per-dispatch inference scope. A `local_only` dispatch, its hops and its
 * children route only to seats whose pricing_kind is `local`, on the first
 * route and on every re-pick. Like the isolation requirement, the handoffs
 * table has no column for it: the creation-time `dispatch.inference_scope`
 * event is the carrier, copied forward by every hop and child start, attached
 * to every handoff row the daemon serves, and never lowered.
 *
 * Every source of a scope (the request field, the parent handoff, the
 * conversation, the starter's ambient dispatch, and later a project registry
 * value) is combined with stricterInferenceScope, so the stricter one applies.
 */

export { INFERENCE_SCOPE_EVENT_KIND };
export const INFERENCE_SCOPE_LOWERING_ERROR_CODE = "inference_scope_lowering";
export const INFERENCE_SCOPE_REFUSED_ERROR_CODE = "inference_scope_refused";
export const NO_LOCAL_SEAT_ERROR_CODE = "no_local_seat";

/** Retention never prunes the scope stamps: they are durable dispatch intent. */
export const INFERENCE_SCOPE_NON_PRUNED_KINDS: readonly string[] = [INFERENCE_SCOPE_EVENT_KIND];

/** The stricter of two scopes: local_only wins, absent defers to the other side. */
export function stricterInferenceScope(
  a: InferenceScope | null | undefined,
  b: InferenceScope | null | undefined,
): InferenceScope | null {
  if (a === "local_only" || b === "local_only") return "local_only";
  return a ?? b ?? null;
}

type ScopeDb = Pick<Services, "db">;

const LOOKUP_CHUNK_SIZE = 400;

function parsedScope(metaJson: string | null): InferenceScope | null {
  if (metaJson === null) return null;
  try {
    const parsed = InferenceScopeEventMetaSchema.safeParse(JSON.parse(metaJson));
    return parsed.success ? parsed.data.scope : null;
  } catch {
    return null;
  }
}

/**
 * The recorded scope per id, strictest-wins. The daemon writes the event once,
 * at creation, and the POST route refuses the kind from every principal, so a
 * second event can only be a lowering attempt and must not dilute the value.
 */
export function inferenceScopesFor(
  services: ScopeDb,
  ids: readonly string[],
): Map<string, InferenceScope> {
  const out = new Map<string, InferenceScope>();
  for (let offset = 0; offset < ids.length; offset += LOOKUP_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + LOOKUP_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = services.db
      .query<{ handoff_id: string; meta_json: string | null }, string[]>(
        `SELECT handoff_id, meta_json FROM dispatch_events
          WHERE handoff_id IN (${placeholders}) AND kind = ?`,
      )
      .all(...chunk, INFERENCE_SCOPE_EVENT_KIND);
    for (const row of rows) {
      const scope = stricterInferenceScope(out.get(row.handoff_id), parsedScope(row.meta_json));
      if (scope !== null) out.set(row.handoff_id, scope);
    }
  }
  return out;
}

/** The scope recorded for a handoff (or task) id at creation, or null. */
export function inferenceScopeOf(services: ScopeDb, id: string): InferenceScope | null {
  return inferenceScopesFor(services, [id]).get(id) ?? null;
}

/** Records a local_only scope beside its row; unrestricted is the default and records nothing. */
export function recordInferenceScope(
  services: Pick<Services, "dispatchEventLog">,
  id: string,
  scope: InferenceScope | null,
  ts: string,
): void {
  if (scope !== "local_only") return;
  services.dispatchEventLog.record({
    handoff_id: id,
    source: "daemon",
    kind: INFERENCE_SCOPE_EVENT_KIND,
    ts,
    meta: { scope },
  });
}

/** The strictest scope recorded on any handoff of a conversation. */
export function conversationInferenceScope(
  services: ScopeDb,
  conversationId: string,
): InferenceScope | null {
  const ids = services.db
    .query<{ handoff_id: string }, [string]>(
      `SELECT handoff_id FROM handoffs WHERE conversation_id = ?`,
    )
    .all(conversationId)
    .map((row) => row.handoff_id);
  let scope: InferenceScope | null = null;
  for (const recorded of inferenceScopesFor(services, ids).values()) {
    scope = stricterInferenceScope(scope, recorded);
  }
  return scope;
}

/** The scope of the dispatch the caller declared it runs inside, if any. */
export function ambientInferenceScope(req: Request, services: ScopeDb): InferenceScope | null {
  const handoffId = ambientHandoffIdFromRequest(req);
  return handoffId === undefined ? null : inferenceScopeOf(services, handoffId);
}

export interface InferenceScopeResolution {
  scope: InferenceScope | null;
  response: Response | null;
}

export interface InheritedScope {
  scope: InferenceScope | null;
  /** The handoff the scope came from, reported on a lowering refusal. */
  handoffId?: string | null;
}

/**
 * The scope a new dispatch runs under: the request's value combined with
 * every inherited one, stricter applies. An explicit `unrestricted` under a
 * local_only inheritance is a lowering and is refused 400.
 */
export function resolveInferenceScope(
  requested: InferenceScope | null | undefined,
  inherited: readonly InheritedScope[],
): InferenceScopeResolution {
  const constraining = inherited.find((source) => source.scope === "local_only");
  if (requested === "unrestricted" && constraining !== undefined) {
    return {
      scope: null,
      response: json(
        {
          error: {
            code: INFERENCE_SCOPE_LOWERING_ERROR_CODE,
            message: "inference_scope cannot be lowered: the dispatch it continues is local_only",
            parent_handoff_id: constraining.handoffId ?? null,
            parent_inference_scope: "local_only",
          },
        },
        400,
      ),
    };
  }
  let scope: InferenceScope | null = requested ?? null;
  for (const source of inherited) scope = stricterInferenceScope(scope, source.scope);
  return { scope, response: null };
}

/** The sources a chain start or hop inherits from: parent, conversation, ambient dispatch. */
export function startInheritedScopes(
  services: ScopeDb,
  input: { parent_handoff_id?: string | null; conversation_id?: string | null },
  ambient: InferenceScope | null,
): InheritedScope[] {
  const parent =
    typeof input.parent_handoff_id === "string" && input.parent_handoff_id !== ""
      ? input.parent_handoff_id
      : null;
  return [
    { scope: parent === null ? null : inferenceScopeOf(services, parent), handoffId: parent },
    {
      scope:
        typeof input.conversation_id === "string"
          ? conversationInferenceScope(services, input.conversation_id)
          : null,
    },
    { scope: ambient },
  ];
}

/**
 * The raw chain-start body form of the ambient raise: a start made from
 * inside a local_only dispatch is local_only, and an explicit `unrestricted`
 * there is refused as a lowering of the ambient dispatch.
 */
export function raiseChainStartInferenceScopeForStarter(
  raw: unknown,
  req: Request,
  services: ScopeDb,
): { raw: unknown; response: Response | null } {
  const ambientId = ambientHandoffIdFromRequest(req) ?? null;
  const ambient = ambientId === null ? null : inferenceScopeOf(services, ambientId);
  if (ambient !== "local_only") return { raw, response: null };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { raw, response: null };
  }
  const input = raw as Record<string, unknown>;
  const parsed = InferenceScopeSchema.safeParse(input["inference_scope"]);
  const resolved = resolveInferenceScope(parsed.success ? parsed.data : undefined, [
    { scope: ambient, handoffId: ambientId },
  ]);
  if (resolved.response !== null) return { raw, response: resolved.response };
  return { raw: { ...input, inference_scope: "local_only" }, response: null };
}

/**
 * An in-process start made on a caller's behalf (an adhoc session, a
 * workflow's chain) runs under the caller's ambient dispatch: local_only is
 * raised onto it and nothing lowers it.
 */
export function withAmbientInferenceScope<T extends { inference_scope?: InferenceScope }>(
  input: T,
  ambient: InferenceScope | null,
): T {
  if (ambient !== "local_only" || input.inference_scope === "local_only") return input;
  return { ...input, inference_scope: "local_only" };
}

type SeatServices = Pick<Services, "agentchatConfig" | "agentRouting">;

/** True when the named seat is configured and its pricing_kind is local. */
export function isLocalSeat(services: SeatServices, name: string): boolean {
  const config = services.agentchatConfig;
  const seat =
    config?.agents?.find((candidate) => candidate.name === name) ??
    services.agentRouting?.agents.find((candidate) => candidate.name === name);
  if (seat === undefined) return false;
  return resolveSeatPricingKind(seat, config?.prefer_expiring_credit?.pools) === "local";
}

/**
 * A routing view of the services that holds only local seats: every selector
 * that reads its candidates from the seat config (the role router, the
 * classifier-decline and pressure-cap fallbacks) then picks among local seats
 * only. The registry is kept whole, so an exact non-local name is still known
 * and is refused as inference_scope_refused rather than unknown_agent.
 */
export function localSeatsOnly<T extends SeatServices>(services: T): T {
  const config = services.agentchatConfig;
  const routing = services.agentRouting;
  return {
    ...services,
    ...(config === undefined
      ? {}
      : {
          agentchatConfig: {
            ...config,
            agents: config.agents?.filter((seat) => isLocalSeat(services, seat.name)),
          },
        }),
    agentRouting:
      routing === null
        ? null
        : {
            ...routing,
            agents: routing.agents.filter((seat) => isLocalSeat(services, seat.name)),
          },
  };
}

export function inferenceScopeRefused(agent: string): Response {
  return json(
    {
      error: {
        code: INFERENCE_SCOPE_REFUSED_ERROR_CODE,
        message: `seat '${agent}' is not local; a local_only dispatch runs only on local seats`,
        agent,
      },
    },
    422,
  );
}

export function noLocalSeat(detail: { role?: string; reason: string }): Response {
  return json(
    {
      error: {
        code: NO_LOCAL_SEAT_ERROR_CODE,
        message: "no local seat is eligible for this local_only dispatch; nothing was routed",
        ...detail,
      },
    },
    503,
  );
}

type RoleServices = Pick<
  Services,
  "agentchatConfig" | "agentRegistry" | "agentRouting" | "taskRouterConfig"
>;

function stripAgentName(initialAgent: string): { name: string; forceExact: boolean } {
  const name = initialAgent.startsWith("@") ? initialAgent.slice(1) : initialAgent;
  return name.startsWith("agent:")
    ? { name: name.slice("agent:".length), forceExact: true }
    : { name, forceExact: false };
}

function isRoleName(services: RoleServices, name: string): boolean {
  const routing = services.agentRouting;
  if (routing === null) return false;
  if (routing.agents.some((seat) => seat.roles.includes(name))) return true;
  return services.taskRouterConfig?.mode === "auto" && Object.hasOwn(routing.default_roles, name);
}

function localRoleHolders(services: RoleServices, role: string, projectId: string | null): number {
  const routing = services.agentRouting;
  if (routing === null) return 0;
  const explore = services.taskRouterConfig?.mode === "auto";
  return routing.agents.filter(
    (seat) =>
      (explore || seat.roles.includes(role)) &&
      (services.agentRegistry === null || services.agentRegistry.includes(seat.name)) &&
      seatAllowsProject(seat.allowed_project_ids, projectId ?? undefined) &&
      isLocalSeat(services, seat.name),
  ).length;
}

/**
 * The admission check of a local_only start or hop, before any routing: an
 * exact seat must be local (else 422), and a role must have at least one
 * eligible local holder (else 503 no_local_seat). A name that is neither a
 * known seat nor a role is left to the unknown-agent check. `role` undefined
 * infers a role from the name as chain start does; null means the name is exact.
 */
export function localOnlyTargetRefusal(
  services: RoleServices,
  target: { initialAgent: string; role?: string | null; projectId: string | null },
): Response | null {
  const { name, forceExact } = stripAgentName(target.initialAgent);
  const inferred = !forceExact && isRoleName(services, name) ? name : null;
  const role = target.role === undefined ? inferred : target.role;
  if (role !== null) {
    return localRoleHolders(services, role, target.projectId) > 0
      ? null
      : noLocalSeat({ role, reason: "no_local_role_holder" });
  }
  const known =
    services.agentRegistry?.includes(name) === true ||
    services.agentchatConfig?.agents?.some((seat) => seat.name === name) === true;
  if (!known) return null;
  return isLocalSeat(services, name) ? null : inferenceScopeRefused(name);
}

/** The caller's ambient scope for a start pinned to one seat: local_only refuses a non-local seat. */
export function exactSeatAmbientInferenceScope(
  req: Request,
  services: ScopeDb & SeatServices,
  agent: string,
): InferenceScopeResolution {
  const scope = ambientInferenceScope(req, services);
  if (scope === "local_only" && !isLocalSeat(services, agent)) {
    return { scope: null, response: inferenceScopeRefused(agent) };
  }
  return { scope, response: null };
}

/** Defence in depth after routing: a local_only dispatch never lands on a non-local seat. */
export function routedSeatScopeRefusal(
  services: SeatServices,
  scope: InferenceScope | null,
  routedAgent: string,
): Response | null {
  if (scope !== "local_only" || isLocalSeat(services, routedAgent)) return null;
  return noLocalSeat({ reason: "routed_seat_not_local" });
}

export interface InferenceScopeFields {
  inference_scope?: InferenceScope;
}

/** Completes handoff rows with the recorded scope, one batched lookup per page. */
export function attachInferenceScope<T extends { handoff_id: string }>(
  services: ScopeDb,
  rows: readonly T[],
): (T & InferenceScopeFields)[] {
  const scopes = inferenceScopesFor(services, [...new Set(rows.map((row) => row.handoff_id))]);
  return rows.map((row) => {
    const scope = scopes.get(row.handoff_id);
    return scope === undefined ? row : { ...row, inference_scope: scope };
  });
}

export function attachInferenceScopeToRow<T extends { handoff_id: string }>(
  services: ScopeDb,
  row: T,
): T & InferenceScopeFields {
  const scope = inferenceScopeOf(services, row.handoff_id);
  return scope === null ? row : { ...row, inference_scope: scope };
}

/**
 * The chain start's resolved scope, written back onto the input so every
 * later step (the fallbacks, the seat gate, the persisted event) reads one
 * value. A local_only start is admitted only when its target can run locally.
 */
export function chainStartInferenceScope(
  input: {
    inference_scope?: InferenceScope;
    initial_agent: string;
    project_id?: string | null;
    parent_handoff_id?: string | null;
    conversation_id?: string | null;
  },
  services: ScopeDb & RoleServices,
): InferenceScopeResolution {
  const resolved = resolveInferenceScope(
    input.inference_scope,
    startInheritedScopes(services, input, null),
  );
  if (resolved.response !== null || resolved.scope !== "local_only") return resolved;
  input.inference_scope = "local_only";
  const refusal = localOnlyTargetRefusal(services, {
    initialAgent: input.initial_agent,
    projectId: input.project_id ?? null,
  });
  return refusal === null ? resolved : { scope: null, response: refusal };
}

/** A chain hop's scope: inherited from its parent, conversation and ambient dispatch. */
export function hopInferenceScope(
  req: Request,
  data: {
    inference_scope?: InferenceScope | null;
    to: string;
    to_role?: string | null;
    project_id?: string | null;
    parent_handoff_id?: string | null;
    conversation_id: string;
  },
  services: ScopeDb & RoleServices,
): InferenceScopeResolution {
  const resolved = resolveInferenceScope(
    data.inference_scope,
    startInheritedScopes(services, data, ambientInferenceScope(req, services)),
  );
  if (resolved.response !== null || resolved.scope !== "local_only") return resolved;
  const refusal = localOnlyTargetRefusal(services, {
    initialAgent: data.to,
    role: data.to_role ?? null,
    projectId: data.project_id ?? null,
  });
  return refusal === null ? resolved : { scope: null, response: refusal };
}

/**
 * The scope of a task filing or a review request: the body's value, the
 * caller's ambient dispatch and the record it continues (the parent task, or
 * the implementer handoff under review), stricter applies.
 */
export function requestInferenceScope(
  req: Request,
  requested: InferenceScope | undefined,
  continuesId: string | undefined,
  services: ScopeDb,
): InferenceScopeResolution {
  const ambientId = ambientHandoffIdFromRequest(req) ?? null;
  return resolveInferenceScope(requested, [
    { scope: ambientInferenceScope(req, services), handoffId: ambientId },
    {
      scope: continuesId === undefined ? null : inferenceScopeOf(services, continuesId),
      handoffId: continuesId ?? null,
    },
  ]);
}
