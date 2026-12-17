import { createHash } from "node:crypto";

// Per-handoff request nonce for the included text work loop. The credit gateway
// refuses a byte-identical request body permanently, so the same task text
// dispatched again must differ. The nonce is derived from the handoff id alone:
// stable across retries of one handoff, different across handoffs. The agentic
// seat preload uses the same derivation.
export function handoffNonce(handoffId: string): string {
  if (typeof handoffId !== "string" || !handoffId.trim()) throw new Error("Missing handoff id");
  return createHash("sha256").update(handoffId).digest("hex").slice(0, 12);
}

/** The line appended, on its own line, to the end of the user message. */
export function nonceLine(nonce: string): string {
  if (!/^[a-f0-9]{12}$/.test(nonce)) throw new Error("Invalid handoff nonce");
  return "[handoff:" + nonce + "]";
}

/** The exact user message the seat sends for a permitted prompt. */
export function withNonce(prompt: string, nonce: string): string {
  return prompt + "\n" + nonceLine(nonce);
}
