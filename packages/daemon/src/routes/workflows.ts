import type { IsolationRequirement } from "@penumbra/api-contract";
import type {
  AgentChatConfigLike,
  Registry,
  TemplateVarContext,
  Trigger,
  WorkflowCtx,
  WorkflowSpec,
} from "@penumbra/workflows";

import {
  type ChainStartRequest,
  extractStumblesFromSession,
  type ExtractStumblesInput,
  resolveProjectScope,
  type Services,
  type SessionEventKind,
  TaskDraftPayloadSchema,
  workflowReport,
} from "@penumbra/core";
import {
  buildWorkflowCtx,
  composeRecall,
  computeStateMetrics,
  evaluateStateThresholds,
  evaluateTriggerEvent,
  executeWorkflow,
} from "@penumbra/workflows";
import { resolve } from "node:path";

import {
  acceptCodexDelivery,
  admitCodexLifecycle,
  claimCodexContinuity,
  type CodexIngress,
  CodexIngressSchema,
  releaseCodexContinuity,
  snapshotCodexIngress,
} from "../workflows/hook-ingress.js";
import {
  hydrateSessionHandoffTemplateCtx,
  recordContinuitySessionEvents,
  sessionStampFromBodyPrefix,
} from "../workflows/session-stamp.js";
import { json } from "./_helpers.js";
import { admissionDrainGuard } from "./admission-drain.js";
import { chainStartFromInput } from "./chains.js";
import { conversationsCancelRoute } from "./conversations.js";
import { withAmbientExpiringCredit } from "./expiring-credit-withhold.js";
import { inferenceScopeOf, withAmbientInferenceScope } from "./inference-scope.js";
import {
  ambientHandoffIdFromRequest,
  ambientStarterRequirement,
  DRAFT_REQUIREMENT_ID_PREFIX,
  recordIsolationRequirement,
  sessionContentRequirement,
  strongestIsolationRequirement,
  withAmbientIsolationRequirement,
} from "./isolation-requirement.js";
import { workflowRunKindRefusal } from "./non-git-start-guard.js";
import { lookupSessionStart } from "./sessions.js";
import { inspectWorktreeForHandoff, type WorktreeInspection } from "./worktree-inspection.js";
const SESSION_START_FALLBACK_MS = 8 * 60 * 60 * 1000;

const MAX_EVENTS_SCANNED_DEFAULT = 500;
const EVENT_TIME_WINDOW_MS_DEFAULT = 86_400_000;
const SESSION_HANDOFF_DRAFT_RESULT_MAX_BYTES = 64 * 1024;

export const MAX_DRAFTS_PER_SESSION = 20;

function resolveSessionStart(
  db: import("bun:sqlite").Database | undefined,
  sessionId: string | null | undefined,
  now: number,
): string {
  if (sessionId && db) {
    const stored = lookupSessionStart(db, sessionId);
    if (stored) return stored;
  }
  return new Date(now - SESSION_START_FALLBACK_MS).toISOString();
}

// The Services interface in @penumbra/core types workflowRegistry with the default
// `WorkflowRegistry<unknown, unknown>` because core can't depend on the workflows
// package. Cast to the concrete Registry at the route boundary so spec types flow.
function getRegistry(services: Services): Registry | undefined {
  return services.workflowRegistry as Registry | undefined;
}

function warnRegistryUnavailable(services: Services, route: string): void {
  services.log.warn(
    { route, workflow_registry: "unavailable" },
    "workflow registry unset; returning benign empty response",
  );
}

// Services typed agentchatConfig has a different agent element shape (strict
// fields) than the AgentChatConfigLike workflows accepts (Record<string,unknown>[]).
// Adapt at the route boundary via a single typed helper.
function asAgentChatConfigLike(cfg: Services["agentchatConfig"] | undefined): AgentChatConfigLike {
  return cfg ?? {};
}

type InputSchemaIssue = {
  path?: readonly PropertyKey[];
  message?: string;
  expected?: unknown;
};

type InputSchemaLike = {
  safeParse: (
    input: unknown,
  ) =>
    | { success: true; data: unknown }
    | { success: false; error: { issues: readonly InputSchemaIssue[] } };
};

function isInputSchemaLike(schema: unknown): schema is InputSchemaLike {
  return (
    typeof schema === "object" &&
    schema !== null &&
    typeof (schema as { safeParse?: unknown }).safeParse === "function"
  );
}

function invalidArgs(issues: readonly InputSchemaIssue[]): Response {
  return json(
    {
      error: {
        code: "invalid_args",
        message: "workflow input validation failed",
        issues: issues.map((issue) => ({
          path: Array.isArray(issue.path)
            ? issue.path.map((part) => (typeof part === "number" ? part : String(part)))
            : [],
          message: issue.message ?? "invalid input",
          expected: issue.expected,
        })),
      },
    },
    400,
  );
}

function untrustedCwd(): Response {
  return json({ error: { code: "untrusted_cwd" } }, 400);
}

function serializeErrorRedacted(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const redacted: Record<string, unknown> = { name: error.name, message: error.message };
    const code = (error as { code?: unknown }).code;
    if (code !== undefined) redacted.code = code;
    return redacted;
  }
  return { message: String(error) };
}

function serializeError(error: unknown): Record<string, unknown> {
  if (process.env.PENUMBRA_DEBUG_ERRORS === "1" && error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return serializeErrorRedacted(error);
}

const SYNTHETIC_PROJECT_ID_WARNING =
  "workflow project_id resolved to synthetic git-id; consider adding to projects.yaml";

type WorkflowScopeResolution =
  | { ok: true; project: string; repoRoot: string }
  | { ok: false; response: Response };

function resolveWorkflowScopeOrReject(cwd: string, services: Services): WorkflowScopeResolution {
  const scope = resolveProjectScope({
    cwd,
    registry: services.projectRegistry,
  });
  if (scope.kind === "global") return { ok: false, response: untrustedCwd() };
  if (scope.kind === "registry_unavailable") {
    services.log.error(
      { cwd, resolved_project_id: scope.project_id, repo_root: scope.repo_root },
      "project registry is unavailable while resolving workflow scope",
    );
    return {
      ok: false,
      response: json(
        {
          error: {
            code: "registry_unavailable",
            message: "project registry is unavailable; cannot resolve workflow scope",
          },
        },
        503,
      ),
    };
  }
  if (scope.kind === "no_match") {
    services.log.warn(
      { cwd, resolved_project_id: scope.project_id, repo_root: scope.repo_root },
      SYNTHETIC_PROJECT_ID_WARNING,
    );
  }
  return { ok: true, project: scope.project_id, repoRoot: scope.repo_root };
}

function validateWorkflowArgs(
  entry: { source: "markdown" | "ts"; inputSchema?: unknown },
  rawArgs: Record<string, unknown>,
): { ok: true; args: Record<string, unknown> } | { ok: false; response: Response } {
  if (entry.source !== "ts" || !isInputSchemaLike(entry.inputSchema)) {
    return { ok: true, args: rawArgs };
  }
  const parsed = entry.inputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return { ok: false, response: invalidArgs(parsed.error.issues) };
  }
  return { ok: true, args: parsed.data as Record<string, unknown> };
}

function resolveRunTimeoutMs(args: Record<string, unknown>): number | undefined {
  const raw = args.run_timeout_ms;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) return undefined;
  return raw;
}

function extractWorkflowRunRuntimeControls(rawArgs: Record<string, unknown>): {
  args: Record<string, unknown>;
  runTimeoutMs: number | undefined;
} {
  const args = { ...rawArgs };
  delete args.run_timeout_ms;
  return { args, runTimeoutMs: resolveRunTimeoutMs(rawArgs) };
}

type WorkflowRunsRegistryWithLifecycle = NonNullable<Services["workflowRuns"]> & {
  setPersistenceStatus(
    workflowRunId: string,
    status: "pending" | "persisted" | "persistence_failed",
  ): void;
  setExecutionRecord(
    workflowRunId: string,
    record: {
      status: "running" | "completed" | "failed";
      started_at: number;
      finished_at?: number;
      result?: unknown;
      error?: unknown;
    },
  ): void;
};

function fileTaskDraftObservation(
  services: Services,
  input: {
    sessionId: string;
    projectId: string | null;
    prompt: string;
    affects_projects: string[];
    evidence: { conv_ids: string[]; commits: string[]; files: string[]; session_id: string };
    provenance?: {
      filing_path: string;
      session_id: string;
      extractor_version: string;
      filtered_by: string[];
    };
    ambientIsolationRequirement?: IsolationRequirement;
  },
): Promise<void> {
  const machineId = services.machineId.get();
  const draftId = services.uuid();
  const maybePayload: Record<string, unknown> = {
    draft_id: draftId,
    prompt: input.prompt,
    affects_projects: input.affects_projects,
    evidence: input.evidence,
    auto_ok: false,
    filed_by_agent: "session-summarize-stop-hook",
    filed_via: "stop_hook",
    parent_draft_id: null,
  };
  if (input.provenance) {
    maybePayload.provenance = input.provenance;
  }
  let payloadJson: ReturnType<typeof TaskDraftPayloadSchema.parse>;
  try {
    payloadJson = TaskDraftPayloadSchema.parse(maybePayload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    services.log.error(
      { err: msg, session_id: input.sessionId },
      "session-summarize task draft payload invalid",
    );
    return Promise.resolve();
  }

  const event = {
    event_id: services.uuid(),
    ts: new Date().toISOString(),
    ingest_ts: new Date().toISOString(),
    source: "daemon" as const,
    source_detail: "workflow:session-summarize",
    project_id: input.projectId,
    user_id: "penumbra",
    machine_id: machineId,
    session_id: input.sessionId,
    event_type: "task_draft" as const,
    lane: "unknown" as const,
    provider: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    latency_ms: null,
    request_id: null,
    payload_json: payloadJson,
    payload_summary: input.prompt.slice(0, 240),
    origin: "unknown" as const,
  };
  // #713 r9: the trigger caller's ambient requirement rides onto the fresh
  // draft under the namespaced draft key, matching the observations route.
  // #713 r16: the draft and its stamp commit together, so a failed stamp
  // never leaves an unstamped draft behind.
  const writeDraft = (): void => {
    services.t0Writer.write(event);
    if (input.ambientIsolationRequirement === "t1_required") {
      recordIsolationRequirement(
        services,
        DRAFT_REQUIREMENT_ID_PREFIX + draftId,
        "t1_required",
        services.clock().toISOString(),
      );
    }
  };
  const db = (services as { db?: Services["db"] }).db;
  if (db === undefined) writeDraft();
  else db.transaction(writeDraft)();
  return Promise.resolve();
}

type T0EventRow = {
  source: string;
  event_type: string;
  payload_json: string | null;
};

function buildEventReader(
  services: Services,
  timeCutoff: string,
  maxEvents: number,
): ((sessionId: string) => T0EventRow[]) | undefined {
  // Some callers (tests, transcript-only fallback paths) construct a Services
  // mock without a db handle. Guard the runtime presence even though the type
  // declares db non-optional.
  const db = (services as { db?: Services["db"] }).db;
  if (!db) return undefined;
  return (sessionId: string): T0EventRow[] => {
    // #713 r15: the window bounds and orders by the server-assigned ingest_ts,
    // never the caller-supplied ts. A planted event could otherwise hold its
    // place in the window indefinitely (ts far in the future) or crowd the
    // scan cap with events dated far in the past; ingest_ts is written by the
    // daemon at normalize time and indexed.
    const rows = db
      .query(
        `SELECT source, event_type, payload_json
           FROM t0_events
          WHERE session_id = ? AND ingest_ts >= ?
            AND (source_detail IS NULL OR source_detail NOT LIKE 'workflow:%')
          ORDER BY ingest_ts ASC, event_id ASC
          LIMIT ?`,
      )
      .all(sessionId, timeCutoff, maxEvents + 1) as T0EventRow[];
    if (rows.length > maxEvents) {
      services.log.warn(
        { session_id: sessionId, limit: maxEvents, total: rows.length },
        "session-summarize event scan exceeded cap; truncating",
      );
      return rows.slice(0, maxEvents);
    }
    return rows;
  };
}

async function fileOneStumbleDraft(
  filer: typeof fileTaskDraftObservation,
  services: Services,
  sessionId: string,
  project: string,
  candidate: {
    prompt: string;
    affects_projects: string[];
    evidence: { conv_ids: string[]; commits: string[]; files: string[]; session_id: string };
  },
  provenance: {
    filing_path: string;
    session_id: string;
    extractor_version: string;
    filtered_by: string[];
  },
  ambientIsolationRequirement?: IsolationRequirement,
): Promise<void> {
  try {
    await filer(services, {
      sessionId,
      projectId: project !== "unknown" ? project : null,
      prompt: candidate.prompt,
      affects_projects: candidate.affects_projects,
      evidence: candidate.evidence,
      provenance,
      ...(ambientIsolationRequirement !== undefined ? { ambientIsolationRequirement } : {}),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    services.log.error(
      { err: msg, session_id: sessionId },
      "session-summarize stumble filing failed",
    );
  }
}

export async function fileSessionSummarizeStumbles(opts: {
  services: Services;
  sessionId: string;
  project: string;
  extractor?: typeof extractStumblesFromSession;
  filer?: typeof fileTaskDraftObservation;
  eventReader?: ExtractStumblesInput["dispatch_events_query"];
  ambientIsolationRequirement?: IsolationRequirement;
}): Promise<void> {
  const extractor = opts.extractor ?? extractStumblesFromSession;
  const filer = opts.filer ?? fileTaskDraftObservation;
  // #713 r15: the window is anchored on the server clock, the same clock that
  // stamps ingest_ts, so caller-supplied ts values never widen it.
  const now = opts.services.clock().getTime();
  const timeCutoff = new Date(now - EVENT_TIME_WINDOW_MS_DEFAULT).toISOString();
  const maxEvents = MAX_EVENTS_SCANNED_DEFAULT;

  const eventReader = opts.eventReader ?? buildEventReader(opts.services, timeCutoff, maxEvents);
  try {
    const candidates = await extractor({
      session_id: opts.sessionId,
      dispatch_events_query: eventReader,
      default_project: opts.project,
      allowed_sources: ["mcp", "transcript", "agentchat"],
      allowed_event_types: ["agent-prompt", "agent-response", "user-prompt"],
      max_events_scanned: maxEvents,
      event_time_window_ms: EVENT_TIME_WINDOW_MS_DEFAULT,
    } as ExtractStumblesInput);

    const capped = candidates.slice(0, MAX_DRAFTS_PER_SESSION);
    if (candidates.length > MAX_DRAFTS_PER_SESSION) {
      const dropped = candidates.slice(MAX_DRAFTS_PER_SESSION);
      const droppedHeuristics = dropped.map((c) => c.prompt.slice(0, 60)).join("; ");
      opts.services.log.warn(
        {
          session_id: opts.sessionId,
          total: candidates.length,
          cap: MAX_DRAFTS_PER_SESSION,
          dropped_count: dropped.length,
          dropped_heuristics: droppedHeuristics,
        },
        "session-summarize stumble drafts exceeded session cap; keeping first N",
      );
    }

    const provenance = {
      filing_path: "stop_hook",
      session_id: opts.sessionId,
      extractor_version: "v1",
      filtered_by: ["source_allowlist", "type_allowlist", "time_window"],
    };

    // #713 r15: the drafts' requirement keys off the content's provenance,
    // merged strongest-wins with the trigger caller's ambient. Observations
    // written under a t1 ambient record a session provenance stamp at the
    // observations boundary, so a constrained caller planting text into this
    // session escalates these drafts instead of the summary filing them
    // unconstrained. The db guard mirrors buildEventReader: Services mocks
    // in tests may carry no db handle.
    const db = (opts.services as { db?: Services["db"] }).db;
    // #713 r16: sessionContentRequirement also merges every handoff whose
    // conversation_id is this session, so writers that record no stamp (the
    // worker's captured agent responses, chains from before the stamp) still
    // escalate.
    const contentProvenance =
      db === undefined ? null : sessionContentRequirement(opts.services, opts.sessionId);
    const ambientRequirement = strongestIsolationRequirement(
      opts.ambientIsolationRequirement ?? null,
      contentProvenance,
    );

    for (const candidate of capped) {
      await fileOneStumbleDraft(
        filer,
        opts.services,
        opts.sessionId,
        opts.project,
        candidate,
        provenance,
        ambientRequirement ?? undefined,
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    opts.services.log.error(
      { err: msg, session_id: opts.sessionId },
      "session-summarize stumble extraction failed",
    );
  }
}

export function workflowsListRoute(_req: Request, services: Services): Promise<Response> {
  const reg = getRegistry(services);
  if (!reg) {
    warnRegistryUnavailable(services, "workflows/list");
    return Promise.resolve(json({ workflows: [], registry_unavailable: true }));
  }
  return Promise.resolve(
    json({
      workflows: reg.list().map((spec) => ({
        name: spec.name,
        description: spec.description,
        triggers: spec.triggers,
      })),
      errors: reg.errors,
    }),
  );
}

function buildAgentRegistryAdapter(
  agentRegistry: string[] | null,
): { listAgents: () => { name: string }[] } | undefined {
  if (!agentRegistry) return undefined;
  return { listAgents: (): { name: string }[] => agentRegistry.map((name) => ({ name })) };
}

type WorkflowRunBody = {
  name?: string;
  cwd?: string;
  session_id?: string | null;
  args?: Record<string, unknown>;
  wait?: boolean;
};

// executeWorkflow RESOLVES on a workflow-fn throw (packages/workflows/src/exec.ts:396-407),
// so the persist path must read the outcome instead of assuming success.
const FAILED_WORKFLOW_OUTCOMES = new Set(["run_error", "render_error", "gated_failure"]);

function workflowResultOutcome(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const outcome = (result as { outcome?: unknown }).outcome;
  return typeof outcome === "string" ? outcome : undefined;
}

function isFailedWorkflowResult(result: unknown): boolean {
  const outcome = workflowResultOutcome(result);
  return outcome !== undefined && FAILED_WORKFLOW_OUTCOMES.has(outcome);
}

async function persistRunResult(
  workflowRuns: WorkflowRunsRegistryWithLifecycle,
  workflowRunId: string,
  start: number,
  result: unknown,
): Promise<void> {
  if (isFailedWorkflowResult(result)) {
    // Keep the full ExecuteResult as the stored payload; only the status changes.
    await persistRunError(workflowRuns, workflowRunId, start, result);
    return;
  }
  workflowRuns.setExecutionRecord(workflowRunId, {
    status: "completed",
    started_at: start,
    finished_at: Date.now(),
    result,
  });
  try {
    await workflowRuns.recordResult(workflowRunId, result);
  } catch (err) {
    workflowRuns.setPersistenceStatus(workflowRunId, "persistence_failed");
    throw err;
  }
}

async function persistRunError(
  workflowRuns: WorkflowRunsRegistryWithLifecycle,
  workflowRunId: string,
  start: number,
  error: unknown,
): Promise<void> {
  workflowRuns.setExecutionRecord(workflowRunId, {
    status: "failed",
    started_at: start,
    finished_at: Date.now(),
    error,
  });
  try {
    await workflowRuns.recordError(workflowRunId, error);
  } catch (err) {
    workflowRuns.setPersistenceStatus(workflowRunId, "persistence_failed");
    throw err;
  }
}

type WorkflowRunPrepared = {
  ok: true;
  entry: NonNullable<ReturnType<Registry["getEntry"]>>;
  name: string;
  args: Record<string, unknown>;
  runTimeoutMs: number | undefined;
  cwd: string;
  body: WorkflowRunBody;
};

function prepareWorkflowRun(
  body: WorkflowRunBody | null,
  reg: Registry,
): WorkflowRunPrepared | { ok: false; response: Response } {
  const name = body?.name;
  if (!name)
    return {
      ok: false,
      response: json({ error: { code: "bad_request", message: "name required" } }, 400),
    };
  const entry = reg.getEntry(name);
  if (!entry)
    return {
      ok: false,
      response: json({ error: { code: "not_found", message: `workflow ${name} not found` } }, 404),
    };
  const cwd = body.cwd;
  if (typeof cwd !== "string" || cwd.trim().length === 0)
    return {
      ok: false,
      response: json(
        {
          error: {
            code: "cwd_required",
            message: "cwd required",
            hint: "cwd must be a non-empty string; pass an absolute cwd for the intended repo",
          },
        },
        400,
      ),
    };
  const runtimeControls = extractWorkflowRunRuntimeControls(body.args ?? {});
  const argsResult = validateWorkflowArgs(entry, runtimeControls.args);
  if (!argsResult.ok) return { ok: false, response: argsResult.response };
  const args = {
    ...argsResult.args,
    ...(body.session_id ? { session_id: body.session_id } : {}),
  };
  return {
    ok: true,
    entry,
    name,
    args,
    runTimeoutMs: runtimeControls.runTimeoutMs,
    cwd,
    body,
  };
}

function attachRunPersistHandlers(
  runPromise: Promise<WorkflowExecutionResult>,
  workflowRuns: WorkflowRunsRegistryWithLifecycle | undefined,
  workflowRunId: string | null,
  start: number,
  services: Services,
  onSuccess?: (result: WorkflowExecutionResult) => void | Promise<void>,
): void {
  void runPromise
    .then(
      async (result: WorkflowExecutionResult) => {
        await onSuccess?.(result);
        if (workflowRunId && workflowRuns) {
          await persistRunResult(workflowRuns, workflowRunId, start, result);
        }
      },
      async (error: unknown) => {
        if (workflowRunId && workflowRuns) {
          await persistRunError(workflowRuns, workflowRunId, start, error);
        }
      },
    )
    .catch((err: unknown) => {
      services.log.error(
        {
          component: "workflow_run_persist",
          workflow_run_id: workflowRunId,
          err: serializeError(err),
        },
        "workflow_run persistence failed",
      );
    });
}

interface AmbientExecOpts {
  ambientIsolationRequirement?: IsolationRequirement;
  ambientHandoffId?: string;
}

/**
 * #713: the ambient isolation raise for a run/trigger started on a caller's
 * behalf, as the exec-opts spread fragment. "none" is not worth carrying: it
 * constrains nothing. The declared ambient handoff id rides along so the
 * run's task sinks can re-declare it toward the daemon task-file route.
 */
function ambientRequirementExecOpts(req: Request, services: Services): AmbientExecOpts {
  const ambient = ambientStarterRequirement(req, services);
  const handoffId = ambientHandoffIdFromRequest(req);
  return {
    ...(ambient === null || ambient === "none" ? {} : { ambientIsolationRequirement: ambient }),
    ...(handoffId === undefined ? {} : { ambientHandoffId: handoffId }),
  };
}

/** The conditional-spread fragment that carries the ambient opts downward. */
function ambientExecOpts(opts: AmbientExecOpts): AmbientExecOpts {
  return {
    ...(opts.ambientIsolationRequirement === undefined
      ? {}
      : { ambientIsolationRequirement: opts.ambientIsolationRequirement }),
    ...(opts.ambientHandoffId === undefined ? {} : { ambientHandoffId: opts.ambientHandoffId }),
  };
}

type WorkflowExecOpts = {
  entry: NonNullable<ReturnType<Registry["getEntry"]>>;
  services: Services;
  cwd: string;
  project: string;
  repoRoot: string;
  args: Record<string, unknown>;
  runTimeoutMs: number | undefined;
  templateCtx: TemplateVarContext;
  agentRegistry: { listAgents: () => { name: string }[] } | undefined;
  workflowRunId: string | null;
  sessionId: string;
  progressIdentity: {
    project: string;
    sessionId: string | null;
    userId: string;
    machineId: string;
    workflowRunId: string | null;
  };
  observationCtx?: { sessionId?: string | null; projectId?: string | null };
  /**
   * #713: the isolation requirement the run's starter is under. Raised onto
   * every chain the workflow context starts, strongest-wins, so a constrained
   * dispatch cannot spawn an unconstrained child through a workflow.
   */
  ambientIsolationRequirement?: IsolationRequirement;
  /** #713: the run starter's declared ambient handoff, carried onto task sinks. */
  ambientHandoffId?: string;
};

type WorkflowExecutionResult = Awaited<ReturnType<typeof executeWorkflow>>;

// Leave room below Bun.serve's 255s idle timeout for the fallback handle.
// This bounds the execution wait, after recall composition.
const WORKFLOW_RUN_WAIT_DEADLINE_MS = 240_000;
const WORKFLOW_RUN_WAIT_TIMED_OUT = Symbol("workflow_run_wait_deadline");

function resolveWorkflowRunWaitDeadlineMs(): number {
  const raw = process.env.PENUMBRA_WORKFLOW_RUN_WAIT_DEADLINE_MS;
  const parsed = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return WORKFLOW_RUN_WAIT_DEADLINE_MS;
  return Math.min(Math.floor(parsed), WORKFLOW_RUN_WAIT_DEADLINE_MS);
}

async function raceWorkflowRunDeadline(
  runPromise: Promise<WorkflowExecutionResult>,
  deadlineMs: number,
): Promise<WorkflowExecutionResult | typeof WORKFLOW_RUN_WAIT_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runPromise,
      new Promise<typeof WORKFLOW_RUN_WAIT_TIMED_OUT>((resolveTimedOut) => {
        timer = setTimeout(() => {
          resolveTimedOut(WORKFLOW_RUN_WAIT_TIMED_OUT);
        }, deadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function buildWorkflowRunTemplateCtx(opts: {
  services: Services;
  sessionId: string | null;
  start: number;
  project: string;
  args: Record<string, unknown>;
  repoRoot: string;
}): TemplateVarContext {
  return {
    now: (): Date => new Date(),
    project: opts.project,
    sessionStart: resolveSessionStart(opts.services.db, opts.sessionId, opts.start),
    tz: process.env.TZ ?? "UTC",
    args: opts.args,
    repoRoot: opts.repoRoot,
    sessionId: opts.sessionId,
  };
}

function resolveWorkflowTemplateCtx(opts: {
  name: string;
  entry: NonNullable<ReturnType<Registry["getEntry"]>>;
  templateCtx: TemplateVarContext;
  repoRoot: string;
}): TemplateVarContext {
  return hydrateSessionHandoffTemplateCtx({
    name: opts.name,
    spec: opts.entry.spec,
    templateCtx: opts.templateCtx,
    repoRoot: opts.repoRoot,
  }).templateCtx;
}

function buildWorkflowRunExecOpts(opts: {
  prepared: WorkflowRunPrepared;
  services: Services;
  project: string;
  repoRoot: string;
  templateCtx: TemplateVarContext;
  agentRegistry: { listAgents: () => { name: string }[] } | undefined;
  workflowRunId: string | null;
  ambientIsolationRequirement?: IsolationRequirement;
  ambientHandoffId?: string;
}): WorkflowExecOpts {
  return {
    entry: opts.prepared.entry,
    services: opts.services,
    cwd: opts.prepared.cwd,
    project: opts.project,
    repoRoot: opts.repoRoot,
    args: opts.prepared.args,
    runTimeoutMs: opts.prepared.runTimeoutMs,
    templateCtx: opts.templateCtx,
    agentRegistry: opts.agentRegistry,
    workflowRunId: opts.workflowRunId,
    ...ambientExecOpts(opts),
    sessionId: "daemon-direct",
    progressIdentity: {
      project: opts.project,
      sessionId: "daemon-direct",
      userId: "penumbra",
      machineId: process.env.HOSTNAME ?? "unknown",
      workflowRunId: opts.workflowRunId,
    },
  };
}

function buildRunContinuityRecorder(opts: {
  services: Services;
  sessionId: string | null;
  cwd: string;
  project: string;
  entry: NonNullable<ReturnType<Registry["getEntry"]>>;
}): (result: WorkflowExecutionResult) => void {
  return (result: WorkflowExecutionResult): void => {
    recordContinuitySessionEvents({
      services: opts.services,
      sessionId: opts.sessionId,
      transcriptPath: null,
      cwd: opts.cwd,
      project: opts.project,
      specName: opts.entry.spec.name,
      artifacts: result.artifacts,
      trigger: "run",
    });
  };
}

async function persistWaitedWorkflowRun(opts: {
  workflowRuns: WorkflowRunsRegistryWithLifecycle | undefined;
  workflowRunId: string | null;
  start: number;
  services: Services;
  result: WorkflowExecutionResult;
}): Promise<void> {
  if (!opts.workflowRunId || !opts.workflowRuns) return;
  try {
    await persistRunResult(opts.workflowRuns, opts.workflowRunId, opts.start, opts.result);
  } catch (err) {
    opts.services.log.error(
      {
        component: "workflow_run_persist",
        workflow_run_id: opts.workflowRunId,
        err: serializeError(err),
      },
      "workflow_run wait:true persistence failed; returning result to caller",
    );
  }
}

type DaemonWorkflowCtx = WorkflowCtx & {
  chainStart: (input: ChainStartRequest) => Promise<Response> | Response;
};

function buildDaemonTsWorkflowCtx(opts: WorkflowExecOpts): DaemonWorkflowCtx {
  const chainStart = (input: ChainStartRequest): Promise<Response> | Response =>
    chainStartFromInput(
      {
        ...withAmbientInferenceScope(
          withAmbientExpiringCredit(
            withAmbientIsolationRequirement(input, opts.ambientIsolationRequirement ?? null),
            opts.services,
            opts.ambientHandoffId,
          ),
          opts.ambientHandoffId === undefined
            ? null
            : inferenceScopeOf(opts.services, opts.ambientHandoffId),
        ),
        workflow_run_id: opts.workflowRunId ?? undefined,
      },
      opts.services,
      { applyMaestroBudgetGate: true, allowCwdOverride: true },
    );
  const base = buildWorkflowCtx({
    services: opts.services,
    cwd: opts.cwd,
    storageRoot: opts.services.storageRoot,
    project: opts.project,
    agentchatConfig: asAgentChatConfigLike(opts.services.agentchatConfig),
    args: opts.args,
    workflowRunId: opts.workflowRunId,
    progressIdentity: opts.progressIdentity,
    chainStart,
    chainCancel: async (conversationId) => {
      const response = conversationsCancelRoute(
        new Request(`http://localhost/conversations/${conversationId}/cancel`, {
          method: "POST",
        }),
        conversationId,
        opts.services,
      );
      if (!response.ok) {
        const body = await response.text();
        throw new Error(`conversation cancel failed (${String(response.status)}): ${body}`);
      }
    },
    runTimeoutMs: opts.runTimeoutMs,
  });
  return {
    ...base,
    db: () => opts.services.db,
    worktreeInspect: async (handoffId): Promise<WorktreeInspection | null> => {
      const result = await inspectWorktreeForHandoff(opts.services, handoffId, {
        expectedProjectId: opts.project,
        deadline: base.deadline,
      });
      return result.ok ? result.inspection : null;
    },
    chainStart: (input: ChainStartRequest): Promise<Response> | Response => {
      if (base.deadline().expired) {
        return new Response(
          JSON.stringify({
            error: { code: "run_deadline_expired", message: "workflow run deadline expired" },
          }),
          { status: 408, headers: { "content-type": "application/json" } },
        );
      }
      return chainStart(input);
    },
  };
}

async function composeWorkflowBundle(
  opts: Pick<
    WorkflowExecOpts,
    "entry" | "services" | "cwd" | "project" | "repoRoot" | "agentRegistry" | "templateCtx"
  >,
): Promise<Awaited<ReturnType<typeof composeRecall>>> {
  return await composeRecall({
    db: opts.services.db,
    embedder: opts.services.embedder,
    cwd: opts.cwd,
    repoRoot: opts.repoRoot,
    project: opts.project,
    sources: opts.entry.spec.recall,
    budgetTokens: opts.entry.spec.recall_budget_tokens,
    agentRegistry: opts.agentRegistry,
    templateCtx: opts.templateCtx,
    storageRoot: opts.services.storageRoot,
  });
}

// The run's scratch worktree is daemon-owned, not plugin-owned: release it
// whenever the run settles (success, workflow throw, timeout-fired settle)
// so a plugin that forgot to release — or died mid-run — doesn't leak a
// checkout until GC. liveDispatches inside the service defer teardown while
// post-run claims are still in flight.
function attachScratchRelease(
  runPromise: Promise<WorkflowExecutionResult>,
  services: Services,
  workflowRunId: string | null,
): void {
  if (workflowRunId === null) return;
  const release = async (): Promise<void> => {
    try {
      await services.scratchWorktrees.release(workflowRunId);
    } catch (err) {
      services.log.warn(
        { workflow_run_id: workflowRunId, err: String(err) },
        "scratch release after run end failed; GC sweep owns the dir now",
      );
    }
  };
  void runPromise.then(release, release);
}

function startWorkflowExecution(
  opts: WorkflowExecOpts,
  bundle: Awaited<ReturnType<typeof composeRecall>>,
): ReturnType<typeof executeWorkflow> {
  const {
    entry,
    services,
    cwd,
    project,
    repoRoot,
    args,
    templateCtx,
    workflowRunId,
    sessionId,
    observationCtx,
  } = opts;
  return executeWorkflow({
    spec: entry.spec,
    bundle,
    fn: entry.fn,
    ctx: entry.source === "ts" ? buildDaemonTsWorkflowCtx(opts) : undefined,
    storageRoot: services.storageRoot,
    captureCtx: {
      db: services.db,
      project,
      sessionId,
      userId: "penumbra",
      machineId: process.env.HOSTNAME ?? "unknown",
      workflowRunId,
    },
    repoRoot,
    observationCtx,
    templateCtx,
    ...ambientExecOpts(opts),
  });
}

export async function workflowsRunRoute(req: Request, services: Services): Promise<Response> {
  const reg = getRegistry(services);
  if (!reg)
    return json(
      { error: { code: "no_registry", message: "workflow registry not configured" } },
      500,
    );

  const body = (await req.json().catch(() => null)) as WorkflowRunBody | null;
  const prepared = prepareWorkflowRun(body, reg);
  if (!prepared.ok) return prepared.response;
  const { entry, name, args, cwd } = prepared;

  const scope = workflowRunKindRefusal(services, resolveWorkflowScopeOrReject(cwd, services), args);
  if (!scope.ok) return scope.response;
  const { project, repoRoot } = scope;

  const agentRegistry = buildAgentRegistryAdapter(services.agentRegistry);
  const workflowRuns = services.workflowRuns as WorkflowRunsRegistryWithLifecycle | undefined;
  const start = Date.now();
  const workflowRunId = workflowRuns?.register(name, project) ?? null;
  if (workflowRuns && workflowRunId === null) {
    return json(
      {
        error: { code: "capacity_exhausted", message: "workflow run registry capacity exhausted" },
      },
      503,
    );
  }
  const shouldWait = prepared.body.wait ?? false;
  try {
    const sessionId = prepared.body.session_id ?? null;
    const baseTemplateCtx = buildWorkflowRunTemplateCtx({
      services,
      sessionId,
      start,
      project,
      args,
      repoRoot,
    });
    const templateCtx = resolveWorkflowTemplateCtx({
      name,
      entry,
      templateCtx: baseTemplateCtx,
      repoRoot,
    });
    const execOpts = buildWorkflowRunExecOpts({
      prepared,
      services,
      project,
      repoRoot,
      templateCtx,
      agentRegistry,
      workflowRunId,
      ...ambientRequirementExecOpts(req, services),
    });
    const bundle = await composeWorkflowBundle(execOpts);
    const runPromise = startWorkflowExecution(execOpts, bundle);
    attachScratchRelease(runPromise, services, workflowRunId);
    const recordOnSuccess = buildRunContinuityRecorder({
      services,
      sessionId,
      cwd,
      project,
      entry,
    });
    if (shouldWait) {
      const raced = await raceWorkflowRunDeadline(runPromise, resolveWorkflowRunWaitDeadlineMs());
      if (raced === WORKFLOW_RUN_WAIT_TIMED_OUT) {
        attachRunPersistHandlers(
          runPromise,
          workflowRuns,
          workflowRunId,
          start,
          services,
          recordOnSuccess,
        );
        return json(
          {
            workflow_run_id: workflowRunId,
            started_at: start,
            status: "running",
            wait_deadline_exceeded: true,
          },
          202,
        );
      }
      recordOnSuccess(raced);
      await persistWaitedWorkflowRun({
        workflowRuns,
        workflowRunId,
        start,
        services,
        result: raced,
      });
      return json({ ...raced, workflow_run_id: workflowRunId });
    }
    attachRunPersistHandlers(
      runPromise,
      workflowRuns,
      workflowRunId,
      start,
      services,
      recordOnSuccess,
    );
    return json({ workflow_run_id: workflowRunId, started_at: start });
  } catch (error) {
    if (workflowRunId && workflowRuns) {
      await workflowRuns.recordError(workflowRunId, error);
    }
    throw error;
  }
}

export async function workflowsStatusRoute(req: Request, services: Services): Promise<Response> {
  const workflowRuns = services.workflowRuns;
  const body = (await req.json().catch(() => null)) as {
    workflow_run_id?: string;
    cwd?: string;
  } | null;
  if (!body?.workflow_run_id)
    return json({ error: { code: "bad_request", message: "workflow_run_id required" } }, 400);
  if (!workflowRuns)
    return json({ error: { code: "not_found", message: "workflow run not found" } }, 404);
  const info = workflowRuns.verify(body.workflow_run_id);
  if (!info) return json({ error: { code: "not_found", message: "workflow run not found" } }, 404);
  const scope = resolveWorkflowScopeOrReject(body.cwd ?? process.cwd(), services);
  if (!scope.ok) return scope.response;
  if (info.project_id !== scope.project) {
    return json({ error: { code: "not_found", message: "workflow run not found" } }, 404);
  }
  const status = await workflowRuns.getStatusLight(body.workflow_run_id);
  if (!status)
    return json({ error: { code: "not_found", message: "workflow run not found" } }, 404);
  return json(status);
}

type WorkflowWaitStatus = Awaited<
  ReturnType<NonNullable<Services["workflowRuns"]>["waitForResult"]>
>;

type WorkflowWaitBody = {
  workflow_run_id?: string;
  timeout_ms?: number;
  cwd?: string;
};

type WorkflowWaitPrepared = {
  ok: true;
  workflowRuns: NonNullable<Services["workflowRuns"]>;
  workflowRunId: string;
  timeoutMs: number;
};

function prepareWaitRequest(
  body: WorkflowWaitBody | null,
  services: Services,
): WorkflowWaitPrepared | { ok: false; response: Response } {
  const workflowRuns = services.workflowRuns;
  if (!body?.workflow_run_id)
    return {
      ok: false,
      response: json({ error: { code: "bad_request", message: "workflow_run_id required" } }, 400),
    };
  if (!workflowRuns)
    return {
      ok: false,
      response: json({ error: { code: "not_found", message: "workflow run not found" } }, 404),
    };
  const info = workflowRuns.verify(body.workflow_run_id);
  if (!info)
    return {
      ok: false,
      response: json({ error: { code: "not_found", message: "workflow run not found" } }, 404),
    };
  const scope = resolveWorkflowScopeOrReject(body.cwd ?? process.cwd(), services);
  if (!scope.ok) return { ok: false, response: scope.response };
  if (info.project_id !== scope.project) {
    return {
      ok: false,
      response: json({ error: { code: "not_found", message: "workflow run not found" } }, 404),
    };
  }
  const timeoutMs = body.timeout_ms ?? 300000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_800_000) {
    return {
      ok: false,
      response: json(
        { error: { code: "invalid_args", message: "timeout_ms must be between 1 and 1800000" } },
        400,
      ),
    };
  }
  return { ok: true, workflowRuns, workflowRunId: body.workflow_run_id, timeoutMs };
}

function buildWaitResponseBody(status: NonNullable<WorkflowWaitStatus>): Record<string, unknown> {
  const resultSerialized = status.result === undefined ? undefined : JSON.stringify(status.result);
  const errorSerialized = status.error === undefined ? undefined : JSON.stringify(status.error);
  const resultBytes = resultSerialized === undefined ? 0 : Buffer.byteLength(resultSerialized);
  const errorBytes = errorSerialized === undefined ? 0 : Buffer.byteLength(errorSerialized);
  const response: Record<string, unknown> = {
    status: status.status,
    started_at: status.started_at,
    finished_at: status.finished_at,
    result_bytes: resultBytes,
    error_bytes: errorBytes,
  };
  const outcome = workflowResultOutcome(status.result ?? status.error);
  if (outcome !== undefined) response.outcome = outcome;
  if (status.result !== undefined) response.result = status.result;
  if (status.error !== undefined) response.error = status.error;
  return response;
}

export async function workflowsWaitRoute(req: Request, services: Services): Promise<Response> {
  const body = (await req.json().catch(() => null)) as WorkflowWaitBody | null;
  const prepared = prepareWaitRequest(body, services);
  if (!prepared.ok) return prepared.response;
  const { workflowRuns, workflowRunId, timeoutMs } = prepared;

  let status: WorkflowWaitStatus;
  try {
    status = await workflowRuns.waitForResult(workflowRunId, timeoutMs);
  } catch (error) {
    if (error instanceof Error && error.message === "waiter_capacity_exhausted") {
      return json(
        { error: { code: "too_many_requests", message: "workflow wait limit reached" } },
        429,
      );
    }
    throw error;
  }
  if (!status) return json({ status: "timeout" });
  return json(buildWaitResponseBody(status));
}

type WorkflowTriggerBody = {
  event?: Trigger;
  cwd?: string;
  args?: Record<string, unknown>;
  hookContext?: { tool_name?: string | null; file_path?: string | null };
  transcript_path?: string | null;
  session_id?: string | null;
  related_session_id?: string | null;
  ref_path?: string | null;
  ingress?: CodexIngress;
};

type RawWorkflowTriggerBody = Omit<WorkflowTriggerBody, "ingress"> & { ingress?: unknown };

function validateLegacyCodexControlArgs(
  args: Record<string, unknown> | undefined,
): Response | null {
  if (!args) return null;
  const issues: InputSchemaIssue[] = [];
  if (Object.hasOwn(args, "ingress")) {
    issues.push({ path: ["ingress"], message: "reserved for authenticated Codex ingress" });
  }
  if (args.harness === "codex") {
    issues.push({ path: ["harness"], message: "reserved for authenticated Codex ingress" });
  }
  return issues.length > 0 ? invalidArgs(issues) : null;
}

function parseTriggerIngress(body: RawWorkflowTriggerBody):
  | { ok: true; body: WorkflowTriggerBody; ingress: CodexIngress | null }
  | {
      ok: false;
      response: Response;
    } {
  if (body.ingress === undefined) {
    const argsError = validateLegacyCodexControlArgs(body.args);
    if (argsError) return { ok: false, response: argsError };
    const { ingress: _ingress, ...legacyBody } = body;
    return { ok: true, body: legacyBody, ingress: null };
  }
  const parsed = CodexIngressSchema.safeParse(body.ingress);
  if (!parsed.success) {
    return {
      ok: false,
      response: json(
        {
          error: {
            code: "bad_request",
            message: "ingress failed schema validation",
            field_errors: parsed.error.issues.map((issue) => ({
              path: ["ingress", ...issue.path],
              message: issue.message,
            })),
          },
        },
        400,
      ),
    };
  }
  const ingress = snapshotCodexIngress(parsed.data);
  return { ok: true, body: { ...body, ingress }, ingress };
}

function triggerEventIdentity(event: Trigger): string {
  return event.kind === "lifecycle" ? event.event : event.kind;
}

function codexReservedArgs(opts: {
  ingress: CodexIngress | null;
  sessionId: string | null;
  project: string;
  transcriptPath: string | null;
}): Record<string, unknown> {
  if (!opts.ingress) return {};
  return {
    ingress: { ...opts.ingress },
    harness: opts.ingress.harness,
    role: opts.ingress.role,
    lineage: opts.ingress.lineage,
    provenance: opts.ingress.provenance,
    is_child: opts.ingress.is_child,
    parent_session_id: opts.ingress.parent_session_id,
    agent_id: opts.ingress.agent_id,
    agent_type: opts.ingress.agent_type,
    source: opts.ingress.source,
    turn_id: opts.ingress.turn_id,
    tool_use_id: opts.ingress.tool_use_id,
    delivery_id: opts.ingress.delivery_id,
    session_id: opts.sessionId,
    project_id: opts.project,
    transcript_path: opts.transcriptPath,
    transcript_format: opts.ingress.transcript_format,
  };
}

function sessionEventKindForTrigger(event: Trigger): SessionEventKind | null {
  if (event.kind !== "lifecycle") return null;
  switch (event.event) {
    case "session-start":
      return "session.start";
    case "pre-compact":
      return "session.pre_compact";
    case "stop":
      return "session.stop";
    case "session-end":
      return "session.end";
    case "post-tool-use":
    case "pre-tool-use":
    case "user-prompt-submit":
      return null;
    default:
      return null;
  }
}

function recordWorkflowTriggerSessionEvent(opts: {
  services: Services;
  body: WorkflowTriggerBody;
  cwd: string;
  project: string;
}): void {
  const event = opts.body.event;
  if (!event) return;
  const kind = sessionEventKindForTrigger(event);
  if (!kind) return;
  try {
    opts.services.sessionEventLog.record({
      session_id: opts.body.session_id ?? null,
      related_session_id: opts.body.related_session_id ?? null,
      project_id: opts.project !== "unknown" ? opts.project : null,
      cwd: opts.cwd,
      transcript_path: opts.body.transcript_path ?? null,
      ref_path: opts.body.ref_path ?? null,
      kind,
      ts: opts.services.clock().toISOString(),
      meta: {
        hookContext: opts.body.hookContext ?? null,
        ingress: opts.body.ingress ?? null,
      },
    });
  } catch (err) {
    // Deliberate fail-open: telemetry-write failure must never break hook round-trip.
    opts.services.log.warn({ err, kind }, "session event ingest failed; continuing workflow hook");
  }
}

const SESSION_EVENT_META_MAX_BYTES = 8192;

type ContinuationNoteRecall = {
  path: string;
  body: string;
};

function continuationNoteFromBundle(
  bundle: Awaited<ReturnType<typeof composeRecall>>,
): ContinuationNoteRecall | null {
  const raw = bundle.byKey["latest_continuation_note"];
  if (typeof raw !== "object" || raw === null) return null;
  const note = raw as { path?: unknown; body?: unknown };
  if (typeof note.path !== "string" || note.path.length === 0) return null;
  if (typeof note.body !== "string") return null;
  return { path: note.path, body: note.body };
}

function relatedSessionIdFromContinuationNote(body: string): string | null {
  return sessionStampFromBodyPrefix(body);
}

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  let end = value.length;
  while (Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes && end > 0) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function bootPickupMeta(
  firstMoves: unknown,
  log?: { warn(fields: Record<string, unknown>, message: string): void },
): Record<string, unknown> | null {
  const meta: Record<string, unknown> = { first_moves: firstMoves ?? null };
  try {
    if (Buffer.byteLength(JSON.stringify(meta), "utf8") <= SESSION_EVENT_META_MAX_BYTES) {
      return meta;
    }
    const firstMovesBlob = JSON.stringify(firstMoves ?? null);
    let budget = SESSION_EVENT_META_MAX_BYTES - 128;
    while (budget > 0) {
      const compact: Record<string, unknown> = {
        first_moves: truncateUtf8ToBytes(firstMovesBlob, budget),
        first_moves_truncated: true,
      };
      if (Buffer.byteLength(JSON.stringify(compact), "utf8") <= SESSION_EVENT_META_MAX_BYTES) {
        return compact;
      }
      budget -= 256;
    }
    return { first_moves: "", first_moves_truncated: true };
  } catch (err) {
    log?.warn(
      { err, kind: "continuity.boot_pickup" },
      "boot pickup session event meta serialization failed; recording without meta",
    );
    return null;
  }
}

function recordBootPickupSessionEvent(opts: {
  services: Services;
  body: WorkflowTriggerBody;
  cwd: string;
  project: string;
  bundle: Awaited<ReturnType<typeof composeRecall>>;
}): boolean {
  if (opts.body.event?.kind !== "lifecycle" || opts.body.event.event !== "session-start") {
    return false;
  }
  const note = continuationNoteFromBundle(opts.bundle);
  if (!note) return false;
  try {
    opts.services.sessionEventLog.record({
      session_id: opts.body.session_id ?? null,
      related_session_id: relatedSessionIdFromContinuationNote(note.body),
      project_id: opts.project !== "unknown" ? opts.project : null,
      cwd: opts.cwd,
      transcript_path: opts.body.transcript_path ?? null,
      ref_path: note.path,
      kind: "continuity.boot_pickup",
      ts: opts.services.clock().toISOString(),
      meta: bootPickupMeta(opts.bundle.byKey["session_first_moves"], opts.services.log),
    });
  } catch (err) {
    opts.services.log.warn(
      { err, kind: "continuity.boot_pickup" },
      "boot pickup session event ingest failed; continuing workflow hook",
    );
    return false;
  }
  return true;
}

type SessionHandoffDraftResult = {
  draft_id: string;
  handoff_id: string;
  draft_path: string;
  skeleton_path: string;
  sections: number;
};

function parseSessionHandoffDraftResult(runResult: unknown): SessionHandoffDraftResult | null {
  if (typeof runResult !== "object" || runResult === null) return null;
  const record = runResult as Record<string, unknown>;
  const draftId = record.draft_id;
  const handoffId = record.handoff_id;
  const draftPath = record.draft_path;
  const skeletonPath = record.skeleton_path;
  const sections = record.sections;
  if (
    typeof draftId !== "string" ||
    typeof handoffId !== "string" ||
    typeof draftPath !== "string" ||
    typeof skeletonPath !== "string" ||
    typeof sections !== "number" ||
    !Number.isSafeInteger(sections) ||
    sections <= 0
  ) {
    return null;
  }
  return {
    draft_id: draftId,
    handoff_id: handoffId,
    draft_path: resolve(draftPath),
    skeleton_path: resolve(skeletonPath),
    sections,
  };
}

function runResultTooLarge(runResult: unknown): boolean {
  try {
    return (
      Buffer.byteLength(JSON.stringify(runResult), "utf8") > SESSION_HANDOFF_DRAFT_RESULT_MAX_BYTES
    );
  } catch {
    return true;
  }
}

function draftWasPublished(draft: SessionHandoffDraftResult, artifacts: string[]): boolean {
  const tmpPath = `${draft.draft_path}.tmp-${draft.draft_id}`;
  return artifacts.some((artifact) => {
    const resolved = resolve(artifact);
    return resolved === draft.draft_path || resolved === tmpPath;
  });
}

function stampDraftComposedEventId(services: Services, draftId: string, eventId: number): void {
  services.db
    .prepare(
      `UPDATE session_note_drafts
       SET composed_event_id = ?
       WHERE draft_id = ?`,
    )
    .run(eventId, draftId);
}

function recordDraftComposedSessionEvent(opts: {
  services: Services;
  body: WorkflowTriggerBody;
  cwd: string;
  project: string;
  specName: string;
  artifacts: string[];
  runResult?: unknown;
}): void {
  if (opts.specName !== "session-handoff-draft") return;
  if (runResultTooLarge(opts.runResult)) {
    opts.services.log.warn(
      {
        kind: "continuity.draft_composed",
        max_bytes: SESSION_HANDOFF_DRAFT_RESULT_MAX_BYTES,
      },
      "session-handoff-draft run result ignored because it exceeds the parse size guard",
    );
    return;
  }
  const draft = parseSessionHandoffDraftResult(opts.runResult);
  if (!draft) return;
  if (!draftWasPublished(draft, opts.artifacts)) return;
  try {
    const eventId = opts.services.sessionEventLog.record({
      session_id: opts.body.session_id ?? null,
      related_session_id: null,
      project_id: opts.project !== "unknown" ? opts.project : null,
      cwd: opts.cwd,
      transcript_path: opts.body.transcript_path ?? null,
      ref_path: draft.draft_path,
      kind: "continuity.draft_composed",
      ts: opts.services.clock().toISOString(),
      meta: {
        draft_id: draft.draft_id,
        handoff_id: draft.handoff_id,
        sections: draft.sections,
        skeleton_path: draft.skeleton_path,
      },
    });
    stampDraftComposedEventId(opts.services, draft.draft_id, eventId);
  } catch (err) {
    opts.services.log.warn(
      { err, kind: "continuity.draft_composed" },
      "continuity draft event ingest failed; continuing workflow hook",
    );
  }
}

function filterMatchedByLifecycle(
  matched: WorkflowSpec[],
  lifecycleEvent: string | undefined,
  toolName: string | undefined,
): WorkflowSpec[] {
  return matched.filter((spec) => {
    for (const trigger of spec.triggers) {
      if (trigger.kind !== "lifecycle") continue;
      if (trigger.event !== lifecycleEvent) continue;
      const filter = trigger.filter;
      if (!filter?.tool_name) return true;
      if (typeof toolName !== "string") return false;
      return filter.tool_name.includes(toolName);
    }
    return false;
  });
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Preserve matched trigger execution while grandfathering its pre-existing complexity.
async function executeMatchedTriggerSpec(opts: {
  spec: WorkflowSpec;
  entry: NonNullable<ReturnType<Registry["getEntry"]>>;
  body: WorkflowTriggerBody;
  sessionIdFromBody: string | null;
  filePathFromBody: string | null;
  cwd: string;
  project: string;
  repoRoot: string;
  services: Services;
  additionalContextParts: string[];
  bootPickupRecorded: { value: boolean };
  workflowRunId?: string | null;
  retainRun?: boolean;
  ambientIsolationRequirement?: IsolationRequirement;
  ambientHandoffId?: string;
}): Promise<Response | undefined> {
  const {
    spec,
    entry,
    body,
    sessionIdFromBody,
    filePathFromBody,
    cwd,
    project,
    repoRoot,
    services,
    additionalContextParts,
  } = opts;
  const rawArgs = body.args ?? {};
  const argsResult = validateWorkflowArgs(entry, rawArgs);
  if (!argsResult.ok) return argsResult.response;
  const args = {
    ...argsResult.args,
    ...(sessionIdFromBody ? { session_id: sessionIdFromBody } : {}),
    ...(typeof body.transcript_path === "string" && body.transcript_path.length > 0
      ? { transcript_path: body.transcript_path }
      : {}),
    repo_root: repoRoot,
    ...codexReservedArgs({
      ingress: body.ingress ?? null,
      sessionId: sessionIdFromBody,
      project,
      transcriptPath: body.transcript_path ?? null,
    }),
  };
  const start = Date.now();
  const sessionStart = resolveSessionStart(services.db, sessionIdFromBody, start);
  const baseTemplateCtx: TemplateVarContext = {
    now: (): Date => new Date(),
    project,
    sessionStart,
    tz: process.env.TZ ?? "UTC",
    cwd,
    repoRoot,
    filePath: filePathFromBody ?? undefined,
    args,
    sessionId: sessionIdFromBody,
  };
  const templateCtx = resolveWorkflowTemplateCtx({
    name: spec.name,
    entry,
    templateCtx: baseTemplateCtx,
    repoRoot,
  });
  const agentRegistry = buildAgentRegistryAdapter(services.agentRegistry);
  const workflowRuns = services.workflowRuns as WorkflowRunsRegistryWithLifecycle | undefined;
  const ownsRegistration = opts.workflowRunId === undefined;
  const workflowRunId = ownsRegistration
    ? (workflowRuns?.register(spec.name, project) ?? null)
    : (opts.workflowRunId ?? null);
  if (ownsRegistration && workflowRuns && workflowRunId === null) {
    return json(
      {
        error: {
          code: "capacity_exhausted",
          message: "workflow run registry capacity exhausted",
        },
      },
      503,
    );
  }
  try {
    const execOpts: WorkflowExecOpts = {
      entry,
      services,
      cwd,
      project,
      repoRoot,
      args,
      runTimeoutMs: resolveRunTimeoutMs(args),
      templateCtx,
      agentRegistry,
      workflowRunId,
      ...ambientExecOpts(opts),
      sessionId: "hook-trigger",
      progressIdentity: {
        project,
        sessionId: "hook-trigger",
        userId: "penumbra",
        machineId: process.env.HOSTNAME ?? "unknown",
        workflowRunId,
      },
      observationCtx: {
        sessionId: sessionIdFromBody,
        projectId: project !== "unknown" ? project : null,
      },
    };
    const bundle = await composeWorkflowBundle(execOpts);
    if (!opts.bootPickupRecorded.value) {
      opts.bootPickupRecorded.value = recordBootPickupSessionEvent({
        services,
        body,
        cwd,
        project,
        bundle,
      });
    }
    const result = await startWorkflowExecution(execOpts, bundle);
    recordContinuitySessionEvents({
      services,
      sessionId: sessionIdFromBody,
      transcriptPath: body.transcript_path ?? null,
      cwd,
      project,
      specName: spec.name,
      artifacts: result.artifacts,
      trigger: "hook",
    });
    recordDraftComposedSessionEvent({
      services,
      body,
      cwd,
      project,
      specName: spec.name,
      artifacts: result.artifacts,
      runResult: result.runResult,
    });
    if (result.sessionReminder) additionalContextParts.push(result.sessionReminder);
    if (opts.retainRun && workflowRunId && workflowRuns) {
      await persistRunResult(workflowRuns, workflowRunId, start, result);
    }
  } catch (error) {
    if (!opts.retainRun || !workflowRunId || !workflowRuns) throw error;
    await persistRunError(workflowRuns, workflowRunId, start, error);
    services.log.error(
      {
        component: "workflow_hook_detached",
        workflow_run_id: workflowRunId,
        err: serializeError(error),
      },
      "detached hook workflow failed",
    );
  } finally {
    if (!opts.retainRun && workflowRunId) workflowRuns?.unregister(workflowRunId);
  }
  return undefined;
}

function selectMatchedSpecs(
  reg: Registry,
  triggerEvent: Trigger,
  hookContext: WorkflowTriggerBody["hookContext"],
): WorkflowSpec[] {
  const lifecycleEvent = triggerEvent.kind === "lifecycle" ? triggerEvent.event : undefined;
  const toolName = typeof hookContext?.tool_name === "string" ? hookContext.tool_name : undefined;
  return filterMatchedByLifecycle(
    evaluateTriggerEvent(reg, triggerEvent),
    lifecycleEvent,
    toolName,
  );
}

async function runAllMatchedTriggerSpecs(opts: {
  reg: Registry;
  matched: WorkflowSpec[];
  body: WorkflowTriggerBody;
  sessionIdFromBody: string | null;
  filePathFromBody: string | null;
  cwd: string;
  project: string;
  repoRoot: string;
  services: Services;
  additionalContextParts: string[];
  bootPickupRecorded: { value: boolean };
  ambientIsolationRequirement?: IsolationRequirement;
  ambientHandoffId?: string;
}): Promise<Response | undefined> {
  // session-handoff must publish the skeleton before session-handoff-draft reads it.
  for (const spec of [...opts.matched].sort((a, b) => a.name.localeCompare(b.name))) {
    const entry = opts.reg.getEntry(spec.name);
    if (!entry) continue;
    const earlyResponse = await executeMatchedTriggerSpec({
      spec,
      entry,
      body: opts.body,
      sessionIdFromBody: opts.sessionIdFromBody,
      filePathFromBody: opts.filePathFromBody,
      cwd: opts.cwd,
      project: opts.project,
      repoRoot: opts.repoRoot,
      services: opts.services,
      additionalContextParts: opts.additionalContextParts,
      bootPickupRecorded: opts.bootPickupRecorded,
      ...ambientExecOpts(opts),
    });
    if (earlyResponse) return earlyResponse;
  }
  return undefined;
}

const CODEX_DETACHED_WORKFLOWS = new Set([
  "session-handoff",
  "session-handoff-draft",
  "session-memory-sweep",
]);

// Detached hook runs are new background work, so a drain refuses the delivery
// before it is deduplicated; the hook can redeliver once the drain lifts.
function detachedTriggerAdmissionDrainGuard(
  services: Services,
  reg: Registry,
  triggerEvent: Trigger,
  body: WorkflowTriggerBody,
  ingress: CodexIngress | null,
): Response | null {
  if (!ingress || !admitCodexLifecycle(ingress)) return null;
  if (triggerEvent.kind === "lifecycle" && triggerEvent.event === "session-end") return null;
  const wouldDetach = selectMatchedSpecs(reg, triggerEvent, body.hookContext).some((spec) =>
    CODEX_DETACHED_WORKFLOWS.has(spec.name),
  );
  return wouldDetach ? admissionDrainGuard(services) : null;
}

function validateMatchedTriggerArgs(
  reg: Registry,
  matched: WorkflowSpec[],
  body: WorkflowTriggerBody,
): Response | null {
  for (const spec of matched) {
    const entry = reg.getEntry(spec.name);
    if (!entry) continue;
    const result = validateWorkflowArgs(entry, body.args ?? {});
    if (!result.ok) return result.response;
  }
  return null;
}

function registerDetachedTriggerRuns(opts: {
  specs: WorkflowSpec[];
  project: string;
  workflowRuns: WorkflowRunsRegistryWithLifecycle;
}):
  | { ok: true; runs: { spec: WorkflowSpec; workflowRunId: string }[] }
  | {
      ok: false;
      response: Response;
    } {
  const runs: { spec: WorkflowSpec; workflowRunId: string }[] = [];
  for (const spec of opts.specs) {
    const workflowRunId = opts.workflowRuns.register(spec.name, opts.project);
    if (workflowRunId !== null) {
      runs.push({ spec, workflowRunId });
      continue;
    }
    for (const run of runs) opts.workflowRuns.unregister(run.workflowRunId);
    return {
      ok: false,
      response: json(
        {
          error: {
            code: "capacity_exhausted",
            message: "workflow run registry capacity exhausted",
          },
        },
        503,
      ),
    };
  }
  return { ok: true, runs };
}

function launchDetachedTriggerRuns(opts: {
  reg: Registry;
  runs: { spec: WorkflowSpec; workflowRunId: string }[];
  body: WorkflowTriggerBody;
  sessionIdFromBody: string | null;
  filePathFromBody: string | null;
  cwd: string;
  project: string;
  repoRoot: string;
  services: Services;
  continuityKey: string | null;
  ambientIsolationRequirement?: IsolationRequirement;
  ambientHandoffId?: string;
}): void {
  const task = async (): Promise<void> => {
    const bootPickupRecorded = { value: false };
    try {
      for (const run of opts.runs) {
        const entry = opts.reg.getEntry(run.spec.name);
        if (!entry) continue;
        await executeMatchedTriggerSpec({
          spec: run.spec,
          entry,
          body: opts.body,
          sessionIdFromBody: opts.sessionIdFromBody,
          filePathFromBody: opts.filePathFromBody,
          cwd: opts.cwd,
          project: opts.project,
          repoRoot: opts.repoRoot,
          services: opts.services,
          additionalContextParts: [],
          bootPickupRecorded,
          workflowRunId: run.workflowRunId,
          retainRun: true,
          ...ambientExecOpts(opts),
        });
      }
    } finally {
      if (opts.continuityKey) releaseCodexContinuity(opts.continuityKey);
    }
  };
  void task().catch((error: unknown) => {
    opts.services.log.error(
      { component: "workflow_hook_detached", err: serializeError(error) },
      "detached hook workflow sequence failed",
    );
  });
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Preserve the workflow trigger route while grandfathering its pre-existing complexity.
export async function workflowsTriggerRoute(req: Request, services: Services): Promise<Response> {
  const reg = getRegistry(services);
  if (!reg) {
    warnRegistryUnavailable(services, "workflows/trigger");
    return json({ matched: [], additionalContext: null, registry_unavailable: true });
  }
  const rawBody = (await req.json().catch(() => null)) as RawWorkflowTriggerBody | null;
  if (!rawBody?.event) {
    return json({ error: { code: "bad_request", message: "event required" } }, 400);
  }
  const triggerEvent = rawBody.event;
  const cwd = rawBody.cwd ?? process.cwd();
  const scope = resolveWorkflowScopeOrReject(cwd, services);
  if (!scope.ok) return scope.response;
  const { project, repoRoot } = scope;
  const parsedIngress = parseTriggerIngress(rawBody);
  if (!parsedIngress.ok) return parsedIngress.response;
  const { body, ingress } = parsedIngress;
  const draining = detachedTriggerAdmissionDrainGuard(services, reg, triggerEvent, body, ingress);
  if (draining) return draining;
  const sessionIdFromBody = body.session_id ?? null;
  const filePathFromBody =
    typeof body.hookContext?.file_path === "string" ? body.hookContext.file_path : null;

  if (
    ingress &&
    !acceptCodexDelivery({
      ingress,
      sessionId: sessionIdFromBody,
      event: triggerEventIdentity(triggerEvent),
      now: services.clock().getTime(),
    })
  ) {
    return json({ matched: [], additionalContext: null, duplicate: true });
  }
  recordWorkflowTriggerSessionEvent({ services, body, cwd, project });

  let matched = selectMatchedSpecs(reg, triggerEvent, body.hookContext);
  if (
    ingress &&
    (!admitCodexLifecycle(ingress) ||
      (triggerEvent.kind === "lifecycle" && triggerEvent.event === "session-end"))
  ) {
    matched = [];
  }
  const argsError = validateMatchedTriggerArgs(reg, matched, body);
  if (argsError) return argsError;

  const detached = ingress
    ? matched
        .filter((spec) => CODEX_DETACHED_WORKFLOWS.has(spec.name))
        .sort((a, b) => a.name.localeCompare(b.name))
    : [];
  const inline =
    detached.length > 0
      ? matched.filter((spec) => !CODEX_DETACHED_WORKFLOWS.has(spec.name))
      : matched;

  const additionalContextParts: string[] = [];
  const bootPickupRecorded = { value: false };
  // #713: matched workflows start chains on the trigger's behalf, so they
  // inherit the trigger caller's ambient isolation requirement.
  const ambientOpts = ambientRequirementExecOpts(req, services);
  const earlyResponse = await runAllMatchedTriggerSpecs({
    reg,
    matched: inline,
    body,
    sessionIdFromBody,
    filePathFromBody,
    cwd,
    project,
    repoRoot,
    services,
    additionalContextParts,
    bootPickupRecorded,
    ...ambientOpts,
  });
  if (earlyResponse) return earlyResponse;

  if (inline.some((spec) => spec.name === "session-summarize") && sessionIdFromBody) {
    await fileSessionSummarizeStumbles({
      services,
      sessionId: sessionIdFromBody,
      project,
      ...(ambientOpts.ambientIsolationRequirement !== undefined
        ? { ambientIsolationRequirement: ambientOpts.ambientIsolationRequirement }
        : {}),
    });
  }

  let coalesced = false;
  let workflowRunIds: string[] = [];
  if (ingress && detached.length > 0) {
    const continuity = claimCodexContinuity(ingress, sessionIdFromBody);
    if (!continuity.claimed) {
      coalesced = true;
    } else {
      const workflowRuns = services.workflowRuns as WorkflowRunsRegistryWithLifecycle | undefined;
      if (!workflowRuns) {
        if (continuity.key) releaseCodexContinuity(continuity.key);
        return json(
          {
            error: {
              code: "workflow_run_registry_unavailable",
              message: "detached hook workflows require the workflow run registry",
            },
          },
          503,
        );
      }
      const registered = registerDetachedTriggerRuns({
        specs: detached,
        project,
        workflowRuns,
      });
      if (!registered.ok) {
        if (continuity.key) releaseCodexContinuity(continuity.key);
        return registered.response;
      }
      workflowRunIds = registered.runs.map((run) => run.workflowRunId);
      launchDetachedTriggerRuns({
        reg,
        runs: registered.runs,
        body,
        sessionIdFromBody,
        filePathFromBody,
        cwd,
        project,
        repoRoot,
        services,
        continuityKey: continuity.key,
        ...ambientOpts,
      });
    }
  }

  const additionalContext = additionalContextParts.length
    ? additionalContextParts.join("\n\n")
    : null;
  return json({
    matched: matched.map((s) => s.name),
    additionalContext,
    ...(workflowRunIds.length > 0 ? { workflow_run_ids: workflowRunIds } : {}),
    ...(coalesced ? { coalesced: true } : {}),
  });
}

type WorkflowStatsRow = { workflow_name: string; [key: string]: unknown };
type WorkflowOutcomeRow = { ts: string; event_type: string; payload_json: string | null };

export function workflowsHistoryRoute(req: Request, services: Services): Promise<Response> {
  const url = new URL(req.url);
  const name = url.searchParams.get("name");
  if (!name)
    return Promise.resolve(json({ error: { code: "bad_request", message: "name required" } }, 400));
  const db = services.db;
  const stats =
    (db.query("SELECT * FROM workflow_stats WHERE workflow_name = ?").get(name) as
      | WorkflowStatsRow
      | undefined) ?? null;
  const recent = db
    .query(
      `SELECT ts, event_type, payload_json FROM t0_events WHERE event_type = 'workflow.outcome' AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.workflow_name') END = ? ORDER BY ts DESC LIMIT 20`,
    )
    .all(name) as WorkflowOutcomeRow[];
  return Promise.resolve(json({ stats, recent }));
}

function parseWorkflowReportWindow(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error("window_hours must be an integer from 1 to 2160");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 2160) {
    throw new Error("window_hours must be an integer from 1 to 2160");
  }
  return value;
}

export function workflowsReportRoute(req: Request, services: Services): Promise<Response> {
  const url = new URL(req.url);
  const projectId = url.searchParams.get("project_id");
  if (projectId !== null && projectId.length === 0) {
    return Promise.resolve(
      json(
        {
          error: {
            code: "validation_error",
            message: "project_id must be nonempty when provided",
          },
        },
        400,
      ),
    );
  }
  let windowHours: number | undefined;
  try {
    windowHours = parseWorkflowReportWindow(url.searchParams.get("window_hours"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Promise.resolve(json({ error: { code: "validation_error", message } }, 400));
  }
  return Promise.resolve(
    json(workflowReport(services.db, { window_hours: windowHours, project_id: projectId })),
  );
}

export async function workflowsSuggestRoute(req: Request, services: Services): Promise<Response> {
  const reg = getRegistry(services);
  if (!reg) {
    warnRegistryUnavailable(services, "workflows/suggest");
    return json({
      suggestions: [],
      metrics: {
        "queue-idle-min": 0,
        "time-since-last-handoff-min": 0,
        "pending-handoffs": 0,
        "commits-since-last-handoff": 0,
      },
      registry_unavailable: true,
    });
  }
  const body = (await req.json().catch(() => ({}))) as { now?: string };
  const now = body.now ? new Date(body.now) : new Date();
  const metrics = computeStateMetrics({ db: services.db, now: (): Date => now });
  const suggestions = evaluateStateThresholds(reg, metrics).map((s) => ({
    name: s.name,
    description: s.description,
    triggers: s.triggers,
  }));
  return json({ suggestions, metrics });
}
