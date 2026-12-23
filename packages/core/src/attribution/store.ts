import type { Attribution } from "@penumbra/api-contract";
import type { Database } from "bun:sqlite";

import { attributionColumns, parseStoredAttribution } from "./schema.js";

const BATCH = 500;

function readAttributions(
  db: Database,
  sql: (placeholders: string) => string,
  ids: readonly string[],
): Map<string, Attribution> {
  const out = new Map<string, Attribution>();
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += BATCH) {
    const chunk = unique.slice(start, start + BATCH);
    const rows = db
      .query<
        { id: string; attribution_json: string | null },
        string[]
      >(sql(chunk.map(() => "?").join(",")))
      .all(...chunk);
    for (const row of rows) {
      const attribution = parseStoredAttribution(row.attribution_json);
      if (attribution !== null) out.set(row.id, attribution);
    }
  }
  return out;
}

export function readHandoffAttributions(
  db: Database,
  handoffIds: readonly string[],
): Map<string, Attribution> {
  return readAttributions(
    db,
    (p) =>
      `SELECT handoff_id AS id, attribution_json FROM handoffs WHERE attribution_json IS NOT NULL AND handoff_id IN (${p})`,
    handoffIds,
  );
}

export function readTaskAttributions(
  db: Database,
  taskIds: readonly string[],
): Map<string, Attribution> {
  return readAttributions(
    db,
    (p) =>
      `SELECT id, attribution_json FROM tasks WHERE attribution_json IS NOT NULL AND id IN (${p})`,
    taskIds,
  );
}

export function writeTaskAttribution(
  db: Database,
  taskId: string,
  attribution: Attribution | null,
): void {
  if (attribution === null) return;
  const columns = attributionColumns(attribution);
  db.query<unknown, [string | null, string | null, string | null, string]>(
    `UPDATE tasks SET attribution_json = ?, attribution_session = ?, attribution_run = ? WHERE id = ?`,
  ).run(columns.attribution_json, columns.attribution_session, columns.attribution_run, taskId);
}

/** SQL fragments for the attribution.session / attribution.run list filters. */
export function attributionFilterClauses(
  filter: { session?: string | undefined; run?: string | undefined },
  column: (name: "attribution_session" | "attribution_run") => string = (name) => name,
): { where: string[]; params: string[] } {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.session !== undefined) {
    where.push(`${column("attribution_session")} = ?`);
    params.push(filter.session);
  }
  if (filter.run !== undefined) {
    where.push(`${column("attribution_run")} = ?`);
    params.push(filter.run);
  }
  return { where, params };
}
