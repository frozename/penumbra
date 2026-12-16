import type { IsolationRequirement } from "@penumbra/api-contract";
import type { HandoffRow, Services } from "@penumbra/core";

import { json } from "./_helpers.js";

/**
 * #713: resolving the isolation requirement for a dispatch. The requirement is
 * dispatcher intent: follow-on hops and child tasks copy it from the parent
 * row, and it can never be lowered (from a hop body, agent output, or any
 * principal) once the parent chain requires isolation.
 */

export const ISOLATION_LOWERING_ERROR_CODE = "isolation_requirement_lowering";

export interface IsolationRequirementResolution {
  requirement: IsolationRequirement | null;
  errorResponse: Response | null;
}

export function resolveIsolationRequirement(opts: {
  requested: IsolationRequirement | null | undefined;
  parent: HandoffRow | null;
}): IsolationRequirementResolution {
  const parentRequirement = opts.parent?.isolation_requirement ?? null;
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
            parent_handoff_id: opts.parent?.handoff_id ?? null,
            parent_isolation_requirement: parentRequirement,
          },
        },
        400,
      ),
    };
  }
  return { requirement: opts.requested ?? parentRequirement ?? null, errorResponse: null };
}

export function lookupParentHandoff(
  parentHandoffId: string | null | undefined,
  services: Services,
): HandoffRow | null {
  if (typeof parentHandoffId !== "string" || parentHandoffId === "") return null;
  return services.handoffReader.get(parentHandoffId);
}

export function resolveIsolationRequirementForServices(
  input: { isolation_requirement?: IsolationRequirement | null; parent_handoff_id?: string | null },
  services: Services,
): IsolationRequirementResolution {
  return resolveIsolationRequirement({
    requested: input.isolation_requirement,
    parent: lookupParentHandoff(input.parent_handoff_id, services),
  });
}
