import type { Database } from "bun:sqlite";

// Caller attribution envelope (schema 50). attribution_json holds the validated
// envelope (at most 512 bytes, enforced in code); session and run are copied out
// of it for the list filters. All three stay NULL on unattributed rows.
export const ATTRIBUTION_ADDITIVE_COLUMNS: [string, string][] = [
  ["attribution_json", "TEXT"],
  ["attribution_session", "TEXT"],
  ["attribution_run", "TEXT"],
];

// Partial: only attributed rows enter the index, so building it over an
// existing store scans the table once and writes nothing.
export const ATTRIBUTION_INDEX_SQL = [
  `CREATE INDEX IF NOT EXISTS handoffs_by_attr_session ON handoffs(attribution_session, ts) WHERE attribution_session IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS tasks_by_attr_session ON tasks(attribution_session, created_at) WHERE attribution_session IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS handoffs_by_attr_run ON handoffs(attribution_run, ts) WHERE attribution_run IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS tasks_by_attr_run ON tasks(attribution_run, created_at) WHERE attribution_run IS NOT NULL`,
] as const;

export function ensureAttributionIndexes(db: Database): void {
  for (const sql of ATTRIBUTION_INDEX_SQL) db.run(sql);
}
