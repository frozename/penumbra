import type { Services } from "@penumbra/core";

import {
  type IsolationRequirement,
  IsolationRequirementEventMetaSchema,
  type IsolationState,
  IsolationStateSchema,
  SandboxBlockedEventMetaSchema,
} from "@penumbra/api-contract";

import { json } from "./_helpers.js";

/**
 * #713: the isolation requirement and the isolation sub-state, both carried
 * entirely by the dispatch event stream.
 *
 * The requirement is dispatcher intent: follow-on hops and child tasks copy it
 * from the parent, and it can never be lowered (from a hop body, agent output,
 * or any principal) once the parent chain requires isolation. The handoffs
 * table has no column for it and gains no migration, so the creation-time
 * `dispatch.isolation_requirement` event is the carrier: it is written beside
 * the row, copied forward by each hop, and handed back to the claiming worker
 * on GET /handoffs/:id.
 */

export const ISOLATION_LOWERING_ERROR_CODE = "isolation_requirement_lowering";
export const ISOLATION_REQUIREMENT_EVENT_KIND = "dispatch.isolation_requirement" as const;

export interface IsolationRequirementResolution {
  requirement: IsolationRequirement | null;
  errorResponse: Response | null;
}

export function resolveIsolationRequirement(opts: {
  requested: IsolationRequirement | null | undefined;
  parentRequirement: IsolationRequirement | null;
  parentHandoffId?: string | null;
}): IsolationRequirementResolution {
  const parentRequirement = opts.parentRequirement;
  if (
    parentRequirement === "t1_required" &&
    opts.requested !== undefined &&
    opts.requested !== null &&
    opts.requested !== "t1_required"
  ) {
    return {
      requirement: null,
      errorResponse: json(
        {
          error: {
            code: ISOLATION_LOWERING_ERROR_CODE,
            message:
              "isolation_requirement cannot be lowered: the parent handoff requires t1_required isolation",
            parent_handoff_id: opts.parentHandoffId ?? null,
            parent_isolation_requirement: parentRequirement,
          },
        },
        400,
      ),
    };
  }
  return { requirement: opts.requested ?? parentRequirement ?? null, errorResponse: null };
}

function eventMeta(event: { meta_json: string | null } | null): Record<string, unknown> | null {
  const raw = event?.meta_json;
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The requirement recorded for a handoff at creation time, or null. */
export function isolationRequirementOf(
  services: Services,
  handoff_id: string,
): IsolationRequirement | null {
  const event = services.dispatchEventLog.latestByKind(
    handoff_id,
    ISOLATION_REQUIREMENT_EVENT_KIND,
  );
  const parsed = IsolationRequirementEventMetaSchema.safeParse(eventMeta(event));
  return parsed.success ? parsed.data.requirement : null;
}

/** Records a handoff's isolation requirement beside its row. No-op when unset. */
export function recordIsolationRequirement(
  services: Services,
  handoff_id: string,
  requirement: IsolationRequirement | null,
  ts: string,
): void {
  if (requirement === null) return;
  services.dispatchEventLog.record({
    handoff_id,
    source: "daemon",
    kind: ISOLATION_REQUIREMENT_EVENT_KIND,
    ts,
    meta: { requirement },
  });
}

/**
 * The additive sub-state reported beside `status`: derived from the newest
 * `sandbox.blocked` event a worker posted for the handoff, so nothing stale
 * outlives the event stream and no column tracks it.
 */
export function isolationStateOf(services: Services, handoff_id: string): IsolationState | null {
  const event = services.dispatchEventLog.latestByKind(handoff_id, "sandbox.blocked");
  const parsed = SandboxBlockedEventMetaSchema.safeParse(eventMeta(event));
  if (!parsed.success) return null;
  const state = IsolationStateSchema.safeParse(parsed.data.state);
  return state.success ? state.data : null;
}

export function resolveIsolationRequirementForServices(
  input: { isolation_requirement?: IsolationRequirement | null; parent_handoff_id?: string | null },
  services: Services,
): IsolationRequirementResolution {
  const parentHandoffId =
    typeof input.parent_handoff_id === "string" && input.parent_handoff_id !== ""
      ? input.parent_handoff_id
      : null;
  return resolveIsolationRequirement({
    requested: input.isolation_requirement,
    parentRequirement:
      parentHandoffId === null ? null : isolationRequirementOf(services, parentHandoffId),
    parentHandoffId,
  });
}
