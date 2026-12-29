import type { Database } from "bun:sqlite";

import { createHash } from "node:crypto";

import { parseStoredAttribution } from "../attribution/schema.js";

/**
 * #715 start-route Idempotency-Key storage. One key namespace per route
 * family: `chain_start` keys live on the handoff a chain start created,
 * `task_file` keys on the task POST /tasks or the ad-hoc session route filed.
 * A key lives as long as its row.
 */
export type StartKeyNamespace = "chain_start" | "task_file";

/** The start routes; the request hash covers the route, so a key cannot cross them. */
export type StartRoute =
  | "chains.start"
  | "conversations.turns"
  | "maestro.sessions.adhoc"
  | "reviews"
  | "tasks.file";

export interface StartIdempotencyClaim {
  key: string;
  request_hash: string;
}

export type StoredStartKey =
  | {
      namespace: "chain_start";
      id: string;
      request_hash: string;
      response_json: string | null;
    }
  | { namespace: "task_file"; id: string; request_hash: string };

export const START_RESPONSE_MAX_BYTES = 8192;

const UNBOUNDED_RESPONSE_FIELDS = new Set([
  "recalled_memories",
  "routing_advisory",
  "routing_warning",
]);

function byKey(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** JSON with object keys sorted at every depth; array order is kept. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort(byKey)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 (hex) of the canonical JSON of the route and the request body as sent. */
export function startRequestHash(route: StartRoute, body: unknown): string {
  return createHash("sha256").update(canonicalJson({ body, route })).digest("hex");
}

export function findStartKey(
  db: Database,
  namespace: StartKeyNamespace,
  key: string,
): StoredStartKey | null {
  if (namespace === "chain_start") {
    const row = db
      .query<{ id: string; request_hash: string | null; response_json: string | null }, [string]>(
        `SELECT handoff_id AS id, idempotency_request_hash AS request_hash,
                idempotency_response_json AS response_json
           FROM handoffs WHERE idempotency_key = ?`,
      )
      .get(key);
    if (row === null) return null;
    return {
      namespace,
      id: row.id,
      request_hash: row.request_hash ?? "",
      response_json: row.response_json,
    };
  }
  const row = db
    .query<
      { id: string; request_hash: string | null },
      [string]
    >("SELECT id, idempotency_request_hash AS request_hash FROM tasks WHERE idempotency_key = ?")
    .get(key);
  return row === null ? null : { namespace, id: row.id, request_hash: row.request_hash ?? "" };
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The stored form of a chain-start response: whole when it fits in 8 KiB,
 * else without the fields whose size the caller does not bound (recalled
 * memory snippets, routing warning paths), else only the ids. Null when even
 * the ids do not fit; the replay then rebuilds the response from the row.
 */
export function capStartResponse(response: Record<string, unknown>): string | null {
  const trimmed = Object.fromEntries(
    Object.entries(response).filter(([field]) => !UNBOUNDED_RESPONSE_FIELDS.has(field)),
  );
  const ids = {
    conversation_id: response.conversation_id,
    handoff_id: response.handoff_id,
    ...(response.branch_name === undefined ? {} : { branch_name: response.branch_name }),
  };
  for (const candidate of [response, trimmed, ids]) {
    const text = JSON.stringify(candidate);
    if (utf8Length(text) <= START_RESPONSE_MAX_BYTES) return text;
  }
  return null;
}

/** Records the response a keyed chain start answered, on the handoff that holds its key. */
export function storeStartResponse(
  db: Database,
  handoffId: string,
  claim: StartIdempotencyClaim,
  response: Record<string, unknown>,
): void {
  db.query<unknown, [string | null, string, string]>(
    `UPDATE handoffs SET idempotency_response_json = ?
      WHERE handoff_id = ? AND idempotency_key = ?`,
  ).run(capStartResponse(response), handoffId, claim.key);
}

/** A replay body for a keyed handoff whose response was never stored. */
export function rebuildChainStartResponse(
  db: Database,
  handoffId: string,
): Record<string, unknown> | null {
  const row = db
    .query<
      { conversation_id: string; branch_name: string | null; attribution_json: string | null },
      [string]
    >(`SELECT conversation_id, branch_name, attribution_json FROM handoffs WHERE handoff_id = ?`)
    .get(handoffId);
  if (row === null) return null;
  const attribution = parseStoredAttribution(row.attribution_json);
  return {
    conversation_id: row.conversation_id,
    handoff_id: handoffId,
    branch_name: row.branch_name,
    ...(attribution === null ? {} : { attribution }),
  };
}

/** Stamps a filed task with its key; runs inside the filing transaction. */
export function writeTaskStartKey(
  db: Database,
  taskId: string,
  claim: StartIdempotencyClaim | null,
): void {
  if (claim === null) return;
  db.query<unknown, [string, string, string]>(
    `UPDATE tasks SET idempotency_key = ?, idempotency_request_hash = ? WHERE id = ?`,
  ).run(claim.key, claim.request_hash, taskId);
}

/**
 * Frees a key whose start was refused after its task was filed (the ad-hoc
 * route files before it starts the chain), so a retry runs again.
 */
export function releaseTaskStartKey(db: Database, claim: StartIdempotencyClaim): void {
  db.query<unknown, [string, string]>(
    `UPDATE tasks SET idempotency_key = NULL, idempotency_request_hash = NULL
      WHERE idempotency_key = ? AND idempotency_request_hash = ?`,
  ).run(claim.key, claim.request_hash);
}

/** True for the unique-index failure a concurrent duplicate's insert raises. */
export function isStartKeyConflict(err: unknown): boolean {
  return (
    err instanceof Error &&
    /UNIQUE constraint failed: (?:handoffs|tasks)\.idempotency_key/.test(err.message)
  );
}

type StartKeyColumns = {
  idempotency_key?: unknown;
  idempotency_request_hash?: unknown;
  idempotency_response_json?: unknown;
};

/** A raw handoff row without the key columns, for the read surfaces. */
export function withoutStartKeyColumns<T extends object>(row: T): Omit<T, keyof StartKeyColumns> {
  const {
    idempotency_key: _key,
    idempotency_request_hash: _hash,
    idempotency_response_json: _response,
    ...rest
  } = row as T & StartKeyColumns;
  return rest;
}
