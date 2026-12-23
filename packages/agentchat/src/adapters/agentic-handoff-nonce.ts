import { createHash } from "node:crypto";

import type { DispatchInput } from "../sdk/adapter.js";

/**
 * Per-handoff nonce for agentic (deny_sensitive_reads) dispatches (#711).
 *
 * Derived, not random: the first 12 hex chars of sha256(handoff_id). Two
 * handoffs with identical task text therefore send different first-request
 * bodies upstream, while a retry of the same handoff sends the same nonce.
 * It is appended after the task text, never prepended, so a worker retry
 * preamble still leads the message and the agentic preload keeps refusing it.
 */
export const AGENTIC_HANDOFF_NONCE_HEX_CHARS = 12;

export function agenticHandoffNonce(handoffId: string): string {
  return createHash("sha256")
    .update(handoffId)
    .digest("hex")
    .slice(0, AGENTIC_HANDOFF_NONCE_HEX_CHARS);
}

export function agenticPromptText(
  input: Pick<DispatchInput, "prompt" | "handoff_id" | "deny_sensitive_reads">,
): string {
  if (input.deny_sensitive_reads !== true) return input.prompt;
  if (input.handoff_id === undefined || input.handoff_id.length === 0) return input.prompt;
  return `${input.prompt}\n\n[penumbra-handoff-nonce: ${agenticHandoffNonce(input.handoff_id)}]`;
}
