import {
  COMPLETION_EVIDENCE_EVENT,
  HandoffCompletionEvidenceSchema,
  type InferenceScope,
  type OnDemandReviewRefusalCode,
  type ReviewTarget,
} from "@penumbra/api-contract";
import {
  agentEnforcesPermissionProfile,
  getClosedLaneRoundCountForHandoffLineage,
  type HandoffRow,
  PERMISSION_PROFILE_REVIEW_READONLY,
  type ProjectEntry,
  resolveSeatPricingKind,
  seatAllowsProject,
  type Services,
} from "@penumbra/core";

import {
  baseIsAncestorOfHead,
  baseOnDispatchRef,
  branchHead,
  hasActiveReview,
  readReviewDiff,
} from "../sweepers/post-implementation-review.js";
import { json } from "./_helpers.js";
import { inferenceScopeRefused, isLocalSeat, noLocalSeat } from "./inference-scope.js";

type SeatConfig = NonNullable<NonNullable<Services["agentchatConfig"]>["agents"]>[number];

/** What a request that passed every check starts the reviewer with. */
export interface AdmittedReview {
  implementer: HandoffRow & { project_id: string; branch_name: string };
  project: ProjectEntry;
  laneId: string;
  reviewer: string;
  diff: string;
}

export function reviewRefusal(
  code: OnDemandReviewRefusalCode,
  message: string,
  detail?: Record<string, unknown>,
): Response {
  return json({ error: { code, message, ...(detail === undefined ? {} : { detail }) } }, 409);
}

function implementerRefusal(
  services: Services,
  implementer: HandoffRow | null,
): { implementer: AdmittedReview["implementer"]; project: ProjectEntry } | Response {
  const projectId = implementer?.project_id ?? null;
  const branchName = implementer?.branch_name ?? null;
  const project = projectId === null ? undefined : services.projectRegistry?.get(projectId);
  if (
    implementer?.status !== "completed" ||
    implementer.chain_task_type !== "implement_small" ||
    !implementer.use_worktree ||
    branchName === null ||
    projectId === null ||
    project === undefined
  ) {
    return reviewRefusal(
      "not_eligible",
      "the implementer handoff is not a completed implement_small worktree handoff with a branch in a registered project",
    );
  }
  return {
    implementer: { ...implementer, project_id: projectId, branch_name: branchName },
    project,
  };
}

function hasReviewChild(services: Services, handoffId: string): boolean {
  return (
    services.db
      .query(
        `SELECT 1 FROM handoffs WHERE parent_handoff_id = ? AND chain_task_type = 'review_adversarial' LIMIT 1`,
      )
      .get(handoffId) !== null
  );
}

function closedUnreviewedLane(
  services: Services,
  handoffId: string,
): { lane_id: string; gate_status: string } | null {
  return services.db
    .query<{ lane_id: string; gate_status: string }, [string]>(
      `SELECT lane_id, gate_status FROM lane_ledger
        WHERE implementer_handoff = ? AND ts_closed IS NOT NULL AND reviewer_handoff IS NULL
        ORDER BY ts_closed DESC LIMIT 1`,
    )
    .get(handoffId);
}

function openUnreviewedLane(services: Services, handoffId: string): string | null {
  return (
    services.db
      .query<{ lane_id: string }, [string]>(
        `SELECT lane_id FROM lane_ledger
          WHERE implementer_handoff = ? AND gate_status = 'open' AND ts_closed IS NULL
            AND task_class = 'STANDARD' AND reviewer_handoff IS NULL
          ORDER BY ts_opened DESC LIMIT 1`,
      )
      .get(handoffId)?.lane_id ?? null
  );
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

// The worker-attested head, when the implementer's completion recorded one;
// it is recorded only for projects with a configured reviewer.
function attestedHead(services: Services, implementer: HandoffRow): string | null {
  const row = services.db
    .query<{ meta_json: string }, [string, string]>(
      `SELECT e.meta_json FROM dispatch_events e JOIN handoffs h ON h.handoff_id = e.handoff_id
        WHERE e.handoff_id = ? AND e.kind = ? AND e.source = 'daemon' AND e.worker_id = h.worker_id
        ORDER BY e.id DESC LIMIT 1`,
    )
    .get(implementer.handoff_id, COMPLETION_EVIDENCE_EVENT);
  if (row === null) return null;
  const evidence = HandoffCompletionEvidenceSchema.safeParse(parseJson(row.meta_json));
  if (!evidence.success || evidence.data.result?.kind !== "implementation") return null;
  return evidence.data.result.target.head;
}

/**
 * The project's configured reviewer when set, else the first reviewer-role
 * seat that is not the implementer's, may serve the project and is not paid.
 * Either way the seat must be able to enforce review_readonly, and for a
 * local_only review its pricing_kind must be local.
 */
export function chooseReviewer(
  services: Services,
  project: ProjectEntry,
  implementerAgent: string,
  localOnly = false,
): string | null {
  const config = services.agentchatConfig;
  const eligible = (seat: SeatConfig): boolean =>
    seat.roles.includes("reviewer") &&
    seat.name !== implementerAgent &&
    seatAllowsProject(seat.allowed_project_ids, project.project_id) &&
    agentEnforcesPermissionProfile(seat, PERMISSION_PROFILE_REVIEW_READONLY) &&
    (!localOnly || isLocalSeat(services, seat.name));
  const seats = config?.agents ?? [];
  const configured = project.post_implementation_reviewer;
  if (configured !== undefined) {
    const seat = seats.find((candidate) => candidate.name === configured);
    return seat !== undefined && eligible(seat) ? seat.name : null;
  }
  const pools = config?.prefer_expiring_credit?.pools;
  return (
    seats.find((seat) => eligible(seat) && resolveSeatPricingKind(seat, pools) !== "paid")?.name ??
    null
  );
}

async function targetRefusal(
  services: Services,
  admitted: Pick<AdmittedReview, "implementer" | "project">,
  target: ReviewTarget,
  signal: AbortSignal,
): Promise<Response | string> {
  const { implementer, project } = admitted;
  const attested = attestedHead(services, implementer);
  if (
    (attested !== null && attested !== target.head) ||
    (await branchHead(project.root_path, implementer.branch_name, signal)) !== target.head
  ) {
    return reviewRefusal("target_moved", "the implementer branch is no longer at target.head");
  }
  const diff =
    (await baseOnDispatchRef(project.root_path, implementer.branch_base ?? null, target, signal)) &&
    (await baseIsAncestorOfHead(project.root_path, target, signal))
      ? await readReviewDiff(project, target, signal)
      : null;
  if (diff === null) {
    return reviewRefusal(
      "not_eligible",
      "target.base is not reachable from the dispatch ref, not an ancestor of target.head, or the diff is empty",
    );
  }
  return diff;
}

// A local_only review whose reviewer cannot be local: the configured seat is
// refused as an exact non-local seat, otherwise no local reviewer is eligible.
function localReviewerRefusal(services: Services, project: ProjectEntry): Response {
  const configured = project.post_implementation_reviewer;
  return configured !== undefined && !isLocalSeat(services, configured)
    ? inferenceScopeRefused(configured)
    : noLocalSeat({ role: "reviewer", reason: "no_local_reviewer" });
}

/** Runs the admission checks in order; the first that fails answers. */
export async function checkReviewRequest(
  services: Services,
  implementerHandoff: string,
  target: ReviewTarget,
  signal: AbortSignal,
  inferenceScope: InferenceScope | null = null,
): Promise<AdmittedReview | Response> {
  const found = implementerRefusal(services, services.handoffReader.get(implementerHandoff));
  if (found instanceof Response) return found;
  if (hasReviewChild(services, implementerHandoff)) {
    return reviewRefusal("not_eligible", "the implementer handoff already has a review");
  }
  const closed = closedUnreviewedLane(services, implementerHandoff);
  if (closed !== null) {
    return reviewRefusal("lane_closed", `the lane was closed ${closed.gate_status}`, closed);
  }
  const laneId = openUnreviewedLane(services, implementerHandoff);
  if (laneId === null) {
    return reviewRefusal("not_eligible", "the implementer handoff has no open STANDARD lane");
  }
  if (getClosedLaneRoundCountForHandoffLineage(services.db, implementerHandoff) >= 2) {
    return reviewRefusal("round_limit", "the lineage already has two closed lane rounds");
  }
  const diff = await targetRefusal(services, found, target, signal);
  if (diff instanceof Response) return diff;
  if (hasActiveReview(services, found.implementer.project_id)) {
    return reviewRefusal("review_active", "a post-implementation review of the project is active");
  }
  const localOnly = inferenceScope === "local_only";
  const reviewer = chooseReviewer(services, found.project, found.implementer.to_agent, localOnly);
  if (reviewer === null && localOnly) return localReviewerRefusal(services, found.project);
  if (reviewer === null) {
    return reviewRefusal("no_independent_reviewer", "no eligible independent reviewer seat");
  }
  return { ...found, laneId, reviewer, diff };
}
