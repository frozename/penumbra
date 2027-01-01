import {
  type ContentReviewTarget,
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyKeySchema,
  type InferenceScope,
  OnDemandContentReviewRequestSchema,
  OnDemandReviewRequestSchema,
  type OnDemandReviewResponse,
  OnDemandReviewResponseSchema,
  type ReviewTarget,
} from "@penumbra/api-contract";
import { PERMISSION_PROFILE_REVIEW_READONLY, type Services } from "@penumbra/core";
import {
  findStartKey,
  isStartKeyConflict,
  type StartIdempotencyClaim,
  startRequestHash,
  type StoredStartKey,
  storeStartResponse,
} from "@penumbra/core/idempotency";

import { getPrincipal } from "../auth.js";
import { json } from "./_helpers.js";
import { chainStartInternal } from "./chains.js";
import { checkContentReviewRequest, takesContentTarget } from "./content-review.js";
import { requestInferenceScope } from "./inference-scope.js";
import {
  ambientStarterRequirement,
  raisedByAmbient,
  resolveIsolationRequirementForServices,
} from "./isolation-requirement.js";
import { handoffKindRefusal } from "./non-git-start-guard.js";
import { type AdmittedReview, checkReviewRequest } from "./review-request-checks.js";
import { readStartAttribution, withAcceptedAttribution } from "./start-attribution.js";
import { oneAtATime } from "./start-idempotency.js";

/**
 * POST /reviews (PENUMBRA_ON_DEMAND_REVIEW): starts an independent read-only
 * reviewer of one completed implementer handoff through the post-implementation
 * review path, links it to the implementer's open lane, and leaves the close to
 * the finalize pass that reads the reviewer's structured verdict.
 *
 * The Idempotency-Key is stored on the reviewer handoff row, which is never
 * deleted, so the same key and body replay the answer (200) for as long as the
 * daemon keeps its store, the lane's whole open life included.
 */

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

function errorResponse(status: number, code: string, message: string, extra = {}): Response {
  return json({ error: { code, message, ...extra } }, status);
}

function parseObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const decoded = JSON.parse(text) as unknown;
    return typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// The answer as stored, else rebuilt from the lane the reviewer was linked to
// (a start that committed but died before it stored the answer).
function replayAnswer(services: Services, stored: StoredStartKey): OnDemandReviewResponse | null {
  const kept = OnDemandReviewResponseSchema.safeParse(
    parseObject(stored.namespace === "chain_start" ? stored.response_json : null),
  );
  if (kept.success) return kept.data;
  const row = services.db
    .query<{ lane_id: string; to_agent: string; conversation_id: string }, [string]>(
      `SELECT l.lane_id, h.to_agent, h.conversation_id
         FROM lane_ledger l JOIN handoffs h ON h.handoff_id = l.reviewer_handoff
        WHERE l.reviewer_handoff = ? LIMIT 1`,
    )
    .get(stored.id);
  if (row === null) return null;
  return {
    lane_id: row.lane_id,
    reviewer_handoff: stored.id,
    reviewer_agent: row.to_agent,
    conversation_id: row.conversation_id,
  };
}

function answerStored(
  services: Services,
  claim: StartIdempotencyClaim,
  stored: StoredStartKey,
): Response {
  if (stored.request_hash !== claim.request_hash) {
    return errorResponse(
      409,
      "idempotency_key_reuse",
      "Idempotency-Key was used with a different request body.",
    );
  }
  const answer = replayAnswer(services, stored);
  if (answer === null) {
    return errorResponse(
      409,
      "idempotency_key_in_progress",
      "The request that first used this Idempotency-Key has not finished; retry later.",
    );
  }
  return json({ ...answer, idempotent: true });
}

interface ParsedRequest {
  implementer_handoff: string;
  target: ContentReviewTarget | ReviewTarget;
  attribution: Parameters<typeof withAcceptedAttribution>[1];
  isolation_requirement: "none" | "t1_required" | null;
  inference_scope: InferenceScope | null;
}

function parseRequest(req: Request, raw: unknown, services: Services): ParsedRequest | Response {
  const attribution = readStartAttribution(req, raw, services);
  if (!attribution.ok) return attribution.response;
  // A content target is parsed only while the route takes one; otherwise the
  // patch schema refuses it like any other unknown target.
  const schema = takesContentTarget(services, raw)
    ? OnDemandContentReviewRequestSchema
    : OnDemandReviewRequestSchema;
  const parsed = schema.safeParse(withAcceptedAttribution(raw, attribution.attribution));
  if (!parsed.success) {
    return errorResponse(400, "validation_error", "body failed schema validation", {
      field_errors: parsed.error.issues.map((i) => ({
        path: i.path.map(String),
        message: i.message,
      })),
    });
  }
  // The POST /chains/start rules: a starter's ambient requirement raises the
  // field, and nothing may lower the implementer handoff's requirement.
  const requested = raisedByAmbient(
    parsed.data.isolation_requirement ?? null,
    ambientStarterRequirement(req, services),
  );
  const lowering = resolveIsolationRequirementForServices(
    {
      isolation_requirement: requested,
      parent_handoff_id: parsed.data.implementer_handoff,
    },
    services,
  ).errorResponse;
  if (lowering) return lowering;
  const scope = requestInferenceScope(
    req,
    parsed.data.inference_scope,
    parsed.data.implementer_handoff,
    services,
  );
  if (scope.response) return scope.response;
  return {
    implementer_handoff: parsed.data.implementer_handoff,
    target: parsed.data.target,
    attribution: attribution.attribution,
    isolation_requirement: requested,
    inference_scope: scope.scope,
  };
}

async function startReviewer(
  services: Services,
  request: ParsedRequest,
  admitted: AdmittedReview,
  claim: StartIdempotencyClaim,
  signal: AbortSignal,
): Promise<Response> {
  const { project, implementer, reviewer } = admitted;
  const response = await chainStartInternal(
    {
      initial_agent: `agent:${reviewer}`,
      project_id: project.project_id,
      parent_handoff_id: implementer.handoff_id,
      task_type: "review_adversarial",
      trust_mode: "config",
      permission_profile: PERMISSION_PROFILE_REVIEW_READONLY,
      use_worktree: false,
      max_hops: 1,
      caller_cwd: project.root_path,
      message: admitted.message,
      ...(admitted.toolFree ? { tool_free: true } : {}),
      ...(request.attribution === null ? {} : { attribution: request.attribution }),
      ...(request.isolation_requirement === null
        ? {}
        : { isolation_requirement: request.isolation_requirement }),
      ...(request.inference_scope === null ? {} : { inference_scope: request.inference_scope }),
    },
    services,
    {
      applyMaestroBudgetGate: true,
      idempotency: claim,
      postImplementationReview: {
        laneId: admitted.laneId,
        implementerHandoff: implementer.handoff_id,
        projectId: project.project_id,
        reviewer,
        signal,
        target: request.target,
        requested: true,
      },
    },
  );
  if (!response.ok) return response;
  const started = parseObject(await response.text());
  const handoffId = typeof started?.handoff_id === "string" ? started.handoff_id : "";
  const answer: OnDemandReviewResponse = {
    lane_id: admitted.laneId,
    reviewer_handoff: handoffId,
    reviewer_agent: services.handoffReader.get(handoffId)?.to_agent ?? reviewer,
    conversation_id: typeof started?.conversation_id === "string" ? started.conversation_id : "",
  };
  storeStartResponse(services.db, handoffId, claim, answer);
  return json(answer, 201);
}

async function admitAndStart(
  req: Request,
  services: Services,
  raw: unknown,
  claim: StartIdempotencyClaim,
): Promise<Response> {
  const stored = findStartKey(services.db, "chain_start", claim.key);
  if (stored !== null) return answerStored(services, claim, stored);
  const request = parseRequest(req, raw, services);
  if (request instanceof Response) return request;
  const kindRefusal = handoffKindRefusal(services, request.implementer_handoff, "reviews");
  if (kindRefusal) return kindRefusal;
  const signal = req.signal;
  const { target } = request;
  const admitted =
    "kind" in target
      ? await checkContentReviewRequest(
          services,
          request.implementer_handoff,
          target,
          request.inference_scope,
        )
      : await checkReviewRequest(
          services,
          request.implementer_handoff,
          target,
          signal,
          request.inference_scope,
        );
  if (admitted instanceof Response) return admitted;
  try {
    return await startReviewer(services, request, admitted, claim, signal);
  } catch (err) {
    // A concurrent duplicate that got past the lookup loses on the unique index.
    if (!isStartKeyConflict(err)) throw err;
    const winner = findStartKey(services.db, "chain_start", claim.key);
    if (winner === null) throw err;
    return answerStored(services, claim, winner);
  }
}

export async function reviewsCreateRoute(req: Request, services: Services): Promise<Response> {
  if (!services.settings.onDemandReview) return new Response("not found", { status: 404 });
  if (getPrincipal(req)?.kind === "worker") {
    return errorResponse(
      403,
      "shared_token_required",
      "reviews are requested by the operator, not by a worker credential",
    );
  }
  const header = req.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (header === null) {
    return errorResponse(
      400,
      "idempotency_key_required",
      "POST /reviews needs an Idempotency-Key.",
    );
  }
  const key = IdempotencyKeySchema.safeParse(header);
  if (!key.success) {
    return errorResponse(
      400,
      "invalid_idempotency_key",
      "Idempotency-Key must be 16 to 128 characters of A-Z, a-z, 0-9, underscore or hyphen.",
    );
  }
  const raw = await readJson(req);
  if (raw === null) return errorResponse(400, "invalid_json", "request body was not valid JSON");
  const claim = { key: key.data, request_hash: startRequestHash("reviews", raw) };
  // One request per key at a time, in the same queue as the chain start keys.
  return await oneAtATime(services.db, `chain_start:${claim.key}`, () =>
    admitAndStart(req, services, raw, claim),
  );
}
