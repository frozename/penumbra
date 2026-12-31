import { type PermissionProfile, seatAllowsProject, type Services } from "@penumbra/core";

import type { ExtraWorkerConfig } from "../workers/config.js";

import { workerHeartbeatStaleMs } from "../worker-heartbeat-stale.js";
import { json } from "./_helpers.js";

export type WorkerAuthzMap = Map<
  string,
  { project_id?: string; isolation: ExtraWorkerConfig["isolation"] }
>;

type WorkerGateServices = Services & { workerAuthz?: WorkerAuthzMap };

export function workerCanClaimProject(
  authz: { project_id?: string; isolation: ExtraWorkerConfig["isolation"] } | undefined,
  project_id: string | null,
): boolean {
  return !(
    authz?.isolation === "hard" &&
    authz.project_id !== undefined &&
    project_id !== authz.project_id
  );
}

export function workerTokenMetadataDeclaresProfile(
  metadata_json: string | null,
  profile: PermissionProfile,
): boolean {
  if (!metadata_json) return false;
  try {
    const metadata = JSON.parse(metadata_json) as Record<string, unknown>;
    const list = metadata.enforces_permission_profiles;
    return Array.isArray(list) && list.includes(profile);
  } catch {
    return false;
  }
}

export function workerTokenMetadataDeclaresScratch(metadata_json: string | null): boolean {
  if (!metadata_json) return false;
  try {
    const metadata = JSON.parse(metadata_json) as Record<string, unknown>;
    return metadata.supports_scratch_worktrees === true;
  } catch {
    return false;
  }
}

function workerDeclaresCompletionEvidence(metadataJson: string | null): boolean {
  if (!metadataJson) return false;
  try {
    const metadata = JSON.parse(metadataJson) as Record<string, unknown>;
    return metadata.supports_completion_evidence === true;
  } catch {
    return false;
  }
}

// read_policy seats depend on this build's delegated enforcement stack
// (worktree isolation, git-metadata write fence, calibrated content scan).
// The claim gate keeps those seats away from workers that never declared it.
export function workerTokenMetadataDeclaresAgentic(metadata_json: string | null): boolean {
  if (!metadata_json) return false;
  try {
    const metadata = JSON.parse(metadata_json) as Record<string, unknown>;
    return metadata.agentic_enforcement === true;
  } catch {
    return false;
  }
}

interface FreshWorkerRow {
  worker_id: string;
  metadata_json: string | null;
}

function freshWorkerRows(services: WorkerGateServices): FreshWorkerRow[] {
  const cutoff = Date.now() - workerHeartbeatStaleMs();
  return services.db
    .query<FreshWorkerRow, [number]>(
      `SELECT worker_id, metadata_json
         FROM worker_tokens
        WHERE revoked_at IS NULL
          AND last_seen_at >= ?
        ORDER BY last_seen_at DESC`,
    )
    .all(cutoff);
}

// A profiled dispatch must never be admitted when zero live workers could
// claim it under the claim gate — the handoff would sit in `approved`
// forever (fail-open starvation) instead of failing at creation.
export function countFreshProfileEnforcingWorkers(
  services: WorkerGateServices,
  profile: PermissionProfile,
  project_id: string | null,
  requireCompletionEvidence = false,
): number {
  const rows = freshWorkerRows(services);
  let n = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.worker_id)) continue;
    seen.add(row.worker_id);
    if (!workerCanClaimProject(services.workerAuthz?.get(row.worker_id), project_id)) continue;
    if (!workerTokenMetadataDeclaresProfile(row.metadata_json, profile)) continue;
    if (requireCompletionEvidence && !workerDeclaresCompletionEvidence(row.metadata_json)) continue;
    n++;
  }
  return n;
}

// A profiled dispatch admitted while zero live workers declare enforcement
// would sit in `approved` forever — every claim fails the claim gate. Fail
// closed at creation instead: 503 (a capable worker may join later), same
// machine-legible code as the other enforcement rejections.
export function profiledLiveWorkerGateResponse(
  services: WorkerGateServices,
  profile: PermissionProfile,
  project_id: string | null,
  requireCompletionEvidence = false,
): Response | null {
  if (
    countFreshProfileEnforcingWorkers(services, profile, project_id, requireCompletionEvidence) > 0
  )
    return null;
  services.log.warn(
    {
      event: "dispatch.permission_profile_no_enforcing_worker",
      permission_profile: profile,
      project_id,
    },
    "profiled dispatch rejected: no live worker declares enforcement of the profile",
  );
  return json(
    {
      error: {
        code: "permission_profile_unenforceable",
        message: `no live worker declares enforcement of permission_profile '${profile}'`,
        permission_profile: profile,
      },
    },
    503,
  );
}

// Scratch-routed dispatches need the same no-capable-worker fail-closed
// check as permission profiles: admitted while zero live workers can resolve
// a scratch cwd, the handoff would idle in `approved` forever.
export function countFreshScratchCapableWorkers(
  services: WorkerGateServices,
  project_id: string | null,
): number {
  const rows = freshWorkerRows(services);
  let n = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.worker_id)) continue;
    seen.add(row.worker_id);
    if (!workerCanClaimProject(services.workerAuthz?.get(row.worker_id), project_id)) continue;
    if (!workerTokenMetadataDeclaresScratch(row.metadata_json)) continue;
    n++;
  }
  return n;
}

export function scratchLiveWorkerGateResponse(
  services: WorkerGateServices,
  project_id: string | null,
): Response | null {
  if (countFreshScratchCapableWorkers(services, project_id) > 0) return null;
  services.log.warn(
    { event: "dispatch.scratch_no_capable_worker", project_id },
    "scratch dispatch rejected: no live worker declares scratch-worktree support",
  );
  return json(
    {
      error: {
        code: "scratch_capable_worker_unavailable",
        message: "no live worker declares scratch-worktree support",
      },
    },
    503,
  );
}

export type { WorkerGateServices };

// read_policy is an explicit declaration that the seat requires this build's
// delegated enforcement stack; only a worker that declared the capability at
// registration may run such a seat.
export function seatDeclaresReadPolicy(services: Services, agentName: string): boolean {
  const seat = services.agentchatConfig?.agents?.find((a) => a.name === agentName);
  return seat?.read_policy === "deny_sensitive";
}

export function agenticSeatPredicate(services: Services): (seat: string) => boolean {
  return (seat: string): boolean => seatDeclaresReadPolicy(services, seat);
}

// A redirected handoff still runs on to_agent, but the enforcing seat may be
// the redirect target: if EITHER seat declares the policy, enforcement is
// required. The claim gate, dispatch landing and plan-runtime fan-in staging
// all decide through this one rule so the three cannot drift apart.
export function handoffSeatRequiresDenySensitive(
  isAgenticSeat: (seat: string) => boolean,
  handoff: { to_agent: string | null | undefined; redirected_to: string | null | undefined },
): boolean {
  const { to_agent: toAgent, redirected_to: redirectedTo } = handoff;
  return (
    (toAgent !== null && toAgent !== undefined && isAgenticSeat(toAgent)) ||
    (redirectedTo !== null && redirectedTo !== undefined && isAgenticSeat(redirectedTo))
  );
}

export function seatKnownInConfig(services: Services, agentName: string): boolean {
  return services.agentchatConfig?.agents?.some((a) => a.name === agentName) ?? false;
}

// Land and fan-in staging classify through this rule so they cannot drift from
// the claim gate. The live seat declaration decides while every seat of the
// handoff is still in config; a seat that can no longer be classified falls
// back to the posture persisted at claim time, and an absent persisted posture
// fails closed as agentic.
export function handoffAgenticPosture(
  isAgenticSeat: (seat: string) => boolean,
  isKnownSeat: (seat: string) => boolean,
  handoff: { to_agent: string | null | undefined; redirected_to: string | null | undefined },
  persistedPosture: number | null,
): boolean {
  if (handoffSeatRequiresDenySensitive(isAgenticSeat, handoff)) return true;
  const seats = [handoff.to_agent, handoff.redirected_to].filter(
    (seat): seat is string => seat !== null && seat !== undefined,
  );
  if (seats.every((seat) => isKnownSeat(seat))) return false;
  return persistedPosture !== 0;
}

// The posture the claim gate persisted on the handoff's latest 'claim'
// dispatch event (dispatch_events.meta_json is the per-handoff flag store;
// the handoffs table itself gains no columns). 1 = the claiming seat required
// deny_sensitive, 0 = explicitly plain, null = never claimed (or claimed
// before persistence landed), which callers must treat as agentic.
export function claimedAgenticPosture(services: Services, handoffId: string): number | null {
  const row = services.db
    .query<{ posture: number | null }, [string]>(
      `SELECT json_extract(meta_json, '$.agentic_posture') AS posture
         FROM dispatch_events
        WHERE handoff_id = ? AND kind = 'claim'
        ORDER BY ts DESC, id DESC
        LIMIT 1`,
    )
    .get(handoffId);
  return row?.posture ?? null;
}

export function countFreshAgenticEnforcingWorkers(
  services: WorkerGateServices,
  project_id: string | null,
): number {
  const rows = freshWorkerRows(services);
  let n = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.worker_id)) continue;
    seen.add(row.worker_id);
    if (!workerCanClaimProject(services.workerAuthz?.get(row.worker_id), project_id)) continue;
    if (!workerTokenMetadataDeclaresAgentic(row.metadata_json)) continue;
    n++;
  }
  return n;
}

// The creation-time leg of the read_policy enforcement handshake: the health
// probe only proves model discovery, so a read_policy seat admitted while
// zero live workers declare agentic enforcement would be unclaimable by
// design. Fail closed at creation instead — 503, same machine-legible code
// as the claim gate uses.
export function agenticSeatLiveWorkerGateResponse(
  services: WorkerGateServices,
  agentName: string,
  project_id: string | null,
): Response | null {
  if (!seatDeclaresReadPolicy(services, agentName)) return null;
  if (countFreshAgenticEnforcingWorkers(services, project_id) > 0) return null;
  services.log.warn(
    {
      event: "dispatch.read_policy_no_enforcing_worker",
      agent: agentName,
      project_id,
    },
    "read_policy dispatch rejected: no live worker declares agentic enforcement",
  );
  return json(
    {
      error: {
        code: "read_policy_unenforceable",
        message: `no live worker declares agentic enforcement (read_policy seat '${agentName}')`,
      },
    },
    503,
  );
}

export function scopedSeatGate(
  services: Services,
  name: string,
  projectId: string | null | undefined,
): Response | null {
  const seat = services.agentchatConfig?.agents?.find((a) => a.name === name);
  if (seat?.allowed_project_ids === undefined && seat?.read_policy === undefined) return null;
  if (
    seat.allowed_project_ids !== undefined &&
    !seatAllowsProject(seat.allowed_project_ids, projectId)
  )
    return json({ error: { code: "seat_project_denied" } }, 403);
  if (!seat.health) return null;
  const health = services.localSeatHealth;
  if (health?.getSeatHealth?.(name)?.state !== "healthy" || health.getUnhealthyAgents().has(name))
    return json({ error: { code: "seat_capacity_unavailable" } }, 503);
  return null;
}
