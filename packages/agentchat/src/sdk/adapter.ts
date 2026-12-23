import type { Attribution } from "@penumbra/api-contract";
import type { DispatchEventInput, PermissionProfile } from "@penumbra/core";

import type { WriteToolsExecutor } from "../worker/write-tools-executor.js";
import type { DispatchContinuation } from "./continuation.js";

export interface ToolCallContext {
  toolName: string;
  rawInput: unknown;
  /** Phase 1d — dispatch identity for executor scoping (one-shot terminal registry, audit emit) */
  dispatchId: string;
  /**
   * Set only by adapter code (never from agent-supplied data) when toolName is
   * a canonical delegated fs identity produced on an agentic
   * (deny_sensitive_reads) seat. Only then may an allowed_tools entry of
   * exactly "fs.read_text_file" / "fs.write_text_file" approve the call
   * without an operator round-trip. See matchCanonicalDelegatedFs.
   */
  canonicalDelegatedFs?: true;
}

export type PermissionDecision = "approve" | "reject";

export interface DispatchInput {
  prompt: string;
  conversation: { id: string; project_id: string | null };
  config: Record<string, unknown>;
  long_lived_session?: {
    dispatch_kind?: string | null;
    agent_id?: string | null;
    tick_id?: string | null;
    mcp_tool_allowlist?: string[] | null;
  };
  signal: AbortSignal;
  requestPermission?: (toolCall: ToolCallContext) => Promise<PermissionDecision>;
  /**
   * Dispatch trust mode (per-handoff). Adapters use this to fast-path
   * permission auto-approval under trust-all without consulting requestPermission
   * for every nested tool call, and to advertise a permissive permission level
   * during the ACP handshake when the underlying agent supports that hint.
   * Absent on synthetic callers that haven't been plumbed (treat as "config").
   */
  trust_mode?: "all" | "config";
  /**
   * Permission profile the dispatch must run under (from the handoff row).
   * Natively enforcing adapters apply their own mechanism (opencode-acp injects
   * OPENCODE_CONFIG_CONTENT + disables project config); every other adapter is
   * covered by the worker permission callback + the sandbox wrapper.
   */
  permission_profile?: PermissionProfile | null;
  /**
   * Extra mutable roots the Layer B sandbox must deny writes under alongside
   * the dispatch cwd — the caller's working directory, the project root, the
   * worktree fleet base. Computed once per dispatch by the worker (it owns the
   * handoff row and project registry); adapters union it with their effective
   * cwd when rendering the SBPL profile. Absent on synthetic callers.
   */
  sandbox_deny_roots?: readonly string[];
  /**
   * Set by the worker for scoped seats (`allowed_project_ids`): delegated
   * fs/read_text_file calls must also refuse credential-shaped paths and
   * contents per the sensitive-file rules, so an external-provider seat
   * cannot read secrets out of the dispatch worktree.
   */
  deny_sensitive_reads?: boolean;
  handoff_id?: string;
  /**
   * #714: the handoff's caller attribution envelope, as the daemon presents
   * it. The stdio ACP adapter exports it as PENUMBRA_ATTRIBUTION (JSON) beside
   * PENUMBRA_HANDOFF_ID; nothing reads it for authorization.
   */
  attribution?: Attribution | null;
  /**
   * WP-016: set on the first handoff of a follow-up turn. An adapter that
   * declares continuesAcpSessions resumes or replays it itself; every other
   * adapter gets the replay composed into the prompt before dispatch.
   */
  continuation?: DispatchContinuation;
  executor?: WriteToolsExecutor;
  eventContext?: { handoffId: string; workerId?: string };
  onEvent?: (event: DispatchEventInput) => void;
}

export interface DispatchOutput {
  text: string;
  meta?: {
    model?: string;
    tokens_in?: number;
    tokens_out?: number;
    tokens_input?: number;
    tokens_cache_read?: number;
    tokens_cache_write?: number;
    raw_response?: unknown;
    framework_overhead_ms?: number;
    classifier_declined?: true;
    decline_reason?: "provider_safety_refusal";
    reasoning_content?: string;
    /** Tool calls the adapter observed this turn, absent when the adapter does not track them. */
    tool_calls?: number;
  };
}

export type DispatchEvent =
  | { type: "delta"; text: string }
  | { type: "done"; result: DispatchOutput }
  // Reserved for v2 tool-use plumbing. Adapters do not emit these in v1; the
  // shapes are defined now so adding tool-use later is a non-breaking change.
  | { type: "tool_call"; tool_name: string; args: unknown; call_id: string }
  | { type: "tool_result"; call_id: string; result: unknown }
  | { type: "tool_error"; call_id: string; error: string };

export interface Adapter {
  readonly kind: string;
  /** WP-016: the adapter opens follow-up turns itself (session/load or replay). */
  readonly continuesAcpSessions?: true;
  dispatch(input: DispatchInput): Promise<DispatchOutput>;
  dispatchStream?(input: DispatchInput): AsyncIterable<DispatchEvent>;
  healthcheck?(): Promise<{ ok: boolean; detail?: string }>;
}
