import {
  EmitCapExceeded,
  InvalidTaskStatus,
  LeaseConflict,
  LeaseInvalid,
  MissingReviewVerdict,
  OrchestrateAgentNotMaestroCapable,
  OrchestrateRecursionForbidden,
  OrchestrateRequiresAllowAgents,
  ReviewParentInvalidState,
  TaskNotFound,
  UnexpectedReviewVerdict,
} from "@penumbra/core";

import { json } from "./_helpers.js";

export function invalidInput(details: unknown): Response {
  return json({ error: "invalid_input", details }, 400);
}

export function mapTaskError(err: unknown): Response {
  if (err instanceof TaskNotFound) {
    return json({ error: "task_not_found", task_id: err.task_id }, 404);
  }
  if (
    err instanceof InvalidTaskStatus ||
    err instanceof LeaseInvalid ||
    err instanceof MissingReviewVerdict ||
    err instanceof UnexpectedReviewVerdict ||
    err instanceof ReviewParentInvalidState
  ) {
    return json({ error: err.name, message: err.message }, 409);
  }
  if (err instanceof LeaseConflict) {
    return json(
      { error: err.name, message: err.message, active_lease_id: err.active_lease_id ?? null },
      409,
    );
  }
  if (err instanceof EmitCapExceeded) {
    return json(
      {
        error: err.name,
        scope: err.scope,
        limit: err.limit,
        observed: err.observed,
      },
      429,
    );
  }
  if (err instanceof OrchestrateAgentNotMaestroCapable) {
    return json(
      {
        error: err.name,
        message: err.message,
        agent_name: err.agent_name,
        reason: err.reason,
      },
      422,
    );
  }
  if (
    err instanceof OrchestrateRequiresAllowAgents ||
    err instanceof OrchestrateRecursionForbidden
  ) {
    return json({ error: err.name, message: err.message }, 422);
  }
  throw err;
}
