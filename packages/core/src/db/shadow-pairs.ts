import type { Database } from "bun:sqlite";

import type { ShadowCheckClass, ShadowResultCounts } from "../normalize/shadow-check-output.js";

export type ShadowPairVerdict = "pass" | "fail" | "timeout" | "not_run";

const SHADOW_PAIR_CLASSES: ReadonlySet<string> = new Set(["test", "typecheck", "lint"]);
const SHADOW_PAIR_VERDICTS: ReadonlySet<string> = new Set(["pass", "fail", "timeout", "not_run"]);

// The testhost side is the authoritative local/testhost runner; the cell side is the
// comparison target the cell shadow backend records. overhead_ms is the cell side's
// extra wall time over the testhost side, and is only meaningful when both ran.
const SHADOW_PAIRS_DDL = `
      CREATE TABLE IF NOT EXISTS shadow_pairs (
        pair_id                     TEXT PRIMARY KEY,
        created_at                  TEXT NOT NULL,
        tag                         TEXT NOT NULL,
        repo                        TEXT NOT NULL,
        class                       TEXT NOT NULL CHECK (class IN ('test', 'typecheck', 'lint')),
        testhost_rc                 INTEGER,
        testhost_verdict            TEXT CHECK (testhost_verdict IS NULL OR testhost_verdict IN ('pass', 'fail', 'timeout', 'not_run')),
        testhost_defer_reason       TEXT,
        testhost_duration_ms        INTEGER CHECK (testhost_duration_ms IS NULL OR testhost_duration_ms >= 0),
        testhost_cache_hit          INTEGER CHECK (testhost_cache_hit IS NULL OR testhost_cache_hit IN (0, 1)),
        testhost_failure_set_json   TEXT NOT NULL,
        testhost_result_counts_json TEXT NOT NULL,
        cell_rc                     INTEGER,
        cell_verdict                TEXT CHECK (cell_verdict IS NULL OR cell_verdict IN ('pass', 'fail', 'timeout', 'not_run')),
        cell_defer_reason           TEXT,
        cell_duration_ms            INTEGER CHECK (cell_duration_ms IS NULL OR cell_duration_ms >= 0),
        cell_cache_hit              INTEGER CHECK (cell_cache_hit IS NULL OR cell_cache_hit IN (0, 1)),
        cell_failure_set_json       TEXT NOT NULL,
        cell_result_counts_json     TEXT NOT NULL,
        overhead_ms                 INTEGER,
        CHECK (testhost_verdict IS NULL OR testhost_verdict <> 'not_run' OR testhost_rc IS NULL),
        CHECK (cell_verdict IS NULL OR cell_verdict <> 'not_run' OR cell_rc IS NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_shadow_pairs_created_at ON shadow_pairs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_shadow_pairs_tag ON shadow_pairs(tag);
`;

export function ensureShadowPairsTable(db: Database): void {
  db.run(SHADOW_PAIRS_DDL);
}

export interface ShadowPairSideInput {
  rc: number | null;
  verdict: ShadowPairVerdict | null;
  failureSet: readonly string[];
  resultCounts: ShadowResultCounts;
  deferReason?: string | null;
  durationMs?: number | null;
  cacheHit?: boolean | null;
}

export interface WriteShadowPairInput {
  pairId: string;
  createdAt: string;
  tag: string;
  repo: string;
  class: ShadowCheckClass;
  testhost: ShadowPairSideInput;
  cell: ShadowPairSideInput;
}

function requireNonEmptyText(value: string, field: string): void {
  if (value.trim() === "") {
    throw new TypeError(`shadow pair ${field} must be a non-empty string`);
  }
}

function validateSideDuration(durationMs: number | null | undefined, side: string): void {
  if (durationMs === undefined || durationMs === null) return;
  if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
    throw new RangeError(
      `shadow pair ${side} durationMs must be a non-negative safe integer, got ${String(durationMs)}`,
    );
  }
}

function validateSideCounts(resultCounts: ShadowResultCounts, side: string): void {
  for (const [key, value] of Object.entries(resultCounts)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(
        `shadow pair ${side} resultCounts["${key}"] must be a non-negative safe integer, got ${String(value)}`,
      );
    }
  }
}

function validateSide(side: ShadowPairSideInput, label: string): void {
  if (side.verdict !== null && !SHADOW_PAIR_VERDICTS.has(side.verdict)) {
    throw new TypeError(
      `shadow pair ${label} verdict must be a known verdict, got ${side.verdict}`,
    );
  }
  if (side.rc !== null && !Number.isInteger(side.rc)) {
    throw new RangeError(
      `shadow pair ${label} rc must be an integer or null, got ${String(side.rc)}`,
    );
  }
  // Mirrored by the table CHECK so a raw insert cannot disagree with the writer.
  if (side.verdict === "not_run" && side.rc !== null) {
    throw new TypeError(`shadow pair ${label} rc must be null when the check did not run`);
  }
  validateSideDuration(side.durationMs, label);
  validateSideCounts(side.resultCounts, label);
}

function cacheHitFlag(cacheHit: boolean | null | undefined): number | null {
  if (cacheHit === undefined || cacheHit === null) return null;
  return cacheHit ? 1 : 0;
}

function durationOf(side: ShadowPairSideInput): number | null {
  return side.durationMs ?? null;
}

function overheadMs(testhost: ShadowPairSideInput, cell: ShadowPairSideInput): number | null {
  const testhostDuration = durationOf(testhost);
  const cellDuration = durationOf(cell);
  if (testhostDuration === null || cellDuration === null) return null;
  return cellDuration - testhostDuration;
}

export function writeShadowPair(db: Database, input: WriteShadowPairInput): void {
  requireNonEmptyText(input.pairId, "pairId");
  requireNonEmptyText(input.createdAt, "createdAt");
  requireNonEmptyText(input.tag, "tag");
  requireNonEmptyText(input.repo, "repo");
  if (!SHADOW_PAIR_CLASSES.has(input.class)) {
    throw new TypeError(`shadow pair class must be test, typecheck or lint, got ${input.class}`);
  }
  validateSide(input.testhost, "testhost");
  validateSide(input.cell, "cell");
  db.prepare(
    `
      INSERT INTO shadow_pairs (
        pair_id, created_at, tag, repo, class,
        testhost_rc, testhost_verdict, testhost_defer_reason, testhost_duration_ms,
        testhost_cache_hit, testhost_failure_set_json, testhost_result_counts_json,
        cell_rc, cell_verdict, cell_defer_reason, cell_duration_ms,
        cell_cache_hit, cell_failure_set_json, cell_result_counts_json,
        overhead_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  ).run(
    input.pairId,
    input.createdAt,
    input.tag,
    input.repo,
    input.class,
    input.testhost.rc,
    input.testhost.verdict,
    input.testhost.deferReason ?? null,
    input.testhost.durationMs ?? null,
    cacheHitFlag(input.testhost.cacheHit),
    JSON.stringify(input.testhost.failureSet),
    JSON.stringify(input.testhost.resultCounts),
    input.cell.rc,
    input.cell.verdict,
    input.cell.deferReason ?? null,
    input.cell.durationMs ?? null,
    cacheHitFlag(input.cell.cacheHit),
    JSON.stringify(input.cell.failureSet),
    JSON.stringify(input.cell.resultCounts),
    overheadMs(input.testhost, input.cell),
  );
}

export interface ShadowPairSideRecord {
  rc: number | null;
  verdict: ShadowPairVerdict | null;
  deferReason: string | null;
  durationMs: number | null;
  cacheHit: boolean | null;
  failureSet: string[];
  resultCounts: ShadowResultCounts;
}

export interface ShadowPairRecord {
  pairId: string;
  createdAt: string;
  tag: string;
  repo: string;
  class: ShadowCheckClass;
  testhost: ShadowPairSideRecord;
  cell: ShadowPairSideRecord;
  overheadMs: number | null;
}

export interface ReadShadowPairsOpts {
  repo?: string;
  tag?: string;
  class?: ShadowCheckClass;
  sinceIso?: string;
  limit?: number;
}

interface ShadowPairRow {
  pair_id: string;
  created_at: string;
  tag: string;
  repo: string;
  class: ShadowCheckClass;
  testhost_rc: number | null;
  testhost_verdict: ShadowPairVerdict | null;
  testhost_defer_reason: string | null;
  testhost_duration_ms: number | null;
  testhost_cache_hit: number | null;
  testhost_failure_set_json: string;
  testhost_result_counts_json: string;
  cell_rc: number | null;
  cell_verdict: ShadowPairVerdict | null;
  cell_defer_reason: string | null;
  cell_duration_ms: number | null;
  cell_cache_hit: number | null;
  cell_failure_set_json: string;
  cell_result_counts_json: string;
  overhead_ms: number | null;
}

function sideRecord(
  rc: number | null,
  verdict: ShadowPairVerdict | null,
  deferReason: string | null,
  durationMs: number | null,
  cacheHit: number | null,
  failureSetJson: string,
  resultCountsJson: string,
): ShadowPairSideRecord {
  return {
    rc,
    verdict,
    deferReason,
    durationMs,
    cacheHit: cacheHit === null ? null : cacheHit === 1,
    failureSet: JSON.parse(failureSetJson) as string[],
    resultCounts: JSON.parse(resultCountsJson) as ShadowResultCounts,
  };
}

export function readShadowPairs(db: Database, opts: ReadShadowPairsOpts = {}): ShadowPairRecord[] {
  const conditions: string[] = [];
  const params: (string | number)[] = [];
  if (opts.repo !== undefined) {
    conditions.push("repo = ?");
    params.push(opts.repo);
  }
  if (opts.tag !== undefined) {
    conditions.push("tag = ?");
    params.push(opts.tag);
  }
  if (opts.class !== undefined) {
    conditions.push("class = ?");
    params.push(opts.class);
  }
  if (opts.sinceIso !== undefined) {
    conditions.push("created_at >= ?");
    params.push(opts.sinceIso);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = opts.limit === undefined ? "" : " LIMIT ?";
  if (opts.limit !== undefined) params.push(opts.limit);

  const rows = db
    .prepare(
      `
        SELECT pair_id, created_at, tag, repo, class,
               testhost_rc, testhost_verdict, testhost_defer_reason, testhost_duration_ms,
               testhost_cache_hit, testhost_failure_set_json, testhost_result_counts_json,
               cell_rc, cell_verdict, cell_defer_reason, cell_duration_ms,
               cell_cache_hit, cell_failure_set_json, cell_result_counts_json,
               overhead_ms
        FROM shadow_pairs
        ${where}
        ORDER BY created_at DESC${limit}
      `,
    )
    .all(...params) as ShadowPairRow[];

  return rows.map((row) => ({
    pairId: row.pair_id,
    createdAt: row.created_at,
    tag: row.tag,
    repo: row.repo,
    class: row.class,
    testhost: sideRecord(
      row.testhost_rc,
      row.testhost_verdict,
      row.testhost_defer_reason,
      row.testhost_duration_ms,
      row.testhost_cache_hit,
      row.testhost_failure_set_json,
      row.testhost_result_counts_json,
    ),
    cell: sideRecord(
      row.cell_rc,
      row.cell_verdict,
      row.cell_defer_reason,
      row.cell_duration_ms,
      row.cell_cache_hit,
      row.cell_failure_set_json,
      row.cell_result_counts_json,
    ),
    overheadMs: row.overhead_ms,
  }));
}
