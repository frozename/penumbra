import type { ProjectRefusal } from "@penumbra/api-contract";
import type { ProjectRegistry, Services } from "@penumbra/core";

import {
  composeProjectRegistry,
  isKnownNonGitProject,
} from "@penumbra/core/projects/composed-registry";

import { json } from "./_helpers.js";

// Non-git projects are not dispatchable yet (the setting that enables them
// does not exist), so every start entry point refuses them up front. This is
// unconditional: no registry state, env var or request field turns it off.
//
// POST /chains/start and POST /handoffs answer project_not_dispatchable with
// the registry's reason. The id stays known, so it is refused here rather than
// dropped by the unknown-project gate and run in the default checkout. Every
// other entry point is git-only in v1 and answers project_kind_unsupported.

type RegistryHolder = { projectRegistry?: ProjectRegistry };
type ProjectIds = string | null | undefined | readonly (string | null | undefined)[];

function refusal(body: ProjectRefusal): Response {
  return json(body, 409);
}

/** 409 project_not_dispatchable for a start or hop naming a non-git project. */
export function startProjectRefusal(
  services: RegistryHolder,
  projectId: string | null | undefined,
): Response | null {
  if (!projectId) return null;
  const verdict = composeProjectRegistry(services.projectRegistry).dispatchable(projectId);
  if (verdict === undefined || verdict.dispatchable) return null;
  return refusal({
    error: {
      code: "project_not_dispatchable",
      message: `project ${projectId} is not dispatchable (${verdict.reason})`,
      reason: verdict.reason,
      project_id: projectId,
    },
  });
}

/** 409 project_kind_unsupported when any named project is non-git. */
export function kindUnsupportedRefusal(
  services: RegistryHolder,
  projectIds: ProjectIds,
  entryPoint: string,
): Response | null {
  const ids = typeof projectIds === "string" ? [projectIds] : (projectIds ?? []);
  const projectId = ids.find((id) => isKnownNonGitProject(services.projectRegistry, id));
  if (!projectId) return null;
  return refusal({
    error: {
      code: "project_kind_unsupported",
      message: `${entryPoint} supports git projects only; project ${projectId} is not a git project`,
      project_id: projectId,
    },
  });
}

type ScopeResolution = { ok: true; project: string } | { ok: false; response: Response };

/** workflows/run: the cwd's project, or a project_id the run passes in its args. */
export function workflowRunKindRefusal<S extends ScopeResolution>(
  services: RegistryHolder,
  scope: S,
  args: Record<string, unknown>,
): S | { ok: false; response: Response } {
  if (!scope.ok) return scope;
  const argProject = typeof args["project_id"] === "string" ? args["project_id"] : null;
  const response = kindUnsupportedRefusal(services, [scope.project, argProject], "workflows/run");
  return response ? { ok: false, response } : scope;
}

/** The same refusal, keyed on the project a long-lived agent runs in. */
export function longLivedKindRefusal(
  services: Pick<Services, "db" | "projectRegistry">,
  agentId: string,
  entryPoint: string,
): Response | null {
  const row = services.db
    .query<
      { project_id: string | null },
      [string]
    >("SELECT project_id FROM long_lived_agents WHERE id = ?")
    .get(agentId);
  return kindUnsupportedRefusal(services, row?.project_id, entryPoint);
}

/** The same refusal, keyed on the project of an existing handoff. */
export function handoffKindRefusal(
  services: Pick<Services, "handoffReader" | "projectRegistry">,
  handoffId: string,
  entryPoint: string,
): Response | null {
  return kindUnsupportedRefusal(
    services,
    services.handoffReader.get(handoffId)?.project_id,
    entryPoint,
  );
}
