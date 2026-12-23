/**
 * #713 r16: a hook firing inside a dispatch posts the agent's own session
 * content (prompts, subagent responses) to the daemon. Declaring the ambient
 * handoff lets the daemon stamp that session's content provenance when the
 * dispatch requires t1 isolation, so the session's summary drafts escalate
 * instead of filing unconstrained. Keep the literal in sync with the
 * daemon-side AMBIENT_HANDOFF_ID_HEADER.
 */
export const AMBIENT_HANDOFF_ID_HEADER = "x-penumbra-handoff-id";

/** The ambient declaration headers for one hook request to the daemon. */
export function ambientHandoffHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const handoffId = env.PENUMBRA_HANDOFF_ID?.trim();
  return handoffId ? { [AMBIENT_HANDOFF_ID_HEADER]: handoffId } : {};
}
