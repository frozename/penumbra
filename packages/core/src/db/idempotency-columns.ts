import type { Database } from "bun:sqlite";

// Start-route Idempotency-Key (#715, schema 50). A key lives on the row its
// first start created: handoffs for POST /chains/start, tasks for POST /tasks
// and the ad-hoc session route. idempotency_response_json holds the original
// chain-start response (at most 8 KiB, enforced in code); a task replay is
// rebuilt from its row. All columns stay NULL on rows started without a key.
export const HANDOFFS_IDEMPOTENCY_COLUMNS: [string, string][] = [
  ["idempotency_key", "TEXT"],
  ["idempotency_request_hash", "TEXT"],
  ["idempotency_response_json", "TEXT"],
];

export const TASKS_IDEMPOTENCY_COLUMNS: [string, string][] = [
  ["idempotency_key", "TEXT"],
  ["idempotency_request_hash", "TEXT"],
];

// Unique and partial: a concurrent duplicate fails its insert instead of
// starting twice, unkeyed rows never enter the index, and building it over an
// existing store scans each table once and writes nothing.
export const IDEMPOTENCY_INDEX_SQL = [
  `CREATE UNIQUE INDEX IF NOT EXISTS handoffs_idempotency_key ON handoffs(idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS tasks_idempotency_key ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL`,
] as const;

export function ensureIdempotencyIndexes(db: Database): void {
  for (const sql of IDEMPOTENCY_INDEX_SQL) db.run(sql);
}
