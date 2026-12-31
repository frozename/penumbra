import type {
  ChainStartRequest,
  PermissionProfile,
  ScratchWorktreeHandle,
  Services,
  TaskClass,
} from "@penumbra/core";

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

export type AgentChatConfigLike = {
  agents?: Record<string, unknown>[];
  default_roles?: Record<string, string>;
  providers?: Record<string, unknown>[];
  workloads?: unknown;
  [key: string]: unknown;
};

export type WorkflowCtx<TArgs = Record<string, unknown>> = {
  dispatch(input: {
    agent: string;
    message: string;
    task_type?: string;
    task_class?: TaskClass;
    parent_handoff_id?: string;
    use_worktree?: boolean;
    branch_base?: string;
    project_id?: string;
    workflowRunId?: string;
    permission_profile?: PermissionProfile;
    max_hops?: number;
    /** Daemon-owned scratch-worktree path the dispatch runs in (P6). Only
     *  meaningful alongside use_worktree:false on the in-process daemon
     *  path; the HTTP route rejects it. */
    cwd_override?: string;
  }): Promise<{
    conversation_id: string;
    handoff_id: string;
    permission_profile?: PermissionProfile | null;
  }>;
  awaitChain(
    conversationId: string,
    opts?: { timeoutMs?: number; lateResponseGraceMs?: number },
  ): Promise<{
    status: "completed" | "failed" | "timeout";
    final_agent: string | null;
    response_text: string | null;
    /** Why a failed chain failed: the root handoff's resolution_reason, or
     *  completed_without_final_response. Absent on completed and timeout. */
    failure_reason?: string;
  }>;
  cancel(conversationId: string): Promise<void>;
  fileWrite(relativePath: string, body: string): Promise<string>;
  db?: () => Database;
  progress?(message: string, meta?: Record<string, unknown>): void;
  config: AgentChatConfigLike;
  cwd: string;
  storageRoot: string;
  project: string;
  args: TArgs;
  deadline?(): { remaining_ms: number | null; expired: boolean };
  /** Lazily acquires the run's daemon-owned scratch worktree; idempotent —
   *  every call in a run returns the same handle. Absent when the hosting
   *  services have no scratch service (test stubs, bare ctxs). */
  scratchWorktree?: {
    acquire(opts?: { ref?: string }): Promise<ScratchWorktreeHandle>;
  };
  worktreeInspect?(handoffId: string): Promise<{
    worktree: {
      handoffId: string;
      path: string;
      branchName: string;
      storageRoot: string;
      createdAt: string;
      status: "created" | "merged" | "failed" | "expired";
      projectId?: string;
      worktreeMode: "symlink_mirror" | "isolated_install";
    };
    diff_against_main: string;
    branch_log: string;
    head_sha: string;
    branch_name: string;
    base_ref: string;
    base_sha?: string;
    merge_base_sha?: string;
    base_scope?: "task" | "stack" | "fallback";
    base_fallback: boolean;
    base_attempted_ref: string;
    base_fallback_reason: "unresolvable" | "rejected_ref" | "chain_limit" | null;
    dirty: boolean;
    truncation: {
      diff_against_main: boolean;
      branch_log: boolean;
      total: boolean;
    };
  } | null>;
};

type DisposableWorkflowCtx<TArgs = Record<string, unknown>> = WorkflowCtx<TArgs> & {
  deadline(): { remaining_ms: number | null; expired: boolean };
  dispose: () => void;
};

type ChainTerminalSnapshot = {
  terminal: boolean;
  status: "completed" | "failed";
  final_agent: string | null;
  response_text: string | null;
  failure_reason?: string;
};

export type BuildWorkflowCtxDeps<TArgs = Record<string, unknown>> = {
  services: Services;
  cwd: string;
  storageRoot: string;
  project: string;
  agentchatConfig: AgentChatConfigLike;
  args?: TArgs;
  parentHandoffId?: string;
  workflowRunId?: string | null;
  progressIdentity?: {
    project: string;
    sessionId: string | null;
    userId: string;
    machineId: string;
    workflowRunId: string | null;
  };
  chainStart: (input: ChainStartRequest) => Promise<Response> | Response;
  chainCancel?: (conversationId: string) => Promise<void> | void;
  readChainStatus?: (conversationId: string) => Promise<ChainTerminalSnapshot>;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  runTimeoutMs?: number;
};

function resolveWritePath(inputPath: string, cwd: string, storageRoot: string): string {
  const absPath = isAbsolute(inputPath)
    ? resolve(inputPath)
    : inputPath.startsWith("./")
      ? resolve(cwd, inputPath)
      : resolve(storageRoot, inputPath);
  const realAbsPath = canonicalizePathForWrite(absPath);
  const roots = [cwd, storageRoot].map(canonicalizePathForWrite);
  const allowed = roots.some(
    (root) => realAbsPath === root || realAbsPath.startsWith(`${root}${sep}`),
  );
  if (!allowed) {
    throw new Error(`fileWrite path outside allowed roots: ${inputPath}`);
  }
  return realAbsPath;
}

function canonicalizePathForWrite(path: string): string {
  const absPath = resolve(path);
  try {
    return realpathSync(absPath);
  } catch {
    const missing: string[] = [];
    let cursor = absPath;
    for (;;) {
      missing.unshift(basename(cursor));
      const parent = dirname(cursor);
      if (parent === cursor) return absPath;
      cursor = parent;
      try {
        const realParent = realpathSync(cursor);
        return resolve(realParent, ...missing);
      } catch {
        // keep climbing — parent directory may not yet exist
      }
    }
  }
}

async function readJsonBody(res: Response): Promise<unknown> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return await res.json().catch(() => null);
  }
  const text = await res.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { message: text };
  }
}

type HandoffLike = {
  handoff_id: string;
  status: string;
  resolved_at: string | null;
  resolution_reason?: string | null;
};

const COMPLETED_WITHOUT_FINAL_RESPONSE = "completed_without_final_response";

function snapshotFromHandoff(
  services: Services,
  conversationId: string,
  handoff: HandoffLike,
): ChainTerminalSnapshot {
  if (
    handoff.status !== "completed" &&
    handoff.status !== "failed" &&
    handoff.status !== "rejected"
  ) {
    return {
      terminal: false,
      status: "failed",
      final_agent: null,
      response_text: null,
    };
  }

  const responses = services.chainReader.getResponses(conversationId, "final", {
    handoff_id: handoff.handoff_id,
  });
  const final = responses[0] ?? null;
  const hasResponse = typeof final?.text === "string" && final.text.length > 0;

  if (handoff.status === "completed" && handoff.resolved_at !== null && !hasResponse) {
    return {
      terminal: true,
      status: "failed",
      final_agent: null,
      response_text: null,
      failure_reason: COMPLETED_WITHOUT_FINAL_RESPONSE,
    };
  }

  const status = handoff.status === "completed" ? "completed" : "failed";
  const responseText = hasResponse ? final.text : null;
  const failureReason = status === "failed" ? handoff.resolution_reason : null;

  return {
    terminal: true,
    status,
    final_agent: final?.agent ?? null,
    response_text: responseText,
    ...(failureReason ? { failure_reason: failureReason } : {}),
  };
}

function readChainSnapshotSync(services: Services, conversationId: string): ChainTerminalSnapshot {
  const notTerminal: ChainTerminalSnapshot = {
    terminal: false,
    status: "failed",
    final_agent: null,
    response_text: null,
  };

  const getRootForConversation = (
    services.handoffReader as {
      getRootForConversation?: (
        conversationId: string,
      ) => ReturnType<Services["handoffReader"]["getLatestForConversation"]>;
    }
  ).getRootForConversation;

  if (typeof getRootForConversation === "function") {
    const root = getRootForConversation.call(services.handoffReader, conversationId);
    if (!root) return notTerminal;
    return snapshotFromHandoff(services, conversationId, root);
  }

  const latest = services.handoffReader.getLatestForConversation(conversationId);
  if (!latest) return notTerminal;
  return snapshotFromHandoff(services, conversationId, latest);
}

function defaultReadChainStatus(
  services: Services,
  conversationId: string,
): Promise<ChainTerminalSnapshot> {
  return Promise.resolve(readChainSnapshotSync(services, conversationId));
}

type DispatchInput = Parameters<WorkflowCtx["dispatch"]>[0];
type DispatchResult = Awaited<ReturnType<WorkflowCtx["dispatch"]>>;
type AwaitChainResult = Awaited<ReturnType<WorkflowCtx["awaitChain"]>>;
type CancelResult = Awaited<ReturnType<WorkflowCtx["cancel"]>>;

function buildChainStartRequest<TArgs>(
  input: DispatchInput,
  deps: BuildWorkflowCtxDeps<TArgs>,
): ChainStartRequest & { workflow_run_id?: string } {
  const req: ChainStartRequest & { workflow_run_id?: string } = {
    initial_agent: input.agent,
    message: input.message,
    dispatch_kind: "workflow",
  };
  if (deps.workflowRunId) req.workflow_run_id = deps.workflowRunId;
  if (input.task_type) req.task_type = input.task_type as ChainStartRequest["task_type"];
  const parentHandoff = input.parent_handoff_id ?? deps.parentHandoffId;
  if (parentHandoff) req.parent_handoff_id = parentHandoff;
  if (input.use_worktree !== undefined) req.use_worktree = input.use_worktree;
  if (input.task_class !== undefined) req.task_class = input.task_class;
  if (input.branch_base) req.branch_base = input.branch_base;
  if (input.workflowRunId) req.workflow_run_id = input.workflowRunId;
  if (input.permission_profile !== undefined) {
    req.permission_profile = input.permission_profile;
  }
  if (input.max_hops !== undefined) req.max_hops = input.max_hops;
  if (input.cwd_override !== undefined) req.cwd_override = input.cwd_override;
  const effectiveProjectId = input.project_id ?? deps.project;
  if (effectiveProjectId) req.project_id = effectiveProjectId;
  // The workflow's own cwd is the originating caller root: persist it so a
  // profiled dispatch's write sandbox denies it even when the dispatch cwd is
  // elsewhere (or the workflow has no worktree at all).
  req.caller_cwd = deps.cwd;
  return req;
}

async function dispatchImpl<TArgs>(
  input: DispatchInput,
  deps: BuildWorkflowCtxDeps<TArgs>,
): Promise<DispatchResult> {
  const req = buildChainStartRequest(input, deps);
  const res = await deps.chainStart(req);
  const payload = await readJsonBody(res);
  if (!res.ok) {
    throw new Error(
      `chain.start failed with ${String(res.status)}: ${
        payload ? JSON.stringify(payload) : `HTTP ${String(res.status)}`
      }`,
    );
  }

  const payloadObj =
    payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const conversationId = payloadObj?.conversation_id;
  const handoffId = payloadObj?.handoff_id;
  if (typeof conversationId !== "string" || typeof handoffId !== "string") {
    throw new Error("chain.start response missing conversation_id/handoff_id");
  }
  const profileEcho = payloadObj?.permission_profile;
  if (input.permission_profile !== undefined && profileEcho !== input.permission_profile) {
    throw new Error(
      `permission_profile_echo_mismatch: requested ${input.permission_profile} but chain_start echoed ${JSON.stringify(profileEcho)}`,
    );
  }
  return {
    conversation_id: conversationId,
    handoff_id: handoffId,
    ...(profileEcho !== undefined
      ? { permission_profile: profileEcho as PermissionProfile | null }
      : {}),
  };
}

async function cancelImpl<TArgs>(
  conversationId: string,
  deps: BuildWorkflowCtxDeps<TArgs>,
): Promise<CancelResult> {
  await deps.chainCancel?.(conversationId);
}

function awaitResultFromSnapshot(snapshot: ChainTerminalSnapshot): AwaitChainResult {
  return {
    status: snapshot.status,
    final_agent: snapshot.final_agent,
    response_text: snapshot.response_text,
    ...(snapshot.failure_reason !== undefined ? { failure_reason: snapshot.failure_reason } : {}),
  };
}

type AwaitChainDeps = {
  readChainStatus: (conversationId: string) => Promise<ChainTerminalSnapshot>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollIntervalMs: number;
  deadline: () => { remaining_ms: number | null; expired: boolean };
};

// eslint-disable-next-line sonarjs/cognitive-complexity -- Preserve chain awaiting under the shared run deadline while grandfathering its pre-existing complexity.
async function awaitChainImpl(
  conversationId: string,
  opts: { timeoutMs?: number; lateResponseGraceMs?: number } | undefined,
  ac: AwaitChainDeps,
): Promise<AwaitChainResult> {
  const timeoutMs = opts?.timeoutMs ?? 120000;
  const lateResponseGraceMs = opts?.lateResponseGraceMs ?? 90000;
  const start = ac.now();
  const dl = ac.deadline();
  const remaining = dl.remaining_ms;
  const bounded = remaining !== null;
  const effectiveTimeout = bounded ? Math.min(timeoutMs, remaining) : timeoutMs;
  if (effectiveTimeout <= 0) {
    return { status: "timeout", final_agent: null, response_text: null };
  }
  let intervalMs = ac.pollIntervalMs;
  let firstTerminalAt: number | null = null;
  let lastTerminalSnapshot: ChainTerminalSnapshot | null = null;

  while (ac.now() - start < effectiveTimeout) {
    const status = await ac.readChainStatus(conversationId);
    if (status.terminal) {
      const hasResponse = status.response_text !== null && status.response_text.length > 0;
      if (hasResponse) return awaitResultFromSnapshot(status);
      lastTerminalSnapshot = status;
      firstTerminalAt ??= ac.now();
      if (ac.now() - firstTerminalAt >= lateResponseGraceMs) {
        return awaitResultFromSnapshot(status);
      }
    }
    const remainingCall = effectiveTimeout - (ac.now() - start);
    if (remainingCall <= 0) break;
    const sleepMs = bounded ? Math.min(intervalMs, remainingCall) : intervalMs;
    await ac.sleep(sleepMs);
    intervalMs = Math.min(intervalMs * 1.5, 2000);
  }

  if (lastTerminalSnapshot) return awaitResultFromSnapshot(lastTerminalSnapshot);

  return {
    status: "timeout",
    final_agent: null,
    response_text: null,
  };
}

async function fileWriteImpl(
  relativePath: string,
  body: string,
  cwd: string,
  storageRoot: string,
): Promise<string> {
  const path = resolveWritePath(relativePath, cwd, storageRoot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body, "utf8");
  return path;
}

function safeProgressMeta(meta: Record<string, unknown> | undefined): unknown {
  if (meta === undefined) return null;
  try {
    JSON.stringify(meta);
    return meta;
  } catch {
    return null;
  }
}

function recordProgress<TArgs = Record<string, unknown>>(
  message: string,
  meta: Record<string, unknown> | undefined,
  deps: BuildWorkflowCtxDeps<TArgs>,
): void {
  const runId = deps.progressIdentity?.workflowRunId ?? deps.workflowRunId;
  if (!runId) return;

  const identity = deps.progressIdentity ?? {
    project: deps.project,
    sessionId: null,
    userId: "penumbra",
    machineId: "unknown",
    workflowRunId: runId,
  };

  const db = (deps.services as { db?: Database }).db;
  if (!db) return;

  try {
    const now = deps.now ?? ((): number => Date.now());
    const ts = new Date(now()).toISOString();
    const payload = {
      workflow_run_id: runId,
      message,
      meta: safeProgressMeta(meta),
    };
    const eventId =
      typeof (deps.services as { uuid?: () => string }).uuid === "function"
        ? (deps.services as { uuid: () => string }).uuid()
        : randomUUID();
    db.prepare(
      `
      INSERT INTO t0_events (
        event_id, ts, ingest_ts, source, source_detail, project_id,
        user_id, machine_id, session_id, event_type, lane,
        provider, model, tokens_in, tokens_out, cost_usd, latency_ms,
        request_id, payload_json, payload_summary, origin
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?
      )
    `,
    ).run(
      eventId,
      ts,
      ts,
      "agentchat",
      "workflows",
      identity.project,
      identity.userId,
      identity.machineId,
      identity.sessionId,
      "workflow.progress",
      "local",
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      JSON.stringify(payload),
      message,
      null,
    );
  } catch (err) {
    (deps.services.log as { warn?: (...args: unknown[]) => void } | undefined)?.warn?.(
      { err, workflow_run_id: runId },
      "workflow progress event write failed",
    );
  }
}

export function buildWorkflowCtx<TArgs = Record<string, unknown>>(
  deps: BuildWorkflowCtxDeps<TArgs>,
): DisposableWorkflowCtx<TArgs> {
  const sleep =
    deps.sleep ??
    ((ms: number): Promise<void> =>
      new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  const now = deps.now ?? ((): number => Date.now());
  const pollIntervalMs = deps.pollIntervalMs ?? 200;
  const readChainStatus =
    deps.readChainStatus ??
    ((conversationId: string): Promise<ChainTerminalSnapshot> =>
      defaultReadChainStatus(deps.services, conversationId));
  const runTimeoutMs = deps.runTimeoutMs;
  const runStart = now();
  const deadline = (): { remaining_ms: number | null; expired: boolean } => {
    if (runTimeoutMs === undefined) return { remaining_ms: null, expired: false };
    const remaining = runTimeoutMs - (now() - runStart);
    return { remaining_ms: remaining > 0 ? remaining : 0, expired: remaining <= 0 };
  };
  let workflowDb: Database | null = null;
  const ac: AwaitChainDeps = { readChainStatus, sleep, now, pollIntervalMs, deadline };
  let scratchPromise: Promise<ScratchWorktreeHandle> | null = null;

  const ctx: DisposableWorkflowCtx<TArgs> = {
    dispatch: async (input): Promise<DispatchResult> => {
      if (deadline().expired) {
        throw new Error("workflow run deadline expired; dispatch rejected");
      }
      return await dispatchImpl(input, deps);
    },
    awaitChain: (conversationId, opts): Promise<AwaitChainResult> =>
      awaitChainImpl(conversationId, opts, ac),
    cancel: (conversationId): Promise<CancelResult> => cancelImpl(conversationId, deps),
    fileWrite: (relativePath, body): Promise<string> =>
      fileWriteImpl(relativePath, body, deps.cwd, deps.storageRoot),
    db: (): Database => {
      workflowDb ??= new Database(join(deps.storageRoot, "db.sqlite"), { readonly: true });
      return workflowDb;
    },
    progress: (message: string, meta?: Record<string, unknown>): void => {
      recordProgress(message, meta, deps);
    },
    config: deps.agentchatConfig,
    cwd: deps.cwd,
    storageRoot: deps.storageRoot,
    project: deps.project,
    args: deps.args ?? ({} as TArgs),
    deadline,
    scratchWorktree: {
      acquire: (acquireOpts): Promise<ScratchWorktreeHandle> => {
        const runId = deps.workflowRunId;
        if (typeof runId !== "string" || runId.length === 0) {
          return Promise.reject(new Error("scratch worktree acquire requires a workflow_run_id"));
        }
        scratchPromise ??= deps.services.scratchWorktrees.acquire({
          owner_run_id: runId,
          cwd: deps.cwd,
          project_id: deps.services.projectRegistry?.get(deps.project)?.project_id ?? undefined,
          ref: acquireOpts?.ref,
        });
        return scratchPromise;
      },
    },
    dispose: (): void => {
      workflowDb?.close();
      workflowDb = null;
    },
  };
  return ctx;
}
