import type { Database } from "bun:sqlite";

/**
 * Per-handoff token totals from t0 `usage-update` rows.
 *
 * The token counts on a usage-update row are increments: per call when the
 * stdio-acp adapter forwards an ACP usage_update that carries input/output
 * counts (the included-agentic seats, #711) or when the OpenAI-compatible
 * adapter reports a request, and per window delta from the usage pollers. A
 * multi-call dispatch therefore writes one row per call, and the handoff's
 * total is the SUM over its rows. tokens_output had no reader before this one.
 *
 * The handoff predicate matches the t0_events_usage_update_handoff expression
 * index verbatim, so the read seeks that index instead of scanning.
 */
export const HANDOFF_TOKEN_USAGE_SQL = `
    SELECT
      COUNT(*) AS rows_seen,
      SUM(CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_input') AS INTEGER), tokens_in, 0) ELSE COALESCE(tokens_in, 0) END) AS tokens_input,
      SUM(CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_output') AS INTEGER), tokens_out, 0) ELSE COALESCE(tokens_out, 0) END) AS tokens_output,
      SUM(CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_cache_read') AS INTEGER), 0) ELSE 0 END) AS tokens_cache_read,
      SUM(CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.tokens_cache_write') AS INTEGER), 0) ELSE 0 END) AS tokens_cache_write
    FROM t0_events
    WHERE event_type = 'usage-update'
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.handoff_id') END = ?
  `;

export interface HandoffTokenUsage {
  /** Number of usage-update rows recorded for the handoff. */
  rows: number;
  tokens_input: number;
  tokens_output: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
}

export function readHandoffTokenUsage(db: Database, handoffId: string): HandoffTokenUsage {
  type Row = {
    rows_seen: number;
    tokens_input: number | null;
    tokens_output: number | null;
    tokens_cache_read: number | null;
    tokens_cache_write: number | null;
  };
  const row = db.prepare<Row, [string]>(HANDOFF_TOKEN_USAGE_SQL).get(handoffId);
  return {
    rows: row?.rows_seen ?? 0,
    tokens_input: row?.tokens_input ?? 0,
    tokens_output: row?.tokens_output ?? 0,
    tokens_cache_read: row?.tokens_cache_read ?? 0,
    tokens_cache_write: row?.tokens_cache_write ?? 0,
  };
}
