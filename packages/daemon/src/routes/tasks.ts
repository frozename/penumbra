import type { StartIdempotencyClaim } from "@penumbra/core/idempotency";

import { getAgentDescriptor } from "@penumbra/agentchat";
import { FileTaskRequestSchema } from "@penumbra/api-contract";
import {
  CancelTaskInputSchema,
  CompleteTaskInputSchema,
  FailTaskInputSchema,
  FileTaskInputSchema,
  getGithubRepo,
  HeartbeatTaskInputSchema,
  type Services,
  TaskWriter,
} from "@penumbra/core";
// Deep import (core/src, not the @penumbra/core barrel): the barrel's built .d.ts
// lags newly-added exports, so the daemon typecheck wouldn't see this function.
import { getTaskDraftPromotionInfo } from "@penumbra/core";
import { canonicalizeTaskDraftId } from "@penumbra/core/schemas/task-draft";
import { z } from "zod";

import type { GhTaskSyncService, GhTaskSyncSummary } from "../sweepers/gh-task-sync.js";

import { getPrincipal } from "../auth.js";
import { bodyJson, json } from "./_helpers.js";
import { resolveTaskExpiringCredit } from "./expiring-credit-withhold.js";
import { recordInferenceScope, requestInferenceScope } from "./inference-scope.js";
import {
  ambientHandoffIdFromRequest,
  recordIsolationRequirement,
  strongestIsolationRequirement,
  t1AmbientRouteRefusal,
  taskFileRequirement,
  type WorkerHoldDb,
} from "./isolation-requirement.js";
import { kindUnsupportedRefusal } from "./non-git-start-guard.js";
import {
  readStartAttribution,
  resolveTaskAttribution,
  withAcceptedAttribution,
} from "./start-attribution.js";
import { startIdempotently } from "./start-idempotency.js";
import { emitTaskDraftPromotedEvent } from "./tasks-draft-promoted.js";
import { invalidInput, mapTaskError } from "./tasks-errors.js";
const LeaseTaskRequestSchema = z
  .object({
    agent_id: z.string().min(1),
    tags: z.array(z.string()).optional(),
    max_cost_cents: z.number().nonnegative().optional(),
  })
  .strict();

const HeartbeatTaskRequestSchema = HeartbeatTaskInputSchema.omit({ task_id: true });
const CompleteTaskRequestSchema = CompleteTaskInputSchema.omit({
  task_id: true,
  lease_id: true,
}).extend({
  lease_id: z.string().optional(),
});
const FailTaskRequestSchema = FailTaskInputSchema.omit({ task_id: true });
const CancelTaskRequestSchema = CancelTaskInputSchema.omit({ task_id: true });
const LinkGhRequestSchema = z
  .object({
    repo: z.string().min(1),
    issue_number: z.number().int().positive(),
  })
  .strict();
const SyncGhRequestSchema = z
  .object({
    task_id: z.string().min(1).optional(),
  })
  .strict();
const CommentGhRequestSchema = z
  .object({
    body: z.string().min(1),
  })
  .strict();
const DRAFT_ORIGIN_RE = /^draft:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRUSTED_PROMOTERS = new Set([
  "maestro",
  "task-refiner-primary",
  "task-refiner-escalation",
  "claude",
]);
const DEFAULT_ORCHESTRATE_ALLOW_AGENTS = [
  "openai-codex-deep-acp",
  "anthropic-claude-sonnet-acp",
  "google-gemini-cli",
];

export { tasksGetRoute, tasksListRoute } from "./tasks-read.js";

function noContent(): Response {
  return new Response(null, { status: 204 });
}

// Status-transition → gh_outbox enqueue is centralized in TaskWriter
// (complete/fail/cancel/lease/next) so every caller — routes, maestro
// orchestration, plan cancellation, lease expiry — stays in sync without each
// path remembering to call the gh-task-sync service. Routes therefore only
// enqueue the route-specific extras below (verdict / dispatch-failure comments,
// issue creation, manual link/push).

type TaskFileServices = Pick<
  Services,
  | "db"
  | "dispatchEventLog"
  | "projectRegistry"
  | "taskDraftReader"
  | "t0Writer"
  | "uuid"
  | "clock"
  | "machineId"
  | "log"
  | "agentchatConfig"
>;
type FileTaskInput = z.infer<typeof FileTaskInputSchema>;

function resolveAutoPromoteAllowAgents(
  input: FileTaskInput,
  services: TaskFileServices,
): { allowAgents: string[] } | { error: Response } {
  const existing = input.eligibility?.allow_agents?.length
    ? input.eligibility.allow_agents
    : undefined;
  if (existing) return { allowAgents: existing };
  const cfg = services.agentchatConfig;
  const capable = DEFAULT_ORCHESTRATE_ALLOW_AGENTS.filter((name) =>
    cfg
      ? getAgentDescriptor(name, cfg as Parameters<typeof getAgentDescriptor>[1])
          ?.maestro_capable === true
      : false,
  );
  const dropped = DEFAULT_ORCHESTRATE_ALLOW_AGENTS.filter((name) => !capable.includes(name));
  if (dropped.length > 0) {
    services.log.warn(
      { dropped_agents: dropped },
      "task_file: dropped non-maestro-capable default orchestrate auto-promote agents",
    );
  }
  if (capable.length === 0) {
    return {
      error: invalidInput([
        {
          message:
            "trusted refiner auto-promote default allow_agents resolved to no maestro-capable agents",
          path: ["eligibility", "allow_agents"],
          dropped_agents: dropped,
        },
      ]),
    };
  }
  return { allowAgents: capable };
}

function processRefinerPromotionInput(
  input: FileTaskInput,
  draftId: string,
  services: TaskFileServices,
): { inputForFile: FileTaskInput } | { error: Response } {
  const info = getTaskDraftPromotionInfo(services.db, draftId);
  if (!info.exists) {
    return { error: invalidInput([{ message: "origin draft not found", path: ["origin"] }]) };
  }
  if (info.already_promoted) {
    return { error: json({ task_id: null, error: "draft already promoted" }, 409) };
  }
  const autoPromote =
    info.auto_ok && info.filed_by_agent !== null && TRUSTED_PROMOTERS.has(info.filed_by_agent);
  if (!autoPromote) return { inputForFile: input };

  const resolved = resolveAutoPromoteAllowAgents(input, services);
  if ("error" in resolved) return resolved;
  return {
    inputForFile: {
      ...input,
      kind: "orchestrate",
      eligibility: { ...(input.eligibility ?? {}), allow_agents: resolved.allowAgents },
    },
  };
}

function handleGhCreate(
  inputWithDefaults: FileTaskInput,
  task_id: string,
  writer: TaskWriter,
  services: TaskFileServices,
  ghSync: GhTaskSyncService | undefined,
): Response {
  const ghCreate = inputWithDefaults.gh_create;
  if (!ghCreate) return json({ task_id }, 201);
  let effectiveRepo = ghCreate.repo ?? null;
  if (!effectiveRepo) {
    const projectId = inputWithDefaults.project_id ?? null;
    if (projectId) {
      const entry = services.projectRegistry?.get(projectId);
      effectiveRepo = getGithubRepo(entry) ?? null;
    }
  }
  if (!effectiveRepo) {
    writer.setGhCreateStatus(
      task_id,
      "failed",
      "gh_create.repo missing and project_registry has no gh_repo for project_id",
    );
    return json(
      {
        task_id,
        gh_create_status: "failed",
        gh_create_error:
          "gh_create.repo missing and project_registry has no gh_repo for project_id",
      },
      201,
    );
  }
  if (!ghSync) {
    writer.setGhCreateStatus(task_id, "failed", "github sync service unavailable");
    return json(
      { task_id, gh_create_status: "failed", gh_create_error: "github sync service unavailable" },
      201,
    );
  }
  const issueTitle = ghCreate.title ?? conciseTitle(inputWithDefaults.prompt);
  const issueBody = ghCreate.body ?? inputWithDefaults.prompt;
  ghSync.enqueueTaskGhCreate(task_id, {
    repo: effectiveRepo,
    title: issueTitle,
    body: issueBody,
    labels: ghCreate.labels,
    assignees: ghCreate.assignees,
  });
  return json(
    {
      task_id,
      gh_create_status: "queued",
      gh_create_error: null,
    },
    201,
  );
}

type ResolvedFileInput = {
  inputWithDefaults: FileTaskInput;
  draftId: string | null;
  originalInput: FileTaskInput;
};

function resolveFileTaskInput(
  parsedInput: FileTaskInput,
  origin: string | null | undefined,
  services: TaskFileServices,
): ResolvedFileInput | { error: Response } {
  if (typeof origin === "string" && origin.startsWith("draft:") && !DRAFT_ORIGIN_RE.test(origin)) {
    return {
      error: invalidInput([
        { message: "origin: draft:<uuid> requires a valid UUID suffix", path: ["origin"] },
      ]),
    };
  }
  const isRefinerPromotion = typeof origin === "string" && DRAFT_ORIGIN_RE.test(origin);
  let inputForFile = parsedInput;
  let draftId: string | null = null;
  if (isRefinerPromotion) {
    draftId = canonicalizeTaskDraftId(origin.slice("draft:".length));
    const refined = processRefinerPromotionInput(parsedInput, draftId, services);
    if ("error" in refined) return refined;
    inputForFile = refined.inputForFile;
  }
  const inputWithDefaults: FileTaskInput =
    isRefinerPromotion && !inputForFile.gh_create
      ? {
          ...inputForFile,
          gh_create: { labels: ["task-draft", "refiner-promoted"] },
        }
      : inputForFile;
  return { inputWithDefaults, draftId, originalInput: parsedInput };
}

export async function tasksFileRoute(
  req: Request,
  writer: TaskWriter,
  services: TaskFileServices,
  ghSync?: GhTaskSyncService,
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);
  return await startIdempotently(req, services, "tasks.file", raw, (claim) =>
    Promise.resolve(fileTaskFromRequest(req, raw, writer, services, ghSync, claim)),
  );
}

function fileTaskFromRequest(
  req: Request,
  raw: unknown,
  writer: TaskWriter,
  services: TaskFileServices,
  ghSync: GhTaskSyncService | undefined,
  idempotency: StartIdempotencyClaim | null,
): Response {
  // #714: the envelope is validated (flag on, shared principal) and kept only
  // when accepted, then the body is checked against the POST /tasks contract.
  const accepted = readStartAttribution(req, raw, services);
  if (!accepted.ok) return accepted.response;
  const parsed = FileTaskRequestSchema.safeParse(
    withAcceptedAttribution(raw, accepted.attribution),
  );
  if (!parsed.success) return invalidInput(parsed.error.issues);
  const kindRefusal = kindUnsupportedRefusal(services, parsed.data.project_id, "POST /tasks");
  if (kindRefusal) return kindRefusal;
  const {
    attribution,
    expiring_credit: suppliedCredit,
    inference_scope: requestedScope,
    ...filing
  } = parsed.data;
  const scope = requestInferenceScope(req, requestedScope, filing.parent_task_id, services);
  if (scope.response) return scope.response;

  const originHeader = req.headers.get("x-penumbra-origin");
  const bodyOrigin = filing.origin;
  const origin =
    bodyOrigin && DRAFT_ORIGIN_RE.test(bodyOrigin) ? bodyOrigin : (originHeader ?? bodyOrigin);
  const input = origin !== undefined ? { ...filing, origin } : filing;
  const resolved = resolveFileTaskInput(input, input.origin, services);
  if ("error" in resolved) return resolved.error;
  const { inputWithDefaults, draftId, originalInput } = resolved;

  let task_id = "";
  try {
    const result = writer.file(inputWithDefaults, {
      attribution: resolveTaskAttribution(services, inputWithDefaults.parent_task_id, attribution),
      idempotency,
      expiringCredit: resolveTaskExpiringCredit(
        services,
        inputWithDefaults.parent_task_id,
        suppliedCredit,
        req,
      ),
      // #713: record the ambient / source-draft requirement before the bus
      // surfaces the filed task, so the orchestrate reactor never sees an
      // unconstrained orchestrate task filed from inside a constrained one.
      beforePublish: (filedTaskId): void => {
        recordInferenceScope(services, filedTaskId, scope.scope, services.clock().toISOString());
        // #713 r8: the raise-only body field is a raise like any other — it
        // merges strongest-wins and never lowers the ambient or draft value.
        const requirement = strongestIsolationRequirement(
          taskFileRequirement(req, draftId, services),
          filing.isolation_requirement_raise ?? null,
        );
        if (requirement === null || requirement === "none") return;
        recordIsolationRequirement(
          services,
          filedTaskId,
          requirement,
          services.clock().toISOString(),
        );
      },
    });
    task_id = result.task_id;
  } catch (err) {
    return mapTaskError(err);
  }

  if (draftId !== null) {
    emitTaskDraftPromotedEvent(draftId, task_id, originalInput, services);
  }

  return handleGhCreate(inputWithDefaults, task_id, writer, services, ghSync);
}

export async function tasksCancelRoute(
  req: Request,
  task_id: string,
  writer: TaskWriter,
  _ghSync?: GhTaskSyncService, // status sync now enqueued by TaskWriter.cancel; kept for signature symmetry
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = CancelTaskRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  try {
    const result = writer.cancel({ task_id, ...parsed.data });
    return json(result);
  } catch (err) {
    return mapTaskError(err);
  }
}

export async function tasksLinkGhRoute(
  req: Request,
  task_id: string,
  writer: TaskWriter,
  ghSync: GhTaskSyncService,
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = LinkGhRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  try {
    writer.linkGhIssue(task_id, parsed.data);
    ghSync.enqueueSyncLinkedTask(task_id);
    return json({
      task_id,
      gh_issue_url: buildGhIssueUrl(parsed.data.repo, parsed.data.issue_number),
      gh_state: "queued",
      last_sync_ts: null,
      gh_sync_status: "queued",
    });
  } catch (err) {
    return mapTaskError(err);
  }
}

export function tasksUnlinkGhRoute(_req: Request, task_id: string, writer: TaskWriter): Response {
  try {
    writer.unlinkGhIssue(task_id);
    return json({ ok: true });
  } catch (err) {
    return mapTaskError(err);
  }
}

export async function tasksSyncGhNowRoute(
  req: Request,
  ghSync: GhTaskSyncService,
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = SyncGhRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  if (parsed.data.task_id) {
    const result = await ghSync.pushStatusNow(parsed.data.task_id);
    if (!result) {
      return json({
        linked: 0,
        pushed: 0,
        pulled: 0,
        errored: 0,
        skipped: false,
        results: [],
      });
    }
    const summary: GhTaskSyncSummary = {
      linked: 1,
      pushed: result.action === "pushed" ? 1 : 0,
      pulled: result.action === "pulled" ? 1 : 0,
      errored: result.action === "error" ? 1 : 0,
      skipped: false,
      results: [result],
    };
    return json(summary);
  }

  return json(await ghSync.syncAllLinkedTasks());
}

export async function tasksLeaseRoute(
  req: Request,
  writer: TaskWriter,
  _ghSync?: GhTaskSyncService, // status sync now enqueued by TaskWriter.next; kept for signature symmetry
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = LeaseTaskRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  try {
    const leased = await writer.next(parsed.data);
    if (!leased) {
      return noContent();
    }
    return json(leased);
  } catch (err) {
    return mapTaskError(err);
  }
}

export async function tasksHeartbeatRoute(
  req: Request,
  task_id: string,
  writer: TaskWriter,
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = HeartbeatTaskRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  try {
    const result = writer.heartbeat({ task_id, ...parsed.data });
    return json(result);
  } catch (err) {
    return mapTaskError(err);
  }
}

type CompletePrincipal = NonNullable<ReturnType<typeof getPrincipal>>;

function validateCompletePrincipal(
  principal: ReturnType<typeof getPrincipal>,
  hasLeaseId: boolean,
): { principal: CompletePrincipal } | { error: Response } {
  if (!principal) {
    return {
      error: json(
        {
          error: "unauthorized",
          message: "this route requires a bearer principal",
        },
        401,
      ),
    };
  }
  if (principal.kind === "worker" && !hasLeaseId) {
    return {
      error: json(
        {
          error: "worker_token_required",
          message: "this route requires a lease_id for worker-token principals",
        },
        403,
      ),
    };
  }
  return { principal };
}

function maybeQueueVerdictComment(
  ghSync: GhTaskSyncService | undefined,
  writer: TaskWriter,
  task_id: string,
  review_verdict: z.infer<typeof CompleteTaskRequestSchema>["review_verdict"],
): void {
  if (!ghSync || !review_verdict) return;
  const task = writer.get(task_id);
  if (task.gh_issue_repo && task.gh_issue_number) {
    ghSync.queueVerdictComment(task_id, review_verdict);
  }
}

export async function tasksCompleteRoute(
  req: Request,
  task_id: string,
  writer: TaskWriter,
  ghSync?: GhTaskSyncService,
  isolation?: WorkerHoldDb,
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = CompleteTaskRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  const auth = validateCompletePrincipal(getPrincipal(req), parsed.data.lease_id !== undefined);
  if ("error" in auth) return auth.error;
  const principal = auth.principal;

  try {
    // Positive allowlist: only the shared (operator/maestro) principal may
    // complete without a lease; any future principal kind must opt in here.
    if (principal.kind === "shared" && parsed.data.lease_id === undefined) {
      const refusal = leaselessCompleteIsolationRefusal(req, isolation);
      if (refusal) return refusal;
      const result = writer.completeWithoutLease(
        { task_id, ...parsed.data },
        principalActor(principal),
      );
      return json(result);
    }
    if (parsed.data.lease_id === undefined) {
      return json(
        {
          error: "lease_id_required",
          message: "complete requires lease_id for this principal",
        },
        400,
      );
    }
    const result = writer.complete({ task_id, ...parsed.data, lease_id: parsed.data.lease_id });
    maybeQueueVerdictComment(ghSync, writer, task_id, parsed.data.review_verdict);
    return json(result);
  } catch (err) {
    return mapTaskError(err);
  }
}

/**
 * #713 r16: a leaseless completion is refused from a t1 ambient (see
 * t1AmbientRouteRefusal). Without the isolation read surface the route cannot
 * resolve the ambient, so a request that declares one fails closed.
 */
function leaselessCompleteIsolationRefusal(
  req: Request,
  isolation: WorkerHoldDb | undefined,
): Response | null {
  if (isolation !== undefined) {
    return t1AmbientRouteRefusal(req, isolation, "a leaseless task completion");
  }
  if (ambientHandoffIdFromRequest(req) === undefined) return null;
  return json(
    {
      error: {
        code: "isolation_required",
        message:
          "a leaseless task completion that declares an ambient handoff cannot be checked here",
      },
    },
    409,
  );
}

export async function tasksFailRoute(
  req: Request,
  task_id: string,
  writer: TaskWriter,
  ghSync?: GhTaskSyncService,
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = FailTaskRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  try {
    const result = writer.fail({ task_id, ...parsed.data });
    if (ghSync) {
      const task = writer.get(task_id);
      if (task.gh_issue_repo && task.gh_issue_number) {
        ghSync.queueDispatchFailureComment(task_id, parsed.data.reason);
      }
    }
    return json(result);
  } catch (err) {
    return mapTaskError(err);
  }
}

export async function tasksCommentGhRoute(
  req: Request,
  task_id: string,
  ghSync: GhTaskSyncService,
): Promise<Response> {
  const raw = await bodyJson(req);
  if (raw === null) return invalidInput([{ message: "request body was not valid JSON" }]);

  const parsed = CommentGhRequestSchema.safeParse(raw);
  if (!parsed.success) return invalidInput(parsed.error.issues);

  try {
    const out = await ghSync.postManualComment(task_id, parsed.data.body);
    if (!out) {
      return json({ error: "task_not_linked_gh", task_id }, 409);
    }
    return json(out);
  } catch (err) {
    const msg = errorMessage(err).toLowerCase();
    if (
      msg.includes("github client unavailable") ||
      msg.includes("no such file or directory") ||
      msg.includes("command not found")
    ) {
      return json({ error: "github_client_unavailable" }, 503);
    }
    return mapTaskError(err);
  }
}

function principalActor(principal: NonNullable<ReturnType<typeof getPrincipal>>): string {
  if (principal.kind === "shared") return `shared:${principal.via}`;
  return `worker:${principal.worker_id}`;
}

function buildGhIssueUrl(repo: string, issue_number: number): string {
  return `https://github.com/${repo}/issues/${String(issue_number)}`;
}

export function conciseTitle(prompt: string): string {
  const collapsed = prompt.replaceAll(/\s+/g, " ").trim();
  if (!collapsed) return "task";

  const sentenceMatch = /^(.+?[.!?])(?:\s|$)/.exec(collapsed);
  if (sentenceMatch?.[1] !== undefined) {
    const sentence = sentenceMatch[1].trim();
    if (sentence.length <= 100) return sentence;
  }

  if (collapsed.length <= 100) return collapsed;

  const truncated = collapsed.slice(0, 100);
  const lastSpace = truncated.lastIndexOf(" ");
  const cut = lastSpace > 0 ? truncated.slice(0, lastSpace) : truncated;
  return `${cut.trimEnd()}…`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message;
  return String(err);
}
