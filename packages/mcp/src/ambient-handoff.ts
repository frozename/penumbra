import { EnvSchema } from "@penumbra/config";

/**
 * #713: the dispatch an MCP server runs inside. The daemon authenticates the
 * penumbra MCP server with the shared config token, so it has no other
 * identity to inherit an isolation requirement from; every daemon request
 * declares the ambient handoff here and the daemon resolves and raises the
 * requirement from its recorded dispatch event, strongest-wins. The daemon
 * cannot enforce this for a caller that does not declare it, which is why the
 * header rides every request rather than only chain starts.
 *
 * Keep the literal in sync with the daemon-side AMBIENT_HANDOFF_ID_HEADER.
 */
export const AMBIENT_HANDOFF_ID_HEADER = "x-penumbra-handoff-id";

/**
 * The dispatch this MCP server runs inside, if any. Parsed through the config
 * env registry one key at a time: a full parse would fail the start over an
 * unrelated malformed variable.
 */
export function ambientHandoffId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const schema = EnvSchema.shape["PENUMBRA_HANDOFF_ID"];
  const parsed = schema?.safeParse(env["PENUMBRA_HANDOFF_ID"]);
  if (!parsed?.success) return undefined;
  const value = parsed.data;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** The ambient declaration headers for one daemon request. */
export function ambientHandoffHeaders(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const handoffId = ambientHandoffId(env);
  return handoffId === undefined ? {} : { [AMBIENT_HANDOFF_ID_HEADER]: handoffId };
}
