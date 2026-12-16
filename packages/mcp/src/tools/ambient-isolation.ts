import { type IsolationRequirement, IsolationRequirementSchema } from "@penumbra/api-contract";
import { EnvSchema } from "@penumbra/config";

import { type DaemonClient, DaemonHttpError } from "../daemon-client.js";

/**
 * #713: the isolation requirement a chain started from inside a dispatch must
 * carry.
 *
 * The daemon authenticates the penumbra MCP server with the shared config
 * token, so unlike a per-worker bearer it has no identity to inherit the
 * requirement from. The dispatch identity does live here: the worker injects
 * PENUMBRA_HANDOFF_ID into the MCP child env. So an agent's own tool call
 * cannot open an unconstrained chain out of a constrained dispatch — the
 * ambient handoff's requirement is raised onto the start, strongest-wins, the
 * same rule the daemon applies to a worker principal that already holds one.
 */

const REQUIREMENT_STRENGTH: Record<IsolationRequirement, number> = {
  none: 0,
  t1_required: 1,
};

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

/** Strongest of a requested and an inherited requirement: a weaker one never wins. */
export function strongestIsolationRequirement(
  requested: IsolationRequirement | undefined,
  inherited: IsolationRequirement | null,
): IsolationRequirement | undefined {
  if (inherited === null) return requested;
  if (requested === undefined) return inherited;
  return REQUIREMENT_STRENGTH[inherited] > REQUIREMENT_STRENGTH[requested] ? inherited : requested;
}

/**
 * The requirement recorded on the ambient handoff, or null when there is no
 * ambient dispatch or the daemon serves nothing to inherit. A handoff the
 * daemon no longer has cannot constrain this start, and failing the start over
 * a stale id would wedge a live dispatch.
 */
export async function ambientIsolationRequirement(
  daemon: DaemonClient,
  handoffId: string | undefined,
): Promise<IsolationRequirement | null> {
  if (handoffId === undefined) return null;
  let row: unknown;
  try {
    row = (await daemon.getHandoff(handoffId)).handoff;
  } catch (err) {
    if (err instanceof DaemonHttpError && err.status === 404) return null;
    throw err;
  }
  const parsed = IsolationRequirementSchema.safeParse(
    (row as { isolation_requirement?: unknown } | null)?.isolation_requirement ?? null,
  );
  return parsed.success ? parsed.data : null;
}
