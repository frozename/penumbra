import type { Attribution } from "@penumbra/api-contract";
import type { Database } from "bun:sqlite";

import { parseStoredAttribution } from "./schema.js";

interface AttributionRow {
  attribution_json: string | null;
}

export function readHandoffAttribution(db: Database, handoffId: string): Attribution | null {
  const row = db
    .query<AttributionRow, [string]>("SELECT attribution_json FROM handoffs WHERE handoff_id = ?")
    .get(handoffId);
  return parseStoredAttribution(row?.attribution_json);
}

export function readTaskAttribution(db: Database, taskId: string): Attribution | null {
  const row = db
    .query<AttributionRow, [string]>("SELECT attribution_json FROM tasks WHERE id = ?")
    .get(taskId);
  return parseStoredAttribution(row?.attribution_json);
}

function readConversationRootAttribution(db: Database, conversationId: string): Attribution | null {
  const row = db
    .query<AttributionRow, [string]>(
      `SELECT attribution_json FROM handoffs
        WHERE conversation_id = ? AND parent_handoff_id IS NULL
        ORDER BY ts ASC LIMIT 1`,
    )
    .get(conversationId);
  return parseStoredAttribution(row?.attribution_json);
}

/**
 * The attribution a new handoff is stored with: its parent's, else the
 * conversation root's, with `attempt` cleared. Only a handoff with neither keeps
 * the caller-supplied envelope, so a follow-on hop can never re-attribute itself.
 */
export function inheritHandoffAttribution(
  db: Database,
  hop: { parent_handoff_id: string | null; conversation_id: string },
  supplied: Attribution | null,
): Attribution | null {
  const inherited =
    (hop.parent_handoff_id === null ? null : readHandoffAttribution(db, hop.parent_handoff_id)) ??
    readConversationRootAttribution(db, hop.conversation_id);
  if (inherited !== null) return { ...inherited, attempt: null };
  return supplied;
}

/** A child task carries its parent's attribution with `task` cleared. */
export function inheritTaskAttribution(
  db: Database,
  parentTaskId: string | null,
  supplied: Attribution | null,
): Attribution | null {
  const inherited = parentTaskId === null ? null : readTaskAttribution(db, parentTaskId);
  if (inherited !== null) return { ...inherited, task: null };
  return supplied;
}
