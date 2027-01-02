import type { ProjectRefusal } from "@penumbra/api-contract";
import type { ProjectRegistry } from "@penumbra/core";

import { isNonGit } from "@penumbra/core/projects/kind";

import { json } from "./_helpers.js";

// Every start is refused for a non-git project, so no non-git handoff exists
// yet. An operator can still reclassify a git entry while its handoffs wait to
// land; without this check the land route would run git in a read-only
// directory root, or in the daemon's own checkout for a scratch entry.

/** 409 land_unsupported_for_kind when the handoff's project is non-git. */
export function landKindRefusal(
  services: { projectRegistry?: ProjectRegistry },
  projectId: string | null | undefined,
): Response | null {
  if (!projectId) return null;
  const entry = services.projectRegistry?.get(projectId);
  if (entry === undefined || !isNonGit(entry)) return null;
  const body: ProjectRefusal = {
    error: {
      code: "land_unsupported_for_kind",
      message: `project ${projectId} is kind ${entry.kind}; there is no branch to land`,
      project_id: projectId,
      kind: entry.kind,
    },
  };
  return json(body, 409);
}
