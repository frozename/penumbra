import type {
  HandoffCompletionEvidence,
  InferenceScope,
  IsolationRequirement,
  WorkerAdmission,
} from "@penumbra/api-contract";
import type {
  ApprovePermissionRequest,
  CreatePermissionRequest,
  DispatchEventInput,
  DispatchReliabilityReport,
  HandoffRow,
  PermissionRequestRow,
  TaskClass,
  WorktreeHandle,
} from "@penumbra/core";
import type { WriteShadowPairInput } from "@penumbra/core/db/shadow-pairs";

import { resolveDaemonStorageRoot } from "@penumbra/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface FleetReceiptIssuerRequest {
  requestId: string;
  url: string;
  body: Uint8Array<ArrayBuffer>;
}

export interface PenumbraClientOpts {
  storageRoot?: string;
  fetch?: typeof fetch;
  logger?: PenumbraClientLogger;
}

export interface CreatePermissionResult {
  permission_id: string;
  status: string;
  ttl_at: string;
}

export interface DecidePermissionResult {
  permission_id: string;
  status: string;
  decided_at: string;
}

export interface QuotaStatusProviderRow {
  provider: string;
  model?: string;
  used_usd: number | null;
  quota_usd: number | null;
  remaining_usd: number | null;
  remaining_pct_usd: number | null;
  used_tokens: number;
  quota_tokens: number | null;
  remaining_tokens: number | null;
  remaining_pct_tokens: number | null;
}

export interface QuotaStatusResponse {
  window: { from: string; to: string };
  providers: QuotaStatusProviderRow[];
}

export type JsonObject = Record<string, unknown>;

export type HandoffProgressEvent = JsonObject;

export interface HandoffSseEvent extends JsonObject {
  handoff_id?: string;
  project_id?: string | null;
}

export interface WorkerControlSseEvent extends JsonObject {
  type: string;
  conversation_id?: string;
  handoff_id?: string;
  probe_id?: string;
  worker_id?: string;
}

export interface ConversationSseEvent extends JsonObject {
  type?: string;
  agent_name?: string;
  delta?: string;
  error?: string;
  next_handoff_id?: string;
  reason?: string;
}

export interface DispatchTimelineEvent extends JsonObject {
  kind: string;
  meta?: JsonObject | null;
}

export type WorktreeGrepResult = JsonObject;

type ChainStartInput = {
  initial_agent: string;
  message: string;
  conversation_id?: string;
  project_id?: string | null;
  max_hops?: number;
  trust_mode?: "all" | "config";
  task_class?: TaskClass;
  workload?: string;
  use_worktree?: boolean | number | null;
  task_type?: string;
  task_name?: string;
  branch_type?: string;
  parent_handoff_id?: string;
  branch_base?: string;
  open_pr_on_review?: boolean;
  isolation_requirement?: IsolationRequirement;
  inference_scope?: InferenceScope;
};

export interface PenumbraClientLogger {
  info(meta: Record<string, unknown>, msg: string): void;
  warn?(meta: Record<string, unknown>, msg: string): void;
}
const NULL_PROJECT_ID_SENTINEL = "__null__"; // Sentinel token that maps to SQL NULL in /handoffs query.
type ProjectScope = "global";

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeDispatchTimelineEvent(event: unknown): DispatchTimelineEvent[] {
  if (!isJsonObject(event) || typeof event.kind !== "string") return [];
  const meta = isJsonObject(event.meta) ? event.meta : event.meta === null ? null : undefined;
  return [{ ...event, kind: event.kind, ...(meta === undefined ? {} : { meta }) }];
}

async function readJson<T>(res: Response): Promise<T> {
  const payload = await res.json();
  return payload as T;
}

async function readJsonOrNull(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function rejectedDispatchEventIndices(err: unknown, batchSize: number): Set<number> {
  if (!(err instanceof PenumbraHttpError) || err.status !== 400) return new Set();
  const body = err.body;
  if (!isJsonObject(body) || body.error !== "invalid_payload" || !Array.isArray(body.issues))
    return new Set();
  return new Set(
    body.issues.flatMap((issue: unknown): number[] => {
      if (!isJsonObject(issue) || !Array.isArray(issue.path) || issue.path[0] !== "events")
        return [];
      const index: unknown = issue.path[1];
      return typeof index === "number" && Number.isInteger(index) && index >= 0 && index < batchSize
        ? [index]
        : [];
    }),
  );
}

export class PenumbraClient {
  private readonly storageRoot: string | undefined;
  private readonly fetcher: typeof fetch;
  private readonly logger: PenumbraClientLogger | null;
  private workerToken: string | null = null;
  private workerId: string | null = null;
  private workerMetadata: Record<string, unknown> | undefined;
  private daemonSupportsClaimedBefore = false;
  private reregisterInFlight: Promise<void> | null = null;
  private rejectedDispatchEvents = 0;

  constructor(opts: PenumbraClientOpts = {}) {
    this.storageRoot = opts.storageRoot;
    this.fetcher = opts.fetch ?? fetch;
    this.logger = opts.logger ?? null;
  }

  getWorkerToken(): string | null {
    return this.workerToken;
  }

  async registerWorker(args: { worker_id: string; metadata?: Record<string, unknown> }): Promise<{
    worker_token: string;
    worker_id: string;
    capabilities?: Record<string, boolean>;
  }> {
    const result = await this.post<{
      worker_token: string;
      worker_id: string;
      capabilities?: Record<string, boolean>;
    }>("/worker/register", args);
    this.workerToken = result.worker_token;
    this.workerId = args.worker_id;
    this.workerMetadata = args.metadata;
    this.daemonSupportsClaimedBefore =
      result.capabilities?.["reconcile_orphans_claimed_before"] === true;
    return result;
  }

  async observe(
    event: Record<string, unknown>,
    init?: { signal?: AbortSignal },
  ): Promise<{ event_id: string }> {
    const signal = init?.signal ?? AbortSignal.timeout(10_000);
    return await this.post("/observations", event, { signal });
  }
  async recall(body: {
    query: string;
    project_id?: string | null;
    limit?: number;
    min_score?: number;
    session_id?: string;
    event_types?: string[];
    include_raw?: boolean;
    sources?: ("t0" | "t1" | "t2")[];
  }): Promise<{
    results: {
      id: string;
      tier: "t0" | "t1" | "t2";
      score: number;
      title: string | null;
      body: string;
      project_id: string | null;
      source_session_ids: string[];
      created_at: string;
      ts: string;
    }[];
  }> {
    return await this.post("/recall", body);
  }
  async corpusQuery(body: { name: string; query: string; limit?: number }): Promise<{
    hits: {
      id: string;
      ts: string;
      obs_type: string | null;
      title: string;
      body: string;
      score: number;
      project_id: string | null;
    }[];
  }> {
    return await this.post("/memory/corpus/query", body);
  }
  async createHandoff(body: {
    from: string;
    to: string;
    to_role?: string | null;
    message: string;
    conversation_id: string;
    project_id?: string | null;
    triggered_by_event_id: string;
    use_worktree?: boolean | number | null;
    chain_task_type?: string | null;
    parent_handoff_id?: string | null;
    branch_base?: string | null;
    chain_max_hops?: number | null;
  }): Promise<{
    handoff_id: string;
    status: string;
    routed_agent?: string;
    routed_role?: string;
    routing_task_type?: string;
  }> {
    return await this.post("/handoffs", body);
  }
  async listPending(opts?: { conversation_id?: string }): Promise<{ handoffs: HandoffRow[] }> {
    const qs = opts?.conversation_id
      ? `?conversation_id=${encodeURIComponent(opts.conversation_id)}`
      : "";
    return await this.get(`/handoffs/pending${qs}`);
  }
  async listHandoffs(opts: {
    statuses: string[];
    conversation_id?: string;
    project_id?: string | null;
    project_scope?: ProjectScope;
  }): Promise<{ handoffs: HandoffRow[] }> {
    const params = new URLSearchParams();
    params.set("status", opts.statuses.join(","));
    if (opts.conversation_id) params.set("conversation_id", opts.conversation_id);
    if (opts.project_scope === "global") {
      params.set("project_scope", "global");
    } else if (opts.project_id === null) {
      params.set("project_id", NULL_PROJECT_ID_SENTINEL);
    } else if (opts.project_id) {
      params.set("project_id", opts.project_id);
    }
    return await this.get(`/handoffs?${params.toString()}`);
  }
  async getHandoff(id: string): Promise<{ handoff: HandoffRow }> {
    return await this.get(`/handoffs/${id}`);
  }
  async getHandoffStatus(handoff_id: string): Promise<{
    handoff_id: string;
    status: string;
    error_summary: string | null;
    worker_id: string | null;
    started_at: string | null;
    resolved_at: string | null;
    latency_seconds: number | null;
    reliability: {
      status: string;
      trustworthy: boolean;
      recommended_action: string;
      summary: string;
    };
  }> {
    return await this.get(`/handoffs/${encodeURIComponent(handoff_id)}/status`);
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
  async getChainMessages(
    conversation_id: string,
    opts: { types: string[]; tail: true; limit: number },
  ): Promise<{ events: { event_id: string; ts: string; event_type: string; payload: unknown }[] }> {
    const params = new URLSearchParams({
      conversation_id,
      types: opts.types.join(","),
      tail: "true",
      limit: String(opts.limit),
    });
    return await this.get(`/chains/messages?${params.toString()}`);
  }
  async getDispatchTimeline(handoff_id: string): Promise<{ events: unknown[] }> {
    return await this.get(`/dispatch/events?handoff_id=${encodeURIComponent(handoff_id)}`);
  }
  async dispatchAudit(handoff_id: string): Promise<{ report: DispatchReliabilityReport }> {
    return await this.get(`/dispatch/audit?handoff_id=${encodeURIComponent(handoff_id)}`);
  }
  async inspectWorktree(handoff_id: string): Promise<{
    worktree: WorktreeHandle;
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
  async grepInWorktree(
    handoff_id: string,
    args: {
      pattern: string;
      path?: string;
      output_mode?: "content" | "files_with_matches";
      max_results?: number;
    },
  ): Promise<{ results: WorktreeGrepResult[]; truncated: boolean }> {
    return await this.post(`/worktrees/${encodeURIComponent(handoff_id)}/grep`, args);
  }
  async approve(
    id: string,
    body: { redirect_to?: string; reject?: boolean; reason?: string; resolved_by?: string } = {},
  ): Promise<{ handoff_id: string; status: string }> {
    return await this.post(`/handoffs/${id}/approve`, body);
  }
  async claimHandoff(
    id: string,
    worker_id: string,
  ): Promise<{
    handoff_id: string;
    status: string;
    prior_attempt_dead?: boolean;
    /** The seat's required read policy, when the claimed seat declares one. */
    seat_read_policy?: "deny_sensitive";
    dispatch_attempt?: number;
  }> {
    return await this.postWorker(`/handoffs/${id}/claim`, { worker_id, completion_evidence: true });
  }
  async fleetRequestReceipt(
    handoff: string,
    request: FleetReceiptIssuerRequest,
    signal: AbortSignal,
  ): Promise<string | null> {
    // A receipt must be minted by the credential that won the claim. Re-registering
    // on 401 would create a different credential and cannot restore that authority.
    const path = `/handoffs/${encodeURIComponent(handoff)}/fleet-request-receipt`;
    const { baseUrl } = this.resolve();
    const token = this.requireWorkerToken(path);
    const response = await this.fetcher(`${baseUrl}${path}`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-penumbra-fleet-request-id": request.requestId,
        "x-penumbra-fleet-request-url": request.url,
      },
      body: request.body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const payload = await readJsonOrNull(response);
    const receipt = isJsonObject(payload) ? payload["receipt"] : undefined;
    return typeof receipt === "string" && receipt.length > 0 && receipt.length <= 4096
      ? receipt
      : null;
  }

  async recordHandoffBranchName(
    id: string,
    branch_name: string,
    worker_id: string,
  ): Promise<{ handoff_id: string; branch_name: string }> {
    return await this.postWorker(`/handoffs/${id}/branch`, { worker_id, branch_name });
  }
  async completeHandoff(
    id: string,
    worker_id?: string,
    init?: { signal?: AbortSignal; evidence?: HandoffCompletionEvidence },
  ): Promise<{ handoff_id: string; status: string }> {
    return await this.postWorker(
      `/handoffs/${id}/complete`,
      { worker_id, evidence: init?.evidence },
      init,
    );
  }
  async markFailed(
    id: string,
    reason: string,
    worker_id?: string,
    init?: { signal?: AbortSignal },
  ): Promise<{ handoff_id: string; status: string }> {
    return await this.postWorker(`/handoffs/${id}/fail`, { reason, worker_id }, init);
  }
  async postProgress(
    handoff_id: string,
    event: HandoffProgressEvent,
    init?: { signal?: AbortSignal },
  ): Promise<void> {
    await this.post(`/handoffs/${handoff_id}/progress`, event, init);
  }
  async postDispatchEvents(events: DispatchEventInput[], signal?: AbortSignal): Promise<void> {
    if (events.length === 0) return;
    try {
      try {
        await this.post("/dispatch/events", { events }, { signal });
      } catch (err) {
        const rejected = rejectedDispatchEventIndices(err, events.length);
        if (rejected.size === 0) return;
        this.rejectedDispatchEvents += rejected.size;
        this.logger?.warn?.(
          {
            dropped_kinds: events
              .filter((_, index) => rejected.has(index))
              .map((event) => event.kind),
            dropped_count: rejected.size,
            batch_size: events.length,
          },
          "daemon rejected dispatch events; dropping invalid entries",
        );
        const remainder = events.filter((_, index) => !rejected.has(index));
        if (remainder.length > 0)
          await this.post("/dispatch/events", { events: remainder }, { signal });
      }
    } catch {
      // Instrumentation is best-effort and must not break dispatch execution.
    }
  }

  rejectedDispatchEventCount(): number {
    return this.rejectedDispatchEvents;
  }

  async postDispatchEventsStrict(
    events: DispatchEventInput[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (events.length === 0) return;
    await this.post("/dispatch/events", { events }, { signal });
  }
  async captureAgentPerformanceFromReconciler(body: {
    handoff_id: string;
    task_type?: string;
    wall_ms?: number | null;
    framework_overhead_ms?: number | null;
    result: Record<string, unknown> & { verification_environment_error?: true };
  }): Promise<void> {
    await this.post("/agents/performance/reconciler", body);
  }
  async captureAgentPerformanceFromDispatch(body: {
    handoff_id: string;
    task_type?: string;
    reason: "completed" | "max_hops" | "cancelled" | "error";
    worktree_changed?: boolean | null;
    dispatch_end_emitted?: boolean;
    wall_ms?: number | null;
    framework_overhead_ms?: number | null;
    final_response_chars?: number;
    has_meaningful_output?: boolean;
  }): Promise<{
    performance: {
      outcome: string;
      notes: string | null;
      metadata_json: string;
      task_type: string;
      [k: string]: unknown;
    };
  }> {
    // Worker token, not the shared bearer: the capture route's ownership
    // guard binds caller-supplied hints (task_type / worktree_changed /
    // final response summary) to the worker principal that owns the handoff —
    // posting with the shared bearer would leave that guard inert.
    return await this.postWorker("/agents/performance/dispatch", body);
  }
  async agentRank(query: {
    task_type: string;
    since?: string;
    min_samples?: number;
    include_neutral?: boolean;
  }): Promise<{
    task_type: string;
    candidates: { agent_name: string; score: number; success_rate: number; samples: number }[];
  }> {
    const params = new URLSearchParams();
    params.set("task_type", query.task_type);
    if (query.since) params.set("since", query.since);
    if (query.min_samples !== undefined) params.set("min_samples", String(query.min_samples));
    if (query.include_neutral !== undefined)
      params.set("include_neutral", String(query.include_neutral));
    return await this.get(`/agents/rank?${params.toString()}`);
  }
  async listRoutingBiases(query?: { scope?: "provider" | "agent"; value?: string }): Promise<
    {
      bias_id: string;
      scope: "provider" | "agent";
      value: string;
      mode: "boost" | "divert" | "exclude";
      weight: number | null;
      reason: string | null;
      created_at: string;
      expires_at: string;
    }[]
  > {
    const params = new URLSearchParams();
    if (query?.scope) params.set("scope", query.scope);
    if (query?.value) params.set("value", query.value);
    const qs = params.toString();
    const res = await this.get<{
      biases: {
        bias_id: string;
        scope: "provider" | "agent";
        value: string;
        mode: "boost" | "divert" | "exclude";
        weight: number | null;
        reason: string | null;
        created_at: string;
        expires_at: string;
      }[];
    }>(`/routing/bias${qs ? `?${qs}` : ""}`);
    return res.biases;
  }
  async probeShadowPairs(worker_id: string, signal: AbortSignal): Promise<boolean> {
    const response = await this.postWorker<{ available?: boolean }>(
      "/worker/heartbeat",
      { worker_id, shadow_probe: true },
      { signal },
    );
    return response.available === true;
  }
  async postShadowPair(
    worker_id: string,
    shadow_pair: WriteShadowPairInput,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await this.postWorker<{ ok?: boolean; stored?: boolean }>(
      "/worker/heartbeat",
      { worker_id, shadow_pair },
      { signal },
    );
    if (response.stored !== true) throw new Error("daemon did not acknowledge the shadow pair");
  }
  async postHeartbeat(
    worker_id: string,
    signal?: AbortSignal,
    admission?: WorkerAdmission,
  ): Promise<void> {
    await this.postWorker("/worker/heartbeat", { worker_id, admission }, { signal });
  }
  async reregisterWorker(): Promise<void> {
    if (this.workerId === null) throw new Error("worker_id is not registered");
    await this.refreshWorkerRegistration({ reason: "manual" });
  }
  async reconcileDispatchOrphans(
    worker_id: string,
    opts?: { claimed_before?: string; require_claimed_before?: boolean },
  ): Promise<{ requeued: number; exhausted: number; skipped?: "unsupported_daemon" }> {
    // A deferred reconcile must never reach a daemon that would ignore
    // claimed_before: it would requeue dispatches this worker incarnation is
    // actively running. No register capability bit means the daemon predates
    // the bound — refuse the call locally instead of sending it unfiltered.
    if (opts?.require_claimed_before === true && !this.daemonSupportsClaimedBefore) {
      return { requeued: 0, exhausted: 0, skipped: "unsupported_daemon" };
    }
    return await this.postWorker("/worker/reconcile-orphans", {
      worker_id,
      ...(opts?.claimed_before !== undefined ? { claimed_before: opts.claimed_before } : {}),
    });
  }
  async sendProbeAck(worker_id: string, probe_id: string): Promise<void> {
    await this.postWorkerNoContent("/worker/probe-ack", { worker_id, probe_id });
  }
  async reconcileLongLivedOrphans(): Promise<{ reconciled: number }> {
    return await this.post("/long-lived/reconcile-orphans", {});
  }
  async cancelConversation(id: string): Promise<void> {
    await this.post(`/conversations/${id}/cancel`, {});
  }
  async startChain(
    body: ChainStartInput,
  ): Promise<{ conversation_id: string; handoff_id: string }> {
    return await this.post("/chains/start", body);
  }
  async chainStart(
    body: ChainStartInput,
  ): Promise<{ conversation_id: string; handoff_id: string }> {
    return await this.startChain(body);
  }
  async chainWait(input: {
    conversation_id: string;
    timeout_ms?: number;
  }): Promise<{ status: "completed" | "failed" | "timeout" }> {
    const deadline = Date.now() + (input.timeout_ms ?? 60_000);
    while (Date.now() < deadline) {
      const { handoffs: active } = await this.listHandoffs({
        statuses: ["pending", "approved", "redirected", "dispatched"],
        conversation_id: input.conversation_id,
      });
      if (active.length === 0) {
        const { handoffs: terminal } = await this.listHandoffs({
          statuses: ["completed", "failed", "rejected", "expired"],
          conversation_id: input.conversation_id,
        });
        const anyCompleted = terminal.some((h) => h.status === "completed");
        const anyFailed = terminal.some((h) => h.status === "failed");
        return { status: anyCompleted && !anyFailed ? "completed" : "failed" };
      }
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))),
      );
    }
    return { status: "timeout" };
  }
  async chainResponse(input: {
    conversation_id: string;
  }): Promise<{ responses: { text?: string }[] }> {
    const result = await this.getChainResponses(input.conversation_id, "all");
    return { responses: result.responses };
  }
  async getDispatchEvents(input: {
    handoff_id: string;
  }): Promise<{ events: { kind: string; meta?: Record<string, unknown> | null }[] }> {
    const result = await this.getDispatchTimeline(input.handoff_id);
    return {
      events: result.events.flatMap(normalizeDispatchTimelineEvent),
    };
  }
  async createPermission(body: CreatePermissionRequest): Promise<CreatePermissionResult> {
    return await this.post("/permissions", body);
  }
  async getPermission(permission_id: string): Promise<{ permission: PermissionRequestRow }> {
    return await this.get(`/permissions/${encodeURIComponent(permission_id)}`);
  }
  async listPermissions(opts?: {
    status?: string;
    conversation_id?: string;
    parent_handoff_id?: string;
  }): Promise<{ permissions: PermissionRequestRow[] }> {
    const params = new URLSearchParams();
    if (opts?.status) params.set("status", opts.status);
    if (opts?.conversation_id) params.set("conversation_id", opts.conversation_id);
    if (opts?.parent_handoff_id) params.set("parent_handoff_id", opts.parent_handoff_id);
    const qs = params.toString();
    return await this.get(qs ? `/permissions?${qs}` : "/permissions");
  }
  async decidePermission(
    permission_id: string,
    body: ApprovePermissionRequest,
  ): Promise<DecidePermissionResult> {
    return await this.post(`/permissions/${encodeURIComponent(permission_id)}/decide`, body);
  }
  async fetchQuotaStatus(
    args?: string | { since?: string; window?: "24h" | "5h" | "7d" },
  ): Promise<QuotaStatusResponse> {
    const since = typeof args === "string" ? args : args?.since;
    const window = typeof args === "string" ? undefined : args?.window;
    const params = new URLSearchParams();
    if (since) params.set("since", since);
    if (window) params.set("window", window);
    const qs = params.toString();
    return await this.get(qs ? `/usage/quota_status?${qs}` : "/usage/quota_status");
  }
  async *subscribeHandoffEvents(
    opts: { signal?: AbortSignal } = {},
  ): AsyncIterable<HandoffSseEvent> {
    yield* this.subscribeSse<HandoffSseEvent>("/handoffs/events", "handoff", opts.signal);
  }
  async *subscribeWorkerControl(
    opts: { signal?: AbortSignal } = {},
  ): AsyncIterable<WorkerControlSseEvent> {
    yield* this.subscribeSse<WorkerControlSseEvent>("/worker/control", "control", opts.signal);
  }
  async *subscribeConversation(
    id: string,
    opts: { signal?: AbortSignal } = {},
  ): AsyncIterable<ConversationSseEvent> {
    yield* this.subscribeSse<ConversationSseEvent>(
      `/conversations/${id}/stream`,
      "progress",
      opts.signal,
    );
  }

  private async *subscribeSse<T>(
    path: string,
    eventName: string,
    signal?: AbortSignal,
  ): AsyncIterable<T> {
    const { baseUrl, token } = this.resolve();
    const res = await this.fetcher(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      signal,
    });
    if (!res.ok) throw new Error(`penumbra ${path}: HTTP ${String(res.status)}`);
    const body = res.body as ReadableStream<Uint8Array>;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        for (const frame of frames) {
          const eventLine = frame.split("\n").find((l) => l.startsWith(`event: ${eventName}`));
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (dataLine && eventLine) {
            const parsed = JSON.parse(dataLine.slice(6)) as unknown;
            yield parsed as T;
          }
        }
      }
    } finally {
      reader.releaseLock();
      try {
        await body.cancel();
      } catch {
        /* noop */
      }
    }
  }

  private async refreshWorkerRegistration(args: {
    reason: string;
    originalErr?: PenumbraHttpError;
  }): Promise<void> {
    if (this.reregisterInFlight) {
      await this.reregisterInFlight;
      return;
    }
    const workerId = this.workerId;
    if (workerId === null) throw new Error("worker_id is not registered");
    this.reregisterInFlight = (async (): Promise<void> => {
      try {
        await this.registerWorker({ worker_id: workerId, metadata: this.workerMetadata });
        this.logger?.info(
          {
            worker_id: this.workerId,
            reason: args.reason,
            ...(args.originalErr ? { status: args.originalErr.status } : {}),
          },
          "worker auto-reregistered",
        );
      } catch (regErr) {
        if (args.originalErr) {
          const wrapped = new PenumbraHttpError(
            args.originalErr.message,
            args.originalErr.status,
            args.originalErr.body,
          );
          (wrapped as { cause?: unknown }).cause = regErr;
          throw wrapped;
        }
        throw regErr;
      } finally {
        this.reregisterInFlight = null;
      }
    })();
    await this.reregisterInFlight;
  }

  private async withWorkerTokenRetry<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      if (!(err instanceof PenumbraHttpError) || err.status !== 401 || this.workerId === null)
        throw err;
      await this.refreshWorkerRegistration({ reason: "401_retry", originalErr: err });
      return await op();
    }
  }

  private async postWorker<T>(
    path: string,
    body: unknown,
    init?: { signal?: AbortSignal },
  ): Promise<T> {
    return await this.withWorkerTokenRetry(async () => {
      const { baseUrl } = this.resolve();
      const token = this.requireWorkerToken(path);
      const res = await this.fetcher(`${baseUrl}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: init?.signal,
      });
      if (!res.ok) {
        const errorBody = await readJsonOrNull(res);
        throw new PenumbraHttpError(
          `penumbra ${path}: HTTP ${String(res.status)}`,
          res.status,
          errorBody,
        );
      }
      return await readJson<T>(res);
    });
  }
  private async postWorkerNoContent(path: string, body: unknown): Promise<void> {
    await this.withWorkerTokenRetry(async () => {
      const { baseUrl } = this.resolve();
      const token = this.requireWorkerToken(path);
      const res = await this.fetcher(`${baseUrl}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const errorBody = await readJsonOrNull(res);
        throw new PenumbraHttpError(
          `penumbra ${path}: HTTP ${String(res.status)}`,
          res.status,
          errorBody,
        );
      }
      return;
    });
  }

  private requireWorkerToken(path: string): string {
    if (this.workerToken === null) {
      throw new Error(`penumbra ${path}: worker token required; call registerWorker first`);
    }
    return this.workerToken;
  }

  private resolve(): { baseUrl: string; token: string } {
    const root = resolveDaemonStorageRoot({ explicit: this.storageRoot });
    const portPath = join(root, "port");
    const tokenPath = join(root, "token");
    if (!existsSync(portPath) || !existsSync(tokenPath)) {
      throw new Error(`penumbra not running at ${root} (missing port/token)`);
    }
    const port = Number(readFileSync(portPath, "utf8").trim());
    const token = readFileSync(tokenPath, "utf8").trim();
    return { baseUrl: `http://127.0.0.1:${String(port)}`, token };
  }
  private async post<T>(path: string, body: unknown, init?: { signal?: AbortSignal }): Promise<T> {
    const { baseUrl, token } = this.resolve();
    const res = await this.fetcher(`${baseUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: init?.signal,
    });
    if (!res.ok) {
      const errorBody = await readJsonOrNull(res);
      throw new PenumbraHttpError(
        `penumbra ${path}: HTTP ${String(res.status)}`,
        res.status,
        errorBody,
      );
    }
    return await readJson<T>(res);
  }
  private async get<T>(path: string): Promise<T> {
    const { baseUrl, token } = this.resolve();
    const res = await this.fetcher(`${baseUrl}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const errorBody = await readJsonOrNull(res);
      throw new PenumbraHttpError(
        `penumbra ${path}: HTTP ${String(res.status)}`,
        res.status,
        errorBody,
      );
    }
    return await readJson<T>(res);
  }
}

/**
 * HTTP error thrown by PenumbraClient when the daemon returns a non-2xx response.
 * Callers can branch on `status` to distinguish terminal (404, 409, 400) from
 * retryable (network, 5xx) failures without parsing error message strings.
 */
export class PenumbraHttpError extends Error {
  public readonly code: string | undefined;
  public readonly bodyText: string;

  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown = null,
  ) {
    const code = extractErrorCode(body);
    super(code ? `${message} code=${code}` : message);
    this.name = "PenumbraHttpError";
    this.code = code;
    this.bodyText = truncateBodyText(body);
  }
}

function extractErrorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

function truncateBodyText(body: unknown): string {
  if (body === null) return "";
  const text = JSON.stringify(body) as unknown;
  if (typeof text !== "string") return "";
  return text.length > 2_048 ? text.slice(0, 2_048) : text;
}

/** Returns true for HTTP statuses that are NOT worth retrying (definitive outcomes). */
export function isTerminalHttpStatus(status: number): boolean {
  // 4xx other than 408/429 are caller errors that won't change on retry.
  // 408 (timeout) and 429 (rate-limit) are transient.
  if (status === 408 || status === 429) return false;
  return status >= 400 && status < 500;
}
