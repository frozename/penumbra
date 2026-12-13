import {
  agentEnforcesPermissionProfile,
  type PermissionProfile,
  type PermissionProfileSeatLike,
  seatAllowsProject,
} from "@penumbra/core";

export class ProfileEnforcementError extends Error {
  constructor(
    readonly agentName: string,
    readonly profile: PermissionProfile,
  ) {
    super(`agent '${agentName}' cannot enforce permission_profile '${profile}'`);
    this.name = "ProfileEnforcementError";
  }
}

/**
 * Last-line worker check before a profiled dispatch spawns. The daemon claim
 * gate should have refused the claim already; this catches stale claims,
 * config reloads, and worker_id spoofing so a profiled handoff can never run
 * unconstrained on a seat that cannot enforce it.
 */
export function assertProfileDispatchSeat(opts: {
  agentName: string;
  permissionProfile: PermissionProfile | null | undefined;
  projectId?: string | null;
  seat?: (PermissionProfileSeatLike & { allowed_project_ids?: readonly string[] }) | null;
}): "explicit-only" | "ambient" {
  if (!seatAllowsProject(opts.seat?.allowed_project_ids, opts.projectId)) {
    throw new Error("seat is not eligible for this project");
  }
  if (
    opts.permissionProfile !== undefined &&
    opts.permissionProfile !== null &&
    !agentEnforcesPermissionProfile(opts.seat, opts.permissionProfile)
  ) {
    throw new ProfileEnforcementError(opts.agentName, opts.permissionProfile);
  }
  return opts.seat?.allowed_project_ids === undefined ? "ambient" : "explicit-only";
}
