import type { AgentOptions } from "@penumbra/config";
import type { DispatchEventInput, HandoffRow } from "@penumbra/core";

import type { SandboxLeaseRecords } from "./sandbox-lease-record.js";
import type { WriteToolsExecutorOpts } from "./write-tools-executor.js";

import { createDispatchIsolationEmit } from "./isolation-event-emit.js";
import { workspaceContextOf } from "./non-git-guard.js";
import { resolveSandboxConfig } from "./sandbox-config.js";

export interface DispatchExecutorDeps {
  workerId: string;
  log: WriteToolsExecutorOpts["logger"];
  /** Audit sink for the executor's observation events (daemon /observations). */
  observeAudit: (event: Record<string, unknown>) => Promise<unknown>;
  /** Dispatch-event sink for the isolation markers (daemon /dispatch-events). */
  postDispatchEvents: (events: DispatchEventInput[]) => Promise<void>;
  heavyJobGate?: WriteToolsExecutorOpts["heavyJobGate"];
  remoteHeavy?: WriteToolsExecutorOpts["remoteHeavy"];
  remoteShadow?: WriteToolsExecutorOpts["remoteShadow"];
  /** Lease records for the handoff's llamactl sandbox runs. */
  leaseRecordsForHandoff?: (handoffId: string) => SandboxLeaseRecords;
}

export function summarizeAuditPayload(eventType: string, payload: unknown): string {
  const typed = payload as Record<string, unknown> | null;
  if (!typed || typeof typed !== "object") {
    return eventType;
  }
  const path = typeof typed.path === "string" ? typed.path : null;
  const terminalId = typeof typed.terminal_id === "string" ? typed.terminal_id : null;
  const reason = typeof typed.reason === "string" ? typed.reason : null;
  const detail = path ?? terminalId ?? reason;
  return detail ? `${eventType}: ${detail}` : eventType;
}

/**
 * #713: assembles the WriteToolsExecutor options for one dispatch. Kept out
 * of the worker bin so an end-to-end dispatch test can run the exact options
 * construction the worker performs: the handoff row the worker dispatches
 * from — list row, SSE row, or :id row — must reach the executor as
 * `isolationRequirement`.
 */
export function buildDispatchExecutorOptions(
  handoff: HandoffRow,
  agentOptions: AgentOptions,
  worktreeRoot: string,
  permissionCallback: WriteToolsExecutorOpts["permissionCallback"],
  sandboxDenyRoots: readonly string[] | undefined,
  deps: DispatchExecutorDeps,
): WriteToolsExecutorOpts {
  return {
    worktreeRoot,
    ...(sandboxDenyRoots === undefined ? {} : { sandboxDenyRoots }),
    permissionCallback,
    auditEmitter: {
      emit: async (eventType, payload): Promise<void> => {
        await deps.observeAudit({
          ts: new Date().toISOString(),
          source: "agentchat",
          event_type: eventType,
          lane: "cli-subscription",
          project_id: handoff.project_id ?? null,
          user_id: handoff.to_agent,
          machine_id: "local",
          session_id: handoff.conversation_id,
          payload_json: payload,
          payload_summary: summarizeAuditPayload(eventType, payload).slice(0, 240),
        });
      },
    },
    sandboxConfig: resolveSandboxConfig(agentOptions),
    logger: deps.log,
    handoffId: handoff.handoff_id,
    dispatchId: handoff.handoff_id,
    permissionProfile: handoff.permission_profile ?? null,
    ...(handoff.isolation_requirement !== undefined && handoff.isolation_requirement !== null
      ? { isolationRequirement: handoff.isolation_requirement }
      : {}),
    isolationEvents: createDispatchIsolationEmit({
      handoffId: handoff.handoff_id,
      workerId: deps.workerId,
      post: (events) => deps.postDispatchEvents(events),
      onWarn: (message, err) => {
        deps.log.warn({ event: "isolation.event_post_failed" }, message);
      },
    }),
    ...(deps.heavyJobGate === undefined ? {} : { heavyJobGate: deps.heavyJobGate }),
    ...(deps.remoteHeavy === undefined ? {} : { remoteHeavy: deps.remoteHeavy }),
    ...(deps.remoteShadow === undefined ? {} : { remoteShadow: deps.remoteShadow }),
    ...(deps.leaseRecordsForHandoff === undefined
      ? {}
      : { leaseRecords: deps.leaseRecordsForHandoff(handoff.handoff_id) }),
    remoteLog: deps.log,
    ...(handoff.project_id === null ? {} : { remoteRepo: handoff.project_id }),
    // A workspace-context handoff runs in its attempt directory, which is not a git checkout.
    ...(workspaceContextOf(handoff) === undefined ? {} : { gitWorktree: false }),
  };
}
