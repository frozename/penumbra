import {
  agentEnforcesPermissionProfile,
  type PermissionProfile,
  type PermissionProfileSeatLike,
  seatAllowsProject,
} from "@penumbra/core";
import * as path from "node:path";

export class ProfileEnforcementError extends Error {
  constructor(
    readonly agentName: string,
    readonly profile: PermissionProfile,
  ) {
    super(`agent '${agentName}' cannot enforce permission_profile '${profile}'`);
    this.name = "ProfileEnforcementError";
  }
}

// Adapters that implement the delegated sensitive-read gate (fs/read_text_file
// denial in stdio-acp). A seat declaring read_policy on any other adapter would
// advertise enforcement nothing implements, so dispatch is refused instead.
const READ_POLICY_ADAPTERS: ReadonlySet<string> = new Set(["stdio-acp"]);

export class ReadPolicyUnsupportedError extends Error {
  constructor(
    readonly agentName: string,
    readonly adapter: string,
  ) {
    super(
      `agent '${agentName}' declares read_policy but adapter '${adapter}' does not implement it`,
    );
    this.name = "ReadPolicyUnsupportedError";
  }
}

export interface SeatReadPolicyLike {
  name: string;
  adapter: string;
  read_policy?: "deny_sensitive";
}

export function assertSeatReadPolicySupported(seat: SeatReadPolicyLike): void {
  if (seat.read_policy === "deny_sensitive" && !READ_POLICY_ADAPTERS.has(seat.adapter)) {
    throw new ReadPolicyUnsupportedError(seat.name, seat.adapter);
  }
}

export class AgenticTrustPostureError extends Error {
  constructor(readonly agentName: string) {
    super(`agent '${agentName}' declares read_policy and cannot dispatch under trust_mode 'all'`);
    this.name = "AgenticTrustPostureError";
  }
}

// trust_mode=all short-circuits the permission round-trip the delegated
// gates depend on; a sensitive-read seat must never run under it.
export function assertAgenticTrustPosture(
  seat: Pick<SeatReadPolicyLike, "name" | "read_policy">,
  trustMode: string | undefined,
): void {
  if (seat.read_policy === "deny_sensitive" && trustMode === "all") {
    throw new AgenticTrustPostureError(seat.name);
  }
}

export class AgenticIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgenticIsolationError";
  }
}

// Sensitive-read seats accept worktree dispatches only: a dispatch rooted at a
// registered project checkout would let the agent read the shared checkout's
// git metadata and working state directly, defeating the delegated fs gate.
export function assertAgenticDispatchIsolation(opts: {
  agentName: string;
  read_policy?: "deny_sensitive";
  useWorktree: boolean | number | null | undefined;
  hasWorktreeHandle: boolean;
  dispatchRoot: string;
  projectRoot: string | undefined;
}): void {
  if (opts.read_policy !== "deny_sensitive") return;
  if (!opts.useWorktree) {
    throw new AgenticIsolationError(
      `agent '${opts.agentName}' declares read_policy: use_worktree=false dispatch is refused`,
    );
  }
  if (!opts.hasWorktreeHandle) {
    throw new AgenticIsolationError(
      `agent '${opts.agentName}' declares read_policy: no isolated worktree was created`,
    );
  }
  if (
    opts.projectRoot !== undefined &&
    path.resolve(opts.dispatchRoot) === path.resolve(opts.projectRoot)
  ) {
    throw new AgenticIsolationError(
      `agent '${opts.agentName}' declares read_policy: dispatch cwd resolves to a registered project root`,
    );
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
