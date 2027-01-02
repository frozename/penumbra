import type { Database } from "bun:sqlite";

import {
  type Attribution,
  AttributionSchema,
  type RegistrableProjectKind,
} from "@penumbra/api-contract";
import { z } from "zod";

// Projects registered through the API (schema 51, docs/non-git-project-contexts.md 5.1).
// `kind` has no CHECK constraint on purpose: the request schema validates it, and a
// later kind must not need a table rebuild.
export const REGISTERED_PROJECTS_DDL = `
  CREATE TABLE IF NOT EXISTS registered_projects (
    project_id            TEXT PRIMARY KEY,
    kind                  TEXT NOT NULL,
    root_path             TEXT,
    canonical_root_path   TEXT,
    display_name          TEXT,
    eligible_agents_json  TEXT NOT NULL,
    attribution_json      TEXT,
    request_hash          TEXT NOT NULL,
    created_at            TEXT NOT NULL,
    updated_at            TEXT NOT NULL,
    disabled_at           TEXT
  )
`;

/** The cap counts every stored row, disabled ones included; it refuses new ids only. */
export const REGISTERED_PROJECTS_MAX = 256;

export function ensureRegisteredProjectsTable(db: Database): void {
  db.run(REGISTERED_PROJECTS_DDL);
}

export interface RegisteredProjectInsert {
  project_id: string;
  kind: RegistrableProjectKind;
  root_path: string | null;
  canonical_root_path: string | null;
  display_name?: string | null;
  eligible_agents: readonly string[];
  attribution?: Attribution | null;
  request_hash: string;
  created_at: string;
}

export interface RegisteredProjectRow {
  project_id: string;
  /** Stored as written; read as a plain string so a later kind still loads. */
  kind: string;
  root_path: string | null;
  canonical_root_path: string | null;
  display_name: string | null;
  eligible_agents: string[];
  attribution: Attribution | null;
  request_hash: string;
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
}

export type InsertRegisteredProjectResult =
  | { status: "inserted"; row: RegisteredProjectRow }
  | { status: "exists"; row: RegisteredProjectRow }
  | { status: "cap_reached" };

interface StoredRow {
  project_id: string;
  kind: string;
  root_path: string | null;
  canonical_root_path: string | null;
  display_name: string | null;
  eligible_agents_json: string;
  attribution_json: string | null;
  request_hash: string;
  created_at: string;
  updated_at: string;
  disabled_at: string | null;
}

const EligibleAgentsSchema = z.array(z.string());

function decodeJson(projectId: string, column: string, json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    throw new Error(`registered project ${projectId}: ${column} is not valid JSON`);
  }
}

// A corrupt row fails the read: dropping it would silently change who may run there.
function fromStored(row: StoredRow): RegisteredProjectRow {
  const { eligible_agents_json, attribution_json, ...rest } = row;
  const agents = EligibleAgentsSchema.safeParse(
    decodeJson(row.project_id, "eligible_agents_json", eligible_agents_json),
  );
  if (!agents.success) {
    throw new Error(`registered project ${row.project_id}: eligible_agents_json is not a list`);
  }
  let attribution: Attribution | null = null;
  if (attribution_json !== null) {
    const parsed = AttributionSchema.safeParse(
      decodeJson(row.project_id, "attribution_json", attribution_json),
    );
    if (!parsed.success) {
      throw new Error(`registered project ${row.project_id}: attribution_json is invalid`);
    }
    attribution = parsed.data;
  }
  return { ...rest, eligible_agents: agents.data, attribution };
}

export function getRegisteredProject(db: Database, projectId: string): RegisteredProjectRow | null {
  const row = db
    .query<StoredRow, [string]>("SELECT * FROM registered_projects WHERE project_id = ?")
    .get(projectId);
  return row === null ? null : fromStored(row);
}

export function listRegisteredProjects(db: Database): RegisteredProjectRow[] {
  return db
    .query<StoredRow, []>("SELECT * FROM registered_projects ORDER BY project_id")
    .all()
    .map(fromStored);
}

/**
 * Inserts a new row unless the id is taken or the table is full. The count and
 * the insert are one statement, so two concurrent inserts cannot pass the cap.
 * An existing id is returned untouched: the caller compares request_hash.
 */
export function insertRegisteredProject(
  db: Database,
  input: RegisteredProjectInsert,
): InsertRegisteredProjectResult {
  const changes = db
    .query<
      unknown,
      [
        string,
        string,
        string | null,
        string | null,
        string | null,
        string,
        string | null,
        string,
        string,
        string,
        number,
      ]
    >(
      `INSERT INTO registered_projects (
         project_id, kind, root_path, canonical_root_path, display_name,
         eligible_agents_json, attribution_json, request_hash, created_at, updated_at, disabled_at
       )
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
        WHERE (SELECT COUNT(*) FROM registered_projects) < ?
       ON CONFLICT(project_id) DO NOTHING`,
    )
    .run(
      input.project_id,
      input.kind,
      input.root_path,
      input.canonical_root_path,
      input.display_name ?? null,
      JSON.stringify(input.eligible_agents),
      input.attribution === null || input.attribution === undefined
        ? null
        : JSON.stringify(input.attribution),
      input.request_hash,
      input.created_at,
      input.created_at,
      REGISTERED_PROJECTS_MAX,
    ).changes;
  const row = getRegisteredProject(db, input.project_id);
  if (row === null) return { status: "cap_reached" };
  return { status: changes > 0 ? "inserted" : "exists", row };
}

export function setRegisteredProjectDisabled(
  db: Database,
  projectId: string,
  stamp: { disabled_at: string | null; updated_at: string },
): RegisteredProjectRow | null {
  db.query<unknown, [string | null, string, string]>(
    "UPDATE registered_projects SET disabled_at = ?, updated_at = ? WHERE project_id = ?",
  ).run(stamp.disabled_at, stamp.updated_at, projectId);
  return getRegisteredProject(db, projectId);
}
