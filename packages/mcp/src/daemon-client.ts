import type {
  Attribution,
  ChainStartResponse,
  RegistrarCreateRequest,
  RegistrarDetail,
  RegistrarEvent,
  RegistrarEventInput,
  RegistrarListResponse,
  SessionEventsListResponse,
  SessionEventsQuery,
  SessionNoteApproveRequest,
  SessionNoteApproveResponse,
  SessionNoteDraftsListResponse,
  SessionNoteDraftsQuery,
} from "@penumbra/api-contract";
import type {
  AgentRankOutput,
  Basis,
  ChainStartRequest,
  DispatchReliabilityReport,
  FleetLatencyOutput,
  MaestroSessionRecord,
  PlanRecord,
  PlanTaskRecord,
  PressureResult,
  QuotaStatusOutput,
  RecallResult,
  RecentCostOutput,
  T0EventInput,
} from "@penumbra/core";
import type { z } from "zod";

import { IDEMPOTENCY_KEY_HEADER } from "@penumbra/api-contract";
import { RecallRequestSchema } from "@penumbra/core";

import { ambientHandoffHeaders } from "./ambient-handoff.js";

type RecallInput = z.input<typeof RecallRequestSchema>;

export interface StaticDaemonClientOpts {
  baseUrl: string;
  token: string;
}
export interface DynamicDaemonClientOpts {
  resolve: () => { baseUrl: string; token: string };
}
export type DaemonClientOpts = StaticDaemonClientOpts | DynamicDaemonClientOpts;

export interface HandoffShape {
  handoff_id: string;
  status: string;
  conversation_id: string;
  error_message?: string | null;
  [key: string]: unknown;
}

export class DaemonHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message);
  }
}

/**
 * Default per-request wall-clock deadline for short daemon calls (ms).
 * Long-poll routes (POST /workflows/wait, up to 1_800_000 ms) deliberately pass
 * no deadline and keep owning their own budget.
 */
export const DEFAULT_DAEMON_REQUEST_TIMEOUT_MS = 60_000;

/** #715: sent as the Idempotency-Key header; the daemon honours it per PENUMBRA_START_IDEMPOTENCY. */
export interface StartIdempotencyOptions {
  idempotencyKey?: string;
}

export interface DaemonRequestOptions {
  /**
   * Per-request wall-clock deadline in ms. Omitted / non-finite / non-positive
   * leaves the request unbounded: Bun's client fetch applies no default
   * timeout, so such a request is capped only by the daemon's own Bun.serve
   * idleTimeout (packages/daemon/src/serve.ts:1499, 255s).
   */
  timeoutMs?: number;
}

export interface DaemonFetchOptions extends DaemonRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * Build the AbortSignal for a daemon request, or undefined when the caller
 * declared no deadline. Mirrors packages/core/src/routing/aa-client.ts:112.
 */
export function daemonRequestSignal(timeoutMs: number | undefined): AbortSignal | undefined {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  return AbortSignal.timeout(timeoutMs);
}

type DispatchLandPollBody = {
  status?: string;
  result?: unknown;
  error?: unknown;
};

type DispatchLandPollOutcome = { status: "continue" } | { status: "done"; result: unknown };

export class DaemonClient {
  private readonly resolve: () => { baseUrl: string; token: string };

  constructor(opts: DaemonClientOpts) {
    if ("resolve" in opts) {
      this.resolve = (): { baseUrl: string; token: string } => {
        const cfg = opts.resolve();
        return { baseUrl: cfg.baseUrl.replace(/\/$/, ""), token: cfg.token };
      };
    } else {
      const cached = { baseUrl: opts.baseUrl.replace(/\/$/, ""), token: opts.token };
      this.resolve = (): { baseUrl: string; token: string } => cached;
    }
  }

  /**
   * The one outbound HTTP boundary for the daemon. Every request — including
   * streaming-independent one-offs that cannot use get/post because they
   * accept 202 or 204 — goes through here so the ambient handoff declaration
   * cannot be dropped by a hand-written fetch.
   */
  async fetchDaemon(path: string, opts: DaemonFetchOptions = {}): Promise<Response> {
    const { baseUrl, token } = this.resolve();
    return await fetch(`${baseUrl}${path}`, {
      ...(opts.method === undefined ? {} : { method: opts.method }),
      headers: {
        ...(opts.headers ?? {}),
        ...ambientHandoffHeaders(),
        ...this.authHeaders(token),
      },
      ...(opts.body === undefined ? {} : { body: opts.body }),
      signal: daemonRequestSignal(opts.timeoutMs),
    });
  }

  async observe(event: T0EventInput): Promise<{ event_id: string }> {
    return await this.post("/observations", event);
  }

  async taskDraftsPending(req: {
    latest_event_type: "task_draft" | "task_draft_escalation";
    project_id: string;
    limit?: number;
  }): Promise<{ drafts: unknown[] }> {
    const params = new URLSearchParams();
    params.set("latest_event_type", req.latest_event_type);
    params.set("project_id", req.project_id);
    if (req.limit !== undefined) params.set("limit", String(req.limit));
    return await this.get(`/task-drafts/pending?${params.toString()}`);
  }

  async taskDraftsPendingEscalations(req: {
    project_id: string;
    limit?: number;
  }): Promise<{ escalations: unknown[] }> {
    const params = new URLSearchParams();
    params.set("project_id", req.project_id);
    if (req.limit !== undefined) params.set("limit", String(req.limit));
    return await this.get(`/task-drafts/pending-escalations?${params.toString()}`);
  }

  async recall(req: RecallInput): Promise<{ results: RecallResult[] }> {
    return await this.post("/recall", req);
  }

  async memorySearch(req: unknown): Promise<unknown> {
    return await this.post("/memory/search", req);
  }

  async memoryVerify(req: {
    memory_id: string;
    claimed_by?: string;
    by?: string;
    reason?: string;
    session_id?: string;
    basis: Basis;
  }): Promise<unknown> {
    return await this.post("/memory/verify", req);
  }
  async memoryWriteT2(req: {
    title: string;
    body: string;
    slug: string;
    hook: string;
    sub_kind?: string | null;
    cc_kind?: string | null;
    why?: string | null;
    source_quote?: string | null;
    obs_type?: string | null;
    durability?: string | null;
    is_episodic?: boolean | null;
    project_id?: string | null;
    session_id?: string;
  }): Promise<unknown> {
    return await this.post("/memory/write", req);
  }
  async memoryVerifyAuthorize(req: unknown): Promise<unknown> {
    return await this.post("/memory-verify/authorize", req);
  }

  async memoryVerificationEvents(req: { memory_id: string; limit?: number }): Promise<unknown> {
    const params = new URLSearchParams();
    if (req.limit !== undefined) params.set("limit", String(req.limit));
    const qs = params.toString();
    return await this.get(
      `/memory/${encodeURIComponent(req.memory_id)}/verification_events${qs ? `?${qs}` : ""}`,
    );
  }

  async memoryTimeline(req: unknown): Promise<unknown> {
    return await this.post("/memory/timeline", req);
  }

  async memoryGet(req: unknown): Promise<unknown> {
    return await this.post("/memory/get", req);
  }

  async corpusBuild(req: unknown): Promise<unknown> {
    return await this.post("/memory/corpus/build", req);
  }

  async corpusQuery(req: unknown): Promise<unknown> {
    return await this.post("/memory/corpus/query", req);
  }

  async corpusList(): Promise<unknown> {
    return await this.post("/memory/corpus/list", {});
  }

  async memoryEfficacyRecent(req: {
    since?: string;
    limit?: number;
    include_raw?: boolean;
  }): Promise<unknown> {
    return await this.post("/memory/efficacy/recent", req);
  }

  async memoryEfficacyRebuild(req: { since?: string; source?: string }): Promise<unknown> {
    return await this.post("/memory/efficacy/rebuild", req);
  }

  async memoryEfficacyJobStatus(req: { job_id: string }): Promise<unknown> {
    return await this.get(`/memory/efficacy/job/${encodeURIComponent(req.job_id)}`);
  }

  async memoryEfficacyJobs(req: { limit?: number; status?: string }): Promise<unknown> {
    const params = new URLSearchParams();
    if (req.limit) params.set("limit", String(req.limit));
    if (req.status) params.set("status", req.status);
    const qs = params.toString();
    return await this.get(qs ? `/memory/efficacy/jobs?${qs}` : "/memory/efficacy/jobs");
  }

  async qualityStatus(req: {
    window_hours?: number;
    min_samples?: number;
    workflow_name?: string;
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (req.window_hours !== undefined) params.set("window_hours", String(req.window_hours));
    if (req.min_samples !== undefined) params.set("min_samples", String(req.min_samples));
    if (req.workflow_name !== undefined) params.set("workflow_name", req.workflow_name);
    const qs = params.toString();
    return await this.get(qs ? `/quality/status?${qs}` : "/quality/status");
  }

  async workflowList(): Promise<unknown> {
    return await this.get("/workflows/list");
  }

  async workflowRun(input: {
    name: string;
    cwd?: string;
    session_id?: string;
    args?: Record<string, unknown>;
    wait?: boolean;
  }): Promise<unknown> {
    return await this.post("/workflows/run", input);
  }

  async workflowStatus(input: { workflow_run_id: string; cwd?: string }): Promise<unknown> {
    // Returns the bounded light status shape (no inline result/error payload).
    return await this.post("/workflows/status", input);
  }

  async workflowWait(input: {
    workflow_run_id: string;
    timeout_ms?: number;
    cwd?: string;
  }): Promise<unknown> {
    return await this.post("/workflows/wait", input);
  }

  async workflowSuggest(input: { now?: string }): Promise<unknown> {
    return await this.post("/workflows/suggest", input);
  }

  async workflowHistory(input: { name: string }): Promise<unknown> {
    return await this.get(`/workflows/history?name=${encodeURIComponent(input.name)}`);
  }

  async workflowReport(input: { window_hours?: number; project_id?: string }): Promise<unknown> {
    const params = new URLSearchParams();
    if (input.window_hours !== undefined) params.set("window_hours", String(input.window_hours));
    if (input.project_id !== undefined) params.set("project_id", input.project_id);
    const qs = params.toString();
    return await this.get(
      qs ? `/workflows/report?${qs}` : "/workflows/report",
      {},
      {
        timeoutMs: DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
      },
    );
  }

  async planStart(req: { file_path: string }): Promise<{ plan_id: string; status: string }> {
    return await this.post("/plans", req);
  }

  async planList(req: { status?: string } = {}): Promise<{ plans: PlanRecord[] }> {
    const qs = req.status ? `?status=${encodeURIComponent(req.status)}` : "";
    return await this.get(`/plans${qs}`);
  }

  async planStatus(req: {
    plan_id: string;
  }): Promise<{ plan: PlanRecord; tasks: PlanTaskRecord[] }> {
    return await this.get(`/plans/${encodeURIComponent(req.plan_id)}`);
  }

  async planCancel(req: {
    plan_id: string;
  }): Promise<{ plan_id: string; status: string; cancelled_running_count?: number }> {
    return await this.post(`/plans/${encodeURIComponent(req.plan_id)}/cancel`, {});
  }

  async registrarCreate(req: RegistrarCreateRequest): Promise<{ registrar_id: string }> {
    return await this.post("/registrar", req);
  }

  async registrarAppend(req: {
    registrar_id: string;
    event: RegistrarEventInput;
  }): Promise<{ event: RegistrarEvent }> {
    return await this.post(`/registrar/${encodeURIComponent(req.registrar_id)}/events`, req.event);
  }

  async registrarList(): Promise<RegistrarListResponse> {
    return await this.get("/registrar");
  }

  async registrarStatus(req: { registrar_id: string }): Promise<RegistrarDetail> {
    return await this.get(`/registrar/${encodeURIComponent(req.registrar_id)}`);
  }

  async recallStatus(): Promise<unknown> {
    return await this.get("/memory/status");
  }

  async longLivedList(): Promise<unknown> {
    return await this.get("/long-lived");
  }

  async getFederationTools(
    agentId: string,
  ): Promise<{ tools: { name: string; description?: string; inputSchema?: unknown }[] }> {
    return await this.get(`/long-lived/agents/${encodeURIComponent(agentId)}/federation-tools`);
  }

  async mcpCall(req: {
    agent_id: string;
    tick_id: string;
    tool: string;
    args: unknown;
    _meta?: Record<string, unknown>;
  }): Promise<unknown> {
    return await this.post("/long-lived/mcp/call", req);
  }

  async longLivedGet(id: string): Promise<unknown> {
    return await this.get(`/long-lived/${encodeURIComponent(id)}`);
  }

  async longLivedPause(id: string): Promise<unknown> {
    return await this.post(`/long-lived/${encodeURIComponent(id)}/pause`, {});
  }

  async longLivedResume(id: string): Promise<unknown> {
    return await this.post(`/long-lived/${encodeURIComponent(id)}/resume`, {});
  }

  async longLivedRetire(id: string): Promise<unknown> {
    return await this.post(`/long-lived/${encodeURIComponent(id)}/retire`, {});
  }

  async longLivedTick(id: string): Promise<unknown> {
    return await this.post(`/long-lived/${encodeURIComponent(id)}/tick`, {});
  }

  async longLivedStateGet(id: string): Promise<unknown> {
    return await this.get(`/long-lived/${encodeURIComponent(id)}/state`);
  }

  async longLivedStateSet(id: string, partial: unknown): Promise<unknown> {
    return await this.post(`/long-lived/${encodeURIComponent(id)}/state`, { partial });
  }

  async dispatchRefine(message: string): Promise<{ refined: string }> {
    return await this.post("/dispatch/refine", { message });
  }

  async longLivedPendingActions(id: string, status?: string | null): Promise<unknown> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    return await this.get(`/long-lived/${encodeURIComponent(id)}/pending-actions${qs}`);
  }

  async longLivedApproveAction(action_id: string, decided_by?: string): Promise<unknown> {
    return await this.post(
      `/long-lived/pending-actions/${encodeURIComponent(action_id)}/approve`,
      decided_by === undefined ? {} : { decided_by },
    );
  }

  async longLivedRejectAction(
    action_id: string,
    reason?: string,
    decided_by?: string,
  ): Promise<unknown> {
    return await this.post(
      `/long-lived/pending-actions/${encodeURIComponent(action_id)}/reject`,
      decided_by === undefined && reason === undefined ? {} : { reason, decided_by },
    );
  }

  async longLivedInjectGoal(id: string, goal: string): Promise<unknown> {
    return await this.post(`/long-lived/${encodeURIComponent(id)}/inject-goal`, { goal });
  }

  async longLivedAudit(id: string, since?: number, limit?: number): Promise<unknown> {
    const qs = new URLSearchParams();
    if (since !== undefined) qs.set("since", String(since));
    if (limit !== undefined) qs.set("limit", String(limit));
    const q = qs.toString();
    return await this.get(
      q
        ? `/long-lived/${encodeURIComponent(id)}/audit?${q}`
        : `/long-lived/${encodeURIComponent(id)}/audit`,
    );
  }

  async longLivedTicks(id: string, since?: number, limit?: number): Promise<unknown> {
    const qs = new URLSearchParams();
    if (since !== undefined) qs.set("since", String(since));
    if (limit !== undefined) qs.set("limit", String(limit));
    const q = qs.toString();
    return await this.get(
      q
        ? `/long-lived/${encodeURIComponent(id)}/ticks?${q}`
        : `/long-lived/${encodeURIComponent(id)}/ticks`,
    );
  }

  async costRecent(req: { since?: string; project_id?: string | null }): Promise<RecentCostOutput> {
    const qs = new URLSearchParams();
    if (req.since) qs.set("since", req.since);
    if (req.project_id !== undefined && req.project_id !== null)
      qs.set("project_id", req.project_id);
    const q = qs.toString();
    return await this.get(q ? `/usage/recent?${q}` : "/usage/recent");
  }

  async costQuotaStatus(req: { since?: string }): Promise<QuotaStatusOutput> {
    const qs = req.since ? `?since=${encodeURIComponent(req.since)}` : "";
    return await this.get(`/usage/quota_status${qs}`);
  }

  async subscriptionPressureStatus(req: {
    provider?: string;
    stale_after_seconds?: number;
  }): Promise<PressureResult> {
    const qs = new URLSearchParams();
    if (req.provider) qs.set("provider", req.provider);
    if (req.stale_after_seconds !== undefined)
      qs.set("stale_after_seconds", String(req.stale_after_seconds));
    const q = qs.toString();
    return await this.get(q ? `/usage/subscription_pressure?${q}` : "/usage/subscription_pressure");
  }

  async routingBiasList(req: {
    scope?: string;
    value?: string;
  }): Promise<{ biases: Record<string, unknown>[] }> {
    const qs = new URLSearchParams();
    if (req.scope) qs.set("scope", req.scope);
    if (req.value) qs.set("value", req.value);
    const q = qs.toString();
    return await this.get(q ? `/routing/bias?${q}` : "/routing/bias");
  }

  async routingBiasSet(req: {
    scope: string;
    value: string;
    mode: string;
    weight?: number;
    ttl_seconds?: number;
    expires_at?: string;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    return await this.post("/routing/bias", req);
  }

  async routingBiasClear(req: {
    bias_id?: string;
    scope?: string;
    value?: string;
    all?: boolean;
    confirm?: boolean;
  }): Promise<{ cleared_count: number }> {
    return await this.post("/routing/bias/clear", req);
  }

  async agentRank(req: {
    task_type: string;
    since?: string;
    min_samples?: number;
    agent_kind?: "coding" | "long_lived";
    include_neutral?: boolean;
    include_cost?: boolean;
  }): Promise<AgentRankOutput> {
    const qs = new URLSearchParams();
    qs.set("task_type", req.task_type);
    if (req.since) qs.set("since", req.since);
    if (req.min_samples !== undefined) qs.set("min_samples", String(req.min_samples));
    if (req.agent_kind) qs.set("agent_kind", req.agent_kind);
    if (req.include_neutral !== undefined) qs.set("include_neutral", String(req.include_neutral));
    if (req.include_cost !== undefined) qs.set("include_cost", String(req.include_cost));
    return await this.get(`/agents/rank?${qs.toString()}`);
  }

  async fleetLatency(req: { window_hours?: number }): Promise<FleetLatencyOutput> {
    const qs = new URLSearchParams();
    if (req.window_hours !== undefined) qs.set("window_hours", String(req.window_hours));
    const query = qs.toString();
    return await this.get(query ? `/agents/fleet_latency?${query}` : "/agents/fleet_latency");
  }

  async agentRecommend(req: {
    task_type?: string;
    workload?: string;
    risk_class?: string;
    window_days?: number;
    agent_kind?: "coding" | "long_lived";
  }): Promise<unknown> {
    const qs = new URLSearchParams();
    if (req.task_type) qs.set("task_type", req.task_type);
    if (req.workload) qs.set("workload", req.workload);
    if (req.risk_class) qs.set("risk_class", req.risk_class);
    if (req.window_days !== undefined) qs.set("window_days", String(req.window_days));
    if (req.agent_kind) qs.set("agent_kind", req.agent_kind);
    return await this.get(`/agents/recommend?${qs.toString()}`);
  }

  async agentRouteFor(req: {
    role: string;
    window_days?: number;
    min_samples?: number;
    agent_kind?: "coding" | "long_lived";
  }): Promise<unknown> {
    const qs = new URLSearchParams();
    qs.set("role", req.role);
    if (req.window_days !== undefined) qs.set("window_days", String(req.window_days));
    if (req.min_samples !== undefined) qs.set("min_samples", String(req.min_samples));
    if (req.agent_kind) qs.set("agent_kind", req.agent_kind);
    return await this.get(`/agents/route_for?${qs.toString()}`);
  }

  async endSession(sessionId: string): Promise<{ ok: true }> {
    return await this.post("/sessions/end", { session_id: sessionId });
  }

  async listPendingHandoffs(opts: { conversation_id?: string } = {}): Promise<{
    handoffs: { handoff_id: string; worker_id: string | null; status: string }[];
  }> {
    const qs = opts.conversation_id
      ? `?conversation_id=${encodeURIComponent(opts.conversation_id)}`
      : "";
    return await this.get(`/handoffs/pending${qs}`);
  }

  async getLatestHandoff(
    conversation_id: string,
    opts: DaemonRequestOptions = {},
  ): Promise<{ handoff: HandoffShape }> {
    return await this.get(
      `/handoffs/latest?conversation_id=${encodeURIComponent(conversation_id)}`,
      {},
      opts,
    );
  }

  async getHandoff(handoff_id: string): Promise<{ handoff: HandoffShape }> {
    return await this.get(`/handoffs/${encodeURIComponent(handoff_id)}`);
  }

  async getDispatchTimeline(handoff_id: string): Promise<{ events: unknown[] }> {
    return await this.get(`/dispatch/events?handoff_id=${encodeURIComponent(handoff_id)}`);
  }

  async sessionEventsRecent(req: SessionEventsQuery = {}): Promise<SessionEventsListResponse> {
    const qs = new URLSearchParams();
    if (req.session_id) qs.set("session_id", req.session_id);
    if (req.kind_prefix) qs.set("kind_prefix", req.kind_prefix);
    if (req.since) qs.set("since", req.since);
    if (req.limit !== undefined) qs.set("limit", String(req.limit));
    const q = qs.toString();
    return await this.get(q ? `/session-events?${q}` : "/session-events");
  }

  async sessionNoteDrafts(
    req: SessionNoteDraftsQuery = {},
  ): Promise<SessionNoteDraftsListResponse> {
    const qs = new URLSearchParams();
    if (req.status) qs.set("status", req.status);
    if (req.limit !== undefined) qs.set("limit", String(req.limit));
    const q = qs.toString();
    return await this.get(q ? `/session-notes/drafts?${q}` : "/session-notes/drafts");
  }

  async sessionNoteApprove(req: SessionNoteApproveRequest): Promise<SessionNoteApproveResponse> {
    return await this.post("/session-notes/approve", req);
  }

  async dispatchAudit(handoff_id: string): Promise<{ report: DispatchReliabilityReport }> {
    return await this.get(`/dispatch/audit?handoff_id=${encodeURIComponent(handoff_id)}`);
  }

  async dispatchLand(input: {
    handoff_id: string;
    commit_message: string;
    mode?: "squash" | "ff" | "gh";
    delete_branch?: boolean;
    force?: boolean;
    reject_if_held?: boolean;
    timeout_ms?: number;
  }): Promise<unknown> {
    const { timeout_ms, ...requestBody } = input;
    const pollTimeoutMs = timeout_ms ?? 60_000;
    const res = await this.fetchDaemon("/dispatch/land", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestBody),
      timeoutMs: pollTimeoutMs,
    });
    if (!res.ok && res.status !== 202) throw await daemonHttpError("/dispatch/land", res);
    if (res.status !== 202) {
      return await res.json();
    }
    const accepted = (await res.json()) as { task_id?: string };
    const taskId = accepted.task_id;
    if (!taskId) {
      throw new Error("dispatch land accepted without task_id");
    }
    return await this.pollDispatchLand(taskId, pollTimeoutMs);
  }

  private async pollDispatchLand(taskId: string, timeoutMs: number): Promise<unknown> {
    let pollIntervalMs = 200;
    const deadline = Date.now() + timeoutMs;
    do {
      const remainingMs = Math.max(0, deadline - Date.now());
      await Bun.sleep(Math.min(pollIntervalMs, remainingMs));
      // A poll started at the deadline gets a 2s floor; the loop exits after it,
      // so only that bounded in-flight request may overrun the caller's budget.
      const requestTimeoutMs = Math.max(2_000, deadline - Date.now());
      const outcome = await this.pollDispatchLandOnce(taskId, requestTimeoutMs);
      if (outcome === null) break;
      if (outcome.status === "done") return outcome.result;
      pollIntervalMs = Math.min(2_000, pollIntervalMs * 1.5);
    } while (Date.now() < deadline);
    return {
      status: "still_running",
      task_id: taskId,
      resume_url: `/dispatch/land/${taskId}`,
    };
  }

  private async pollDispatchLandOnce(
    taskId: string,
    timeoutMs: number,
  ): Promise<DispatchLandPollOutcome | null> {
    const path = `/dispatch/land/${encodeURIComponent(taskId)}`;
    let taskRes: Response;
    try {
      taskRes = await this.fetchDaemon(path, { timeoutMs });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === "AbortError" || error.name === "TimeoutError")
      ) {
        return null;
      }
      throw error;
    }
    if (!taskRes.ok) throw await daemonHttpError(path, taskRes);
    return classifyDispatchLandPoll(taskId, (await taskRes.json()) as DispatchLandPollBody);
  }

  async getHandoffStatus(
    handoff_id: string,
    opts: DaemonRequestOptions = {},
  ): Promise<{
    handoff_id: string;
    status: string;
    error_summary: string | null;
    branch_name: string | null;
    worker_id: string | null;
    started_at: string | null;
    resolved_at: string | null;
    latency_seconds: number | null;
    reliability: Pick<
      DispatchReliabilityReport,
      "status" | "trustworthy" | "recommended_action" | "summary"
    >;
  }> {
    const res = await this.fetchDaemon(`/handoffs/${encodeURIComponent(handoff_id)}/status`, {
      timeoutMs: opts.timeoutMs ?? DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
    });
    if (res.status === 404) {
      throw new Error(`handoff not found: ${handoff_id}`);
    }
    if (!res.ok)
      throw await daemonHttpError(`/handoffs/${encodeURIComponent(handoff_id)}/status`, res);
    return (await res.json()) as {
      handoff_id: string;
      status: string;
      error_summary: string | null;
      branch_name: string | null;
      worker_id: string | null;
      started_at: string | null;
      resolved_at: string | null;
      latency_seconds: number | null;
      reliability: Pick<
        DispatchReliabilityReport,
        "status" | "trustworthy" | "recommended_action" | "summary"
      >;
    };
  }

  async approveHandoff(
    handoff_id: string,
    body: { redirect_to?: string; reject?: boolean; reason?: string } = {},
  ): Promise<{ handoff_id: string; status: string }> {
    return await this.post(`/handoffs/${handoff_id}/approve`, body);
  }

  async startChain(
    body: {
      initial_agent: string;
      message: string;
      conversation_id?: string;
      project_id?: string | null;
      max_hops?: number;
      trust_mode?: "all" | "config";
      use_worktree?: boolean;
      task_type?: string;
      parent_handoff_id?: string;
      dispatch_kind?: ChainStartRequest["dispatch_kind"];
      long_lived_agent_id?: string;
      long_lived_tick_id?: string;
      branch_base?: string;
      open_pr_on_review?: boolean;
      isolated_install?: boolean;
      tool_free?: boolean;
      permission_profile?: ChainStartRequest["permission_profile"];
      caller_cwd?: string;
      /** #714: passed through untouched; the daemon validates and may ignore it. */
      attribution?: Attribution;
    },
    opts: StartIdempotencyOptions = {},
  ): Promise<ChainStartResponse> {
    return await this.post("/chains/start", body, this.idempotencyHeader(opts.idempotencyKey));
  }

  async sendChainMessage(body: { handoff_id: string; content: string }): Promise<{ ok: true }> {
    return await this.post(`/chains/${encodeURIComponent(body.handoff_id)}/messages`, {
      content: body.content,
    });
  }

  async listWorktrees(): Promise<{ worktrees: unknown[] }> {
    return await this.get("/worktrees");
  }

  async inspectWorktree(handoff_id: string): Promise<{
    worktree: unknown;
    diff_against_main: string;
    branch_log: string;
    base_ref: string;
    base_sha?: string;
    merge_base_sha?: string;
    base_scope?: "task" | "stack" | "fallback";
    base_fallback: boolean;
    base_attempted_ref: string;
    base_fallback_reason: "unresolvable" | "rejected_ref" | "chain_limit" | null;
  }> {
    return await this.get(`/worktrees/${encodeURIComponent(handoff_id)}`);
  }

  async globInWorktree(
    handoff_id: string,
    args: {
      pattern: string;
      path?: string | null;
      max_results?: number | null;
      include_ignored?: boolean | null;
    },
  ): Promise<{ results: string[]; truncated: boolean }> {
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/glob`, args);
  }

  async grepInWorktree(
    handoff_id: string,
    args: {
      pattern: string;
      path?: string | null;
      glob?: string | null;
      output_mode?: "content" | "files_with_matches";
      case_insensitive?: boolean | null;
      include_ignored?: boolean | null;
      max_results?: number | null;
    },
  ): Promise<{ results: unknown[] | string[]; truncated: boolean }> {
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/grep`, args);
  }

  async readInWorktree(
    handoff_id: string,
    args: { path: string },
  ): Promise<{ content: string; path: string; bytes: number; truncated: boolean }> {
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/read`, args);
  }

  async writeInWorktree(
    handoff_id: string,
    args: { path: string; content: string },
  ): Promise<{ path: string; bytes_written: number; created: boolean }> {
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/write`, args);
  }

  async editInWorktree(
    handoff_id: string,
    args: { path: string; old_string: string; new_string: string; replace_all?: boolean },
  ): Promise<{ path: string; replacements: number }> {
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/edit`, args);
  }

  async execInWorktree(
    handoff_id: string,
    args: { command: string; timeout_ms?: number },
  ): Promise<{
    stdout: string;
    stderr: string;
    exit_code: number | null;
    timed_out: boolean;
    truncated: boolean;
  }> {
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/exec`, args);
  }

  async cleanupWorktree(
    handoff_id: string,
    force?: boolean,
  ): Promise<{ status: "torn_down" | "not_found" }> {
    const qs = force ? "?force=true" : "";
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/cleanup${qs}`, {});
  }

  async cancelConversation(conversation_id: string): Promise<{ ok: true; changed: boolean }> {
    return await this.post(`/conversations/${encodeURIComponent(conversation_id)}/cancel`, {});
  }

  async listChainHistory(conversation_id: string, limit = 50): Promise<{ history: unknown[] }> {
    return await this.get(
      `/chains/history?conversation_id=${encodeURIComponent(conversation_id)}&limit=${String(limit)}`,
    );
  }

  async getChainMessages(
    conversation_id: string,
    types?: string[],
  ): Promise<{
    events: {
      event_id: string;
      ts: string;
      event_type: string;
      source: string;
      source_detail: string | null;
      user_id: string | null;
      payload: unknown;
    }[];
  }> {
    let url = `/chains/messages?conversation_id=${encodeURIComponent(conversation_id)}`;
    if (types && types.length > 0) {
      url += `&types=${encodeURIComponent(types.join(","))}`;
    }
    return await this.get(url);
  }

  async getChainResponses(
    conversation_id: string,
    which: "final" | "all" = "final",
    handoff_id?: string,
  ): Promise<{
    responses: {
      agent: string;
      text: string;
      error?: { message: string };
      ts: string;
      handoff_id?: string | null;
    }[];
  }> {
    let url = `/chains/responses?conversation_id=${encodeURIComponent(conversation_id)}&which=${which}`;
    if (handoff_id !== undefined) {
      url += `&handoff_id=${encodeURIComponent(handoff_id)}`;
    }
    return await this.get(url);
  }

  async reloadConfig(): Promise<{
    ok: true;
    agent_count: number;
    workflow_count?: number;
    project_registry_count?: number;
    reactor_status?: "reloaded" | "absent" | "failed";
    reactor_error?: string;
    worker_extras?:
      | {
          started: string[];
          restarted: string[];
          stopped: string[];
          skipped: string[];
          errors: { worker_id: string; message: string }[];
        }
      | { error: string };
    provider_quotas?: { provider: string; max_in_flight: number; in_flight: number }[];
    seat_quotas?: {
      seat: string;
      provider: string | null;
      max_in_flight: number;
      in_flight: number;
    }[];
    reloaded_at: string;
  }> {
    return await this.post("/agentchat/reload", {});
  }

  async reconcilerSweepOrphanPrs(input: { dry_run?: boolean; max_close?: number }): Promise<{
    scanned: number;
    superseded: number;
    stale: number;
    errored: number;
    actions: {
      pr_number: number;
      action: string;
      reason: string;
      comment: string;
      head_ref: string;
      head_sha: string;
      age_days: number;
      main_sha?: string;
    }[];
  }> {
    return await this.post("/reconciler/sweep-orphan-prs", input);
  }

  async reconcilerVerdicts(
    input: {
      since?: string;
      limit?: number;
      only_unverified?: boolean;
      // #767: handoff_id keeps only that handoff's verdicts; cursor is a
      // next_cursor from a previous response (null there means a complete read).
      handoff_id?: string;
      cursor?: string;
    } = {},
  ): Promise<unknown> {
    const qs = new URLSearchParams();
    if (input.since) qs.set("since", input.since);
    if (input.limit !== undefined) qs.set("limit", String(input.limit));
    if (input.only_unverified !== undefined)
      qs.set("only_unverified", String(input.only_unverified));
    if (input.handoff_id !== undefined) qs.set("handoff_id", input.handoff_id);
    if (input.cursor !== undefined) qs.set("cursor", input.cursor);
    const q = qs.toString();
    return await this.get(q ? `/reconciler/verdicts?${q}` : "/reconciler/verdicts");
  }

  async listChainAgents(): Promise<{
    agents: {
      name: string;
      // #256: the seat's last local health probe, present only when the daemon has one.
      // #360: routable is false when routing excludes the seat; a never-probed seat that
      // routing excludes reads { state: "unknown", routable: false } with no checked_at.
      health?: { state: string; checked_at?: string; http_status?: number; routable?: boolean };
      // #771: read-only pricing classification, present only for seats with a config entry.
      pricing_mode?: "api" | "subscription";
      pricing_kind?: "paid" | "subscription" | "included" | "local";
      provider?: string | null;
      api_provider?: string | null;
      subscription_provider?: string | null;
      capacity_group?: string | null;
      credit_pool?: string | null;
      project_scope?: "ambient" | "scoped";
      text_only?: boolean;
      tool_allowlist_empty?: boolean;
    }[];
  }> {
    return await this.get("/chains/agents");
  }

  async listPermissions(
    opts: { status?: string; conversation_id?: string; parent_handoff_id?: string } = {},
  ): Promise<{ permissions: { permission_id: string; requested_at: string }[] }> {
    const qs = new URLSearchParams();
    if (opts.status) qs.set("status", opts.status);
    if (opts.conversation_id) qs.set("conversation_id", opts.conversation_id);
    if (opts.parent_handoff_id) qs.set("parent_handoff_id", opts.parent_handoff_id);
    const q = qs.toString();
    return await this.get(q ? `/permissions?${q}` : "/permissions");
  }

  async getPermission(permission_id: string): Promise<{ permission: unknown }> {
    return await this.get(`/permissions/${encodeURIComponent(permission_id)}`);
  }

  async approvePermission(
    permission_id: string,
    body: {
      decision: "approve" | "reject";
      remember?: "this_call" | "this_dispatch";
      reason?: string;
    },
  ): Promise<{ permission_id: string; status: string; decided_at: string }> {
    return await this.post(`/permissions/${encodeURIComponent(permission_id)}/decide`, body);
  }

  async shellRun(req: {
    handoff_id: string;
    agent_name: string;
    session_id?: string;
    command: string;
    cwd?: string;
    env?: Record<string, string>;
    pty?: boolean;
    timeout_ms?: number;
    stdin?: string;
  }): Promise<{
    session_id: string;
    exit_code: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
  }> {
    return await this.post("/shell/run", req);
  }

  async shellClose(req: { handoff_id: string; session_id: string }): Promise<{ closed: boolean }> {
    return await this.post("/shell/close", req);
  }

  async shellList(req: { handoff_id: string }): Promise<{
    sessions: {
      session_id: string;
      created_at: string;
      last_used_at: string;
      cwd: string;
      pty: boolean;
    }[];
  }> {
    return await this.get(`/shell/list?handoff_id=${encodeURIComponent(req.handoff_id)}`);
  }

  async taskFile(
    input: unknown,
    opts: { origin?: string } & StartIdempotencyOptions = {},
  ): Promise<{
    task_id: string;
    idempotent?: boolean;
    gh_create_status?: "queued" | "pending" | "created" | "failed";
    gh_create_error?: string | null;
    gh_issue_url?: string;
    gh_issue_number?: number;
    gh_issue_repo?: string;
  }> {
    return await this.post("/tasks", input, {
      ...this.originHeader(opts.origin),
      ...this.idempotencyHeader(opts.idempotencyKey),
    });
  }

  async taskList(filters: {
    status?: string;
    kind?: string;
    eligible_for?: string;
    parent_task_id?: string;
    origin?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ tasks: unknown[] }> {
    const qs = new URLSearchParams();
    if (filters.status) qs.set("status", filters.status);
    if (filters.kind) qs.set("kind", filters.kind);
    if (filters.eligible_for) qs.set("eligible_for", filters.eligible_for);
    if (filters.parent_task_id) qs.set("parent_task_id", filters.parent_task_id);
    if (filters.origin) qs.set("origin", filters.origin);
    if (filters.limit !== undefined) qs.set("limit", String(filters.limit));
    if (filters.offset !== undefined) qs.set("offset", String(filters.offset));
    const q = qs.toString();
    return await this.get(q ? `/tasks?${q}` : "/tasks");
  }

  async taskGet(
    task_id: string,
    opts: { include?: ("lease" | "events" | "descendants")[] } = {},
  ): Promise<unknown> {
    const qs = new URLSearchParams();
    if (opts.include && opts.include.length > 0) {
      qs.set("include", opts.include.join(","));
    }
    const q = qs.toString();
    return await this.get(
      q ? `/tasks/${encodeURIComponent(task_id)}?${q}` : `/tasks/${encodeURIComponent(task_id)}`,
    );
  }

  async maestroSessionGet(task_id: string): Promise<MaestroSessionRecord> {
    return await this.get(`/maestro/sessions/${encodeURIComponent(task_id)}`);
  }

  async maestroSessionStart(input: {
    task_id: string;
    chain_handoff_id?: string;
    agent_id: string;
    wall_clock_budget_ms: number;
    cost_budget_cents: number;
    sub_dispatch_budget: number;
  }): Promise<MaestroSessionRecord> {
    return await this.post("/maestro/sessions", input);
  }

  async maestroSessionStartAdhoc(
    input: {
      message: string;
      agent_id: string;
      wall_clock_budget_ms: number;
      cost_budget_cents: number;
      sub_dispatch_budget: number;
      project_id?: string | null;
      /** #714: passed through untouched; the daemon validates and may ignore it. */
      attribution?: Attribution;
    },
    opts: StartIdempotencyOptions = {},
  ): Promise<{
    status: "dispatched";
    agent_name: string;
    chain_handoff_id: string;
    conversation_id: string;
    session: MaestroSessionRecord;
    idempotent?: boolean;
  }> {
    return await this.post(
      "/maestro/sessions/adhoc",
      input,
      this.idempotencyHeader(opts.idempotencyKey),
    );
  }

  async maestroCapabilities(): Promise<{
    agents: {
      name: string;
      task_types?: string[];
      maestro_capable: boolean;
    }[];
    task_types: string[];
    workflows: string[];
  }> {
    return await this.get("/maestro/capabilities");
  }

  async taskNext(
    input: { agent_id: string; tags?: string[]; max_cost_cents?: number },
    opts: { origin?: string; timeoutMs?: number } = {},
  ): Promise<{
    task_id: string;
    prompt: string;
    acceptance_criteria: string | null;
    expected_artifacts: unknown[] | null;
    lease_id: string;
    expires_at: number;
  } | null> {
    const res = await this.fetchDaemon("/tasks/lease", {
      method: "POST",
      headers: {
        ...this.originHeader(opts.origin),
        "content-type": "application/json",
      },
      body: JSON.stringify(input),
      timeoutMs: opts.timeoutMs ?? DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
    });
    if (res.status === 204) return null;
    if (!res.ok) throw await daemonHttpError("/tasks/lease", res);
    return (await res.json()) as {
      task_id: string;
      prompt: string;
      acceptance_criteria: string | null;
      expected_artifacts: unknown[] | null;
      lease_id: string;
      expires_at: number;
    };
  }

  async taskHeartbeat(
    task_id: string,
    input: { lease_id: string },
  ): Promise<{ expires_at: number }> {
    return await this.post(`/tasks/${encodeURIComponent(task_id)}/heartbeat`, input);
  }

  async taskComplete(
    task_id: string,
    input: {
      lease_id?: string;
      result_summary: string;
      result_artifacts?: unknown[];
      chain_id?: string;
      review_verdict?: unknown;
    },
  ): Promise<{ status: string }> {
    return await this.post(`/tasks/${encodeURIComponent(task_id)}/complete`, input);
  }

  async taskFail(
    task_id: string,
    input: { lease_id: string; reason: string },
  ): Promise<{ status: string }> {
    return await this.post(`/tasks/${encodeURIComponent(task_id)}/fail`, input);
  }

  async taskCancel(task_id: string, input: { reason?: string }): Promise<{ status: string }> {
    return await this.post(`/tasks/${encodeURIComponent(task_id)}/cancel`, input);
  }

  async taskLinkGh(
    task_id: string,
    input: { repo: string; issue_number: number },
  ): Promise<{
    task_id: string;
    gh_issue_url: string;
    gh_state: string;
    last_sync_ts: string | null;
    gh_sync_status?: string;
  }> {
    return await this.post(`/tasks/${encodeURIComponent(task_id)}/link-gh`, input);
  }

  async taskUnlinkGh(task_id: string): Promise<{ ok: true }> {
    return await this.post(`/tasks/${encodeURIComponent(task_id)}/unlink-gh`, {});
  }

  async taskCommentGh(task_id: string, input: { body: string }): Promise<{ comment_url: string }> {
    return await this.post(`/tasks/${encodeURIComponent(task_id)}/comment-gh`, input);
  }

  async taskSyncGhNow(input: { task_id?: string } = {}): Promise<{
    linked: number;
    pushed: number;
    pulled: number;
    errored: number;
    skipped: boolean;
    results: unknown[];
  }> {
    return await this.post("/tasks/sync-gh-now", input);
  }

  private async get<T>(
    path: string,
    extraHeaders: Record<string, string> = {},
    opts: DaemonRequestOptions = {},
  ): Promise<T> {
    const res = await this.fetchDaemon(path, {
      headers: extraHeaders,
      timeoutMs: opts.timeoutMs,
    });
    if (!res.ok) throw await daemonHttpError(path, res);
    return (await res.json()) as T;
  }

  private async post<T>(
    path: string,
    body: unknown,
    extraHeaders: Record<string, string> = {},
    opts: DaemonRequestOptions = {},
  ): Promise<T> {
    const res = await this.fetchDaemon(path, {
      method: "POST",
      headers: {
        ...extraHeaders,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      timeoutMs: opts.timeoutMs,
    });
    if (!res.ok) throw await daemonHttpError(path, res);
    return (await res.json()) as T;
  }

  async getCuratorPatterns(req: {
    status?: "queued" | "approved" | "rejected" | "all";
  }): Promise<unknown> {
    const params = new URLSearchParams();
    if (req.status !== undefined) params.set("status", req.status);
    const qs = params.toString();
    return await this.get(qs ? `/curator/patterns?${qs}` : "/curator/patterns");
  }

  async postCuratorPatterns(req: {
    pattern: string;
    reason: string;
    proposed_by?: string;
  }): Promise<unknown> {
    return await this.post("/curator/patterns", req);
  }

  async postCuratorPatternApprove(req: { pattern_id: string }): Promise<unknown> {
    return await this.post(`/curator/patterns/${encodeURIComponent(req.pattern_id)}/approve`, {});
  }

  async postCuratorPatternDisable(req: { pattern_id: string }): Promise<unknown> {
    return await this.post(`/curator/patterns/${encodeURIComponent(req.pattern_id)}/disable`, {});
  }

  async memoryDreamActionRevert(req: {
    action_id: string;
    cascade?: "none" | "force";
  }): Promise<unknown> {
    return await this.post("/dreaming/revert", req);
  }

  async dreamingHealth(): Promise<unknown> {
    return await this.get("/dreaming/health");
  }

  async listPendingDreamActions(req: { limit?: number }): Promise<unknown> {
    const params = new URLSearchParams();
    if (req.limit !== undefined) params.set("limit", String(req.limit));
    const qs = params.toString();
    return await this.get(qs ? `/dreaming/pending-actions?${qs}` : "/dreaming/pending-actions");
  }

  private originHeader(origin?: string): Record<string, string> {
    if (!origin) return {};
    return { "x-penumbra-origin": origin };
  }

  private idempotencyHeader(key?: string): Record<string, string> {
    if (key === undefined) return {};
    return { [IDEMPOTENCY_KEY_HEADER]: key };
  }

  private authHeaders(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}` };
  }
}

function extractErrorCode(errorBody: unknown): string {
  if (typeof errorBody === "object" && errorBody !== null && "code" in errorBody) {
    return String(errorBody.code);
  }
  return "unknown";
}

function classifyDispatchLandPoll(
  taskId: string,
  body: DispatchLandPollBody,
): DispatchLandPollOutcome {
  if (body.status === "done") return { status: "done", result: body.result };
  if (body.status === "failed") {
    const errorBody = body.error ?? { code: "unknown" };
    throw new DaemonHttpError(
      `daemon /dispatch/land task failed: ${taskId} (${extractErrorCode(errorBody)})`,
      500,
      errorBody,
    );
  }
  return { status: "continue" };
}

function daemonErrorDetails(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const outer = body as Record<string, unknown>;
  const error =
    typeof outer.error === "object" && outer.error !== null
      ? (outer.error as Record<string, unknown>)
      : outer;
  const fields = ["code", "check", "verdict_head_sha", "branch_head_sha"] as const;
  const details = fields.flatMap((field) => {
    const value = error[field];
    return typeof value === "string" && value.length > 0 ? [`${field}=${value}`] : [];
  });
  return details.length > 0 ? ` (${details.join("; ")})` : "";
}

async function daemonHttpError(path: string, res: Response): Promise<DaemonHttpError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    // body remains undefined when the daemon response has no JSON payload
  }
  return new DaemonHttpError(
    `daemon ${path}: HTTP ${String(res.status)}${daemonErrorDetails(body)}`,
    res.status,
    body,
  );
}
