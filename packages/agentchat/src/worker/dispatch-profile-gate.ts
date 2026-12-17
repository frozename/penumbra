import { evaluateAgenticSettleRule } from "@penumbra/config";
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

// The daemon's claim response states the seat's required read policy. A
// worker whose local config disagrees (stale or different agents.yaml) would
// otherwise pass the registration-declared handshake and run the seat with no
// fences, so the dispatch fails closed instead — before any prompt is sent.
export class DaemonReadPolicyMismatchError extends Error {
  constructor(readonly agentName: string) {
    super(
      `daemon_read_policy_mismatch: agent '${agentName}' cannot run: the daemon requires read_policy 'deny_sensitive' but the worker's local seat config does not declare it`,
    );
    this.name = "DaemonReadPolicyMismatchError";
  }
}

export function assertDaemonRequiredReadPolicy(opts: {
  agentName: string;
  seatReadPolicy: "deny_sensitive" | undefined;
  daemonRequiredReadPolicy: "deny_sensitive" | null | undefined;
}): void {
  if (
    opts.daemonRequiredReadPolicy === "deny_sensitive" &&
    opts.seatReadPolicy !== "deny_sensitive"
  ) {
    throw new DaemonReadPolicyMismatchError(opts.agentName);
  }
}

export class AgenticSettleRuleError extends Error {
  constructor(
    readonly agentName: string,
    detail: string,
  ) {
    super(`agentic_settle_rule: agent '${agentName}' cannot run: ${detail}`);
    this.name = "AgenticSettleRuleError";
  }
}

// Re-evaluates settle-before-kill at dispatch, before any spawn. The useful
// part is the inherited-environment recheck: at config load the worker's own
// environment is unknown, so a window it could supply is only checked here.
// The branch for a seat whose read_policy comes only from the daemon is
// defensive: assertDaemonRequiredReadPolicy runs first and already refuses a
// local seat that does not declare the daemon's required read_policy.
export function assertAgenticSettleRule(opts: {
  seat: {
    name: string;
    read_policy?: "deny_sensitive";
    max_wall_clock_ms?: number;
    options?: Record<string, unknown>;
  };
  daemonRequiredReadPolicy: "deny_sensitive" | null | undefined;
  inheritedEnv: Readonly<Record<string, string | undefined>>;
}): void {
  const { seat } = opts;
  if (seat.read_policy !== "deny_sensitive" && opts.daemonRequiredReadPolicy !== "deny_sensitive") {
    return;
  }
  const verdict = evaluateAgenticSettleRule(
    { ...seat, read_policy: "deny_sensitive" },
    opts.inheritedEnv,
  );
  if (!verdict.ok) throw new AgenticSettleRuleError(seat.name, verdict.message);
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
