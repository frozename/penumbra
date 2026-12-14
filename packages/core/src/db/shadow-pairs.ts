import type { Database } from "bun:sqlite";

import {
  SHADOW_CHECK_CLASSES,
  type ShadowCheckClass,
  type ShadowResultCounts,
} from "../normalize/shadow-check-output.js";

export type ShadowPairOutcome = "pass" | "fail" | "timeout" | "not_run";

export const SHADOW_SKIP_REASONS = [
  "capacity",
  "sampled_out",
  "shutdown",
  "cancelled",
  "input_changed",
  "budget_bytes",
  "budget_files",
  "budget_time",
  "budget_preflight",
  "unrepresentable_gitlink",
  "unrepresentable_file_kind",
  "unrepresentable_symlink",
  "unrepresentable_name",
  "unrepresentable_argv",
  "unrepresentable_cwd",
  "client_error",
  "spawn_failed",
  "client_signaled",
  "usage",
  "unexpected_exit",
  "output_truncated",
  "snapshot_failed",
  "snapshot_not_ready",
  "tsc_build_local",
  "insufficient_slots",
  "slot_probe_failed",
  "preempted",
  "unsupported_scope",
  "duplicate_registration",
  "partial_results",
  "count_mismatch",
] as const;
export type ShadowSkipReason = (typeof SHADOW_SKIP_REASONS)[number];

/** Rows written by the reconciler shard pilot; cell-shadow acceptance reports exclude them. */
export const RECONCILER_SHARD_PILOT_TAG = "reconciler-shard-pilot";

export function isReconcilerShardPilotTag(tag: string): boolean {
  return tag === RECONCILER_SHARD_PILOT_TAG || tag.startsWith(`${RECONCILER_SHARD_PILOT_TAG}:`);
}

export const SHADOW_FAILURE_SET_MAX = 64;
export const SHADOW_FAILURE_KEY_MAX = 512;
const SHADOW_READ_MAX = 1000;
const SHADOW_PAIR_CLASSES: ReadonlySet<string> = new Set(SHADOW_CHECK_CLASSES);
const SHADOW_PAIR_OUTCOMES: ReadonlySet<string> = new Set(["pass", "fail", "timeout", "not_run"]);

// The testhost side is the authoritative local/testhost runner; the sandbox side is the
// comparison target the sandbox shadow backend records. Overhead is derived by the reader.
const SHADOW_PAIRS_DDL = `
      CREATE TABLE IF NOT EXISTS shadow_pairs (
        pair_id                     TEXT PRIMARY KEY,
        normalization_version       INTEGER NOT NULL DEFAULT 1 CHECK (normalization_version = 1),
        created_at                  TEXT NOT NULL,
        tag                         TEXT NOT NULL,
        repo                        TEXT NOT NULL,
        class                       TEXT NOT NULL CHECK (class IN ('test', 'typecheck', 'lint')),
        testhost_rc                 INTEGER,
        testhost_outcome            TEXT CHECK (testhost_outcome IS NULL OR testhost_outcome IN ('pass', 'fail', 'timeout', 'not_run')),
        testhost_defer_reason         TEXT,
        testhost_skip_reason          TEXT,
        testhost_output_truncated    INTEGER NOT NULL DEFAULT 0 CHECK (testhost_output_truncated IN (0, 1)),
        testhost_duration_ms        INTEGER CHECK (testhost_duration_ms IS NULL OR testhost_duration_ms >= 0),
        testhost_cache_hit          INTEGER CHECK (testhost_cache_hit IS NULL OR testhost_cache_hit IN (0, 1)),
        testhost_failure_set_json   TEXT NOT NULL CHECK (json_valid(testhost_failure_set_json) AND json_type(testhost_failure_set_json) = 'array'),
        testhost_result_counts_json TEXT NOT NULL CHECK (json_valid(testhost_result_counts_json) AND json_type(testhost_result_counts_json) = 'object'),
        sandbox_rc                    INTEGER,
        sandbox_outcome               TEXT CHECK (sandbox_outcome IS NULL OR sandbox_outcome IN ('pass', 'fail', 'timeout', 'not_run')),
        sandbox_defer_reason           TEXT,
        sandbox_skip_reason            TEXT,
        sandbox_output_truncated       INTEGER NOT NULL DEFAULT 0 CHECK (sandbox_output_truncated IN (0, 1)),
        sandbox_duration_ms            INTEGER CHECK (sandbox_duration_ms IS NULL OR sandbox_duration_ms >= 0),
        sandbox_cache_hit              INTEGER CHECK (sandbox_cache_hit IS NULL OR sandbox_cache_hit IN (0, 1)),
        sandbox_failure_set_json       TEXT NOT NULL CHECK (json_valid(sandbox_failure_set_json) AND json_type(sandbox_failure_set_json) = 'array'),
        sandbox_result_counts_json     TEXT NOT NULL CHECK (json_valid(sandbox_result_counts_json) AND json_type(sandbox_result_counts_json) = 'object'),
        CHECK (testhost_skip_reason IS NULL OR (testhost_outcome IS 'not_run' AND testhost_defer_reason IS NULL)),
        CHECK (sandbox_skip_reason IS NULL OR (sandbox_outcome IS 'not_run' AND sandbox_defer_reason IS NULL)),
        CHECK (testhost_outcome IS NULL OR testhost_outcome <> 'not_run' OR testhost_rc IS NULL),
        CHECK (sandbox_outcome IS NULL OR sandbox_outcome <> 'not_run' OR sandbox_rc IS NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_shadow_pairs_created_at ON shadow_pairs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_shadow_pairs_tag ON shadow_pairs(tag);
`;

export function ensureShadowPairsTable(db: Database): void {
  db.run(SHADOW_PAIRS_DDL);
}

export interface ShadowPairSideInput {
  rc: number | null;
  outcome: ShadowPairOutcome | null;
  failureSet: readonly string[];
  resultCounts: ShadowResultCounts;
  deferReason?: string | null;
  skipReason?: ShadowSkipReason | null;
  outputTruncated?: boolean;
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
  sandbox: ShadowPairSideInput;
}

function requireNonEmptyText(value: string, field: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`shadow pair ${field} must be a non-empty string`);
  }
}

function validateUtcTimestamp(value: string, field: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/u.exec(value);
  if (match === null || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`shadow pair ${field} must be an ISO-8601 UTC timestamp`);
  }
  const [, year, month, day, hour, minute, second, fraction] = match;
  const parsed = new Date(value);
  if (
    parsed.getUTCFullYear() !== Number(year) ||
    parsed.getUTCMonth() + 1 !== Number(month) ||
    parsed.getUTCDate() !== Number(day) ||
    parsed.getUTCHours() !== Number(hour) ||
    parsed.getUTCMinutes() !== Number(minute) ||
    parsed.getUTCSeconds() !== Number(second)
  )
    throw new TypeError(`shadow pair ${field} must be a valid ISO-8601 UTC timestamp`);
  return fraction;
}

export function shadowPairUtcKey(value: string, field = "createdAt"): string {
  // Date.parse validates the calendar but truncates sub-millisecond digits.
  const digits = validateUtcTimestamp(value, field) ?? "";
  let end = digits.length;
  while (digits[end - 1] === "0") end -= 1;
  const significantFraction = digits.slice(0, end);
  return significantFraction === ""
    ? value.slice(0, 19)
    : `${value.slice(0, 19)}.${significantFraction}`;
}

export class ShadowPairsUnavailableError extends Error {
  constructor() {
    super("shadow_pairs is unavailable; apply the gated schema 49 to 50 migration first");
    this.name = "ShadowPairsUnavailableError";
  }
}

export function shadowPairsAvailable(db: Database): boolean {
  const exists = db
    .query<
      { name: string },
      []
    >("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'")
    .get();
  return exists !== null;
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
  if (typeof resultCounts !== "object" || Array.isArray(resultCounts)) {
    throw new TypeError(`shadow pair ${side} resultCounts must be a plain object`);
  }
  const prototype: unknown = Object.getPrototypeOf(resultCounts);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`shadow pair ${side} resultCounts must be a plain object`);
  }
  for (const [key, value] of Object.entries(resultCounts)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(
        `shadow pair ${side} resultCounts["${key}"] must be a non-negative safe integer, got ${String(value)}`,
      );
    }
  }
}

function parseFailureSet(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) {
    throw new TypeError("shadow pair failure_set_json must contain an array of strings");
  }
  const failureSet: string[] = [];
  for (const item of parsed as unknown[]) {
    if (typeof item !== "string") {
      throw new TypeError("shadow pair failure_set_json must contain an array of strings");
    }
    failureSet.push(item);
  }
  return failureSet;
}

function parseResultCounts(json: string): ShadowResultCounts {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError("shadow pair result_counts_json must contain a plain object");
  }
  const prototype: unknown = Object.getPrototypeOf(parsed);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("shadow pair result_counts_json must contain a plain object");
  }
  const resultCounts: ShadowResultCounts = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(
        `shadow pair result_counts_json[${JSON.stringify(key)}] must be a non-negative safe integer`,
      );
    }
    resultCounts[key] = value;
  }
  return resultCounts;
}

function assertShadowPairsTable(db: Database): void {
  if (!shadowPairsAvailable(db)) throw new ShadowPairsUnavailableError();
}

export function pruneShadowPairs(db: Database, cutoffIso: string): number {
  if (!shadowPairsAvailable(db)) return 0;
  return db.query("DELETE FROM shadow_pairs WHERE created_at < ?").run(cutoffIso).changes;
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function validateSideEvidence(side: ShadowPairSideInput, label: string): void {
  if (
    isPresent(side.skipReason) &&
    (!SHADOW_SKIP_REASONS.includes(side.skipReason) ||
      side.outcome !== "not_run" ||
      isPresent(side.deferReason))
  ) {
    throw new TypeError(`shadow pair ${label} skip reason requires not_run and no defer reason`);
  }
  if (side.outputTruncated !== undefined && typeof side.outputTruncated !== "boolean") {
    throw new TypeError(`shadow pair ${label} outputTruncated must be boolean`);
  }
  if (isPresent(side.deferReason) && typeof side.deferReason !== "string") {
    throw new TypeError(`shadow pair ${label} deferReason must be a string`);
  }
  if (isPresent(side.cacheHit) && typeof side.cacheHit !== "boolean") {
    throw new TypeError(`shadow pair ${label} cacheHit must be boolean`);
  }
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function validateSide(side: ShadowPairSideInput, label: string): void {
  validateSideEvidence(side, label);
  if (side.outcome !== null && !SHADOW_PAIR_OUTCOMES.has(side.outcome)) {
    throw new TypeError(`shadow pair ${label} outcome must be known, got ${side.outcome}`);
  }
  if (side.rc !== null && !Number.isSafeInteger(side.rc)) {
    throw new RangeError(
      `shadow pair ${label} rc must be a safe integer or null, got ${String(side.rc)}`,
    );
  }
  // Mirrored by the table CHECK so a raw insert cannot disagree with the writer.
  if (side.outcome === "not_run" && side.rc !== null) {
    throw new TypeError(`shadow pair ${label} rc must be null when the check did not run`);
  }
  validateSideDuration(side.durationMs, label);
  if (!isStringArray(side.failureSet)) {
    throw new TypeError(`shadow pair ${label} failureSet must be an array of strings`);
  }
  if (
    side.failureSet.length > SHADOW_FAILURE_SET_MAX ||
    side.failureSet.some((item) => item.length > SHADOW_FAILURE_KEY_MAX)
  ) {
    throw new RangeError(`shadow pair ${label} failureSet exceeds its budget`);
  }
  validateSideCounts(side.resultCounts, label);
}

function cacheHitFlag(cacheHit: boolean | null | undefined): number | null {
  if (cacheHit === undefined || cacheHit === null) return null;
  return cacheHit ? 1 : 0;
}

export function writeShadowPair(
  db: Database,
  input: WriteShadowPairInput,
  opts?: { idempotent?: boolean },
): void {
  requireNonEmptyText(input.pairId, "pairId");
  requireNonEmptyText(input.createdAt, "createdAt");
  validateUtcTimestamp(input.createdAt, "createdAt");
  requireNonEmptyText(input.tag, "tag");
  requireNonEmptyText(input.repo, "repo");
  if (!SHADOW_PAIR_CLASSES.has(input.class)) {
    throw new TypeError(`shadow pair class must be test, typecheck or lint, got ${input.class}`);
  }
  validateSide(input.testhost, "testhost");
  validateSide(input.sandbox, "sandbox");
  assertShadowPairsTable(db);
  db.prepare(
    `
      INSERT INTO shadow_pairs (
        pair_id, normalization_version, created_at, tag, repo, class,
        testhost_rc, testhost_outcome, testhost_defer_reason, testhost_skip_reason, testhost_output_truncated, testhost_duration_ms,
        testhost_cache_hit, testhost_failure_set_json, testhost_result_counts_json,
        sandbox_rc, sandbox_outcome, sandbox_defer_reason, sandbox_skip_reason, sandbox_output_truncated, sandbox_duration_ms,
        sandbox_cache_hit, sandbox_failure_set_json, sandbox_result_counts_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ${opts?.idempotent === true ? "ON CONFLICT(pair_id) DO NOTHING" : ""}
    `,
  ).run(
    input.pairId,
    1,
    input.createdAt,
    input.tag,
    input.repo,
    input.class,
    input.testhost.rc,
    input.testhost.outcome,
    input.testhost.deferReason ?? null,
    input.testhost.skipReason ?? null,
    input.testhost.outputTruncated === true ? 1 : 0,
    input.testhost.durationMs ?? null,
    cacheHitFlag(input.testhost.cacheHit),
    JSON.stringify(input.testhost.failureSet),
    JSON.stringify(input.testhost.resultCounts),
    input.sandbox.rc,
    input.sandbox.outcome,
    input.sandbox.deferReason ?? null,
    input.sandbox.skipReason ?? null,
    input.sandbox.outputTruncated === true ? 1 : 0,
    input.sandbox.durationMs ?? null,
    cacheHitFlag(input.sandbox.cacheHit),
    JSON.stringify(input.sandbox.failureSet),
    JSON.stringify(input.sandbox.resultCounts),
  );
}

export interface ShadowPairSideRecord {
  rc: number | null;
  outcome: ShadowPairOutcome | null;
  deferReason: string | null;
  skipReason: ShadowSkipReason | null;
  outputTruncated: boolean;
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
  sandbox: ShadowPairSideRecord;
  overhead_ms: number | null;
}

export interface ReadShadowPairsOpts {
  repo?: string;
  tag?: string;
  class?: ShadowCheckClass;
  sinceIso?: string;
  limit?: number;
}

export interface ShadowPairWindow {
  since: string;
  until: string;
}

export function shadowPairWindowKeys(window: ShadowPairWindow): ShadowPairWindow {
  const since = shadowPairUtcKey(window.since, "since");
  const until = shadowPairUtcKey(window.until, "until");
  if (since >= until) throw new RangeError("shadow pair since must precede until");
  return { since, until };
}

interface ShadowPairRow {
  pair_id: string;
  created_at: string;
  tag: string;
  repo: string;
  class: ShadowCheckClass;
  testhost_rc: number | null;
  testhost_outcome: ShadowPairOutcome | null;
  testhost_defer_reason: string | null;
  testhost_skip_reason: ShadowSkipReason | null;
  testhost_output_truncated: number;
  testhost_duration_ms: number | null;
  testhost_cache_hit: number | null;
  testhost_failure_set_json: string;
  testhost_result_counts_json: string;
  sandbox_rc: number | null;
  sandbox_outcome: ShadowPairOutcome | null;
  sandbox_defer_reason: string | null;
  sandbox_skip_reason: ShadowSkipReason | null;
  sandbox_output_truncated: number;
  sandbox_duration_ms: number | null;
  sandbox_cache_hit: number | null;
  sandbox_failure_set_json: string;
  sandbox_result_counts_json: string;
}

const SELECT_SHADOW_PAIRS = `
  SELECT pair_id, created_at, tag, repo, class,
         testhost_rc, testhost_outcome, testhost_defer_reason, testhost_skip_reason, testhost_output_truncated, testhost_duration_ms,
         testhost_cache_hit, testhost_failure_set_json, testhost_result_counts_json,
         sandbox_rc, sandbox_outcome, sandbox_defer_reason, sandbox_skip_reason, sandbox_output_truncated, sandbox_duration_ms,
         sandbox_cache_hit, sandbox_failure_set_json, sandbox_result_counts_json
  FROM shadow_pairs
`;

function sideRecord(
  rc: number | null,
  outcome: ShadowPairOutcome | null,
  deferReason: string | null,
  skipReason: ShadowSkipReason | null,
  outputTruncated: number,
  durationMs: number | null,
  cacheHit: number | null,
  failureSetJson: string,
  resultCountsJson: string,
): ShadowPairSideRecord {
  return {
    rc,
    outcome,
    deferReason,
    skipReason,
    outputTruncated: outputTruncated === 1,
    durationMs,
    cacheHit: cacheHit === null ? null : cacheHit === 1,
    failureSet: parseFailureSet(failureSetJson),
    resultCounts: parseResultCounts(resultCountsJson),
  };
}

export function readShadowPairs(db: Database, opts: ReadShadowPairsOpts = {}): ShadowPairRecord[] {
  assertShadowPairsTable(db);
  if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit <= 0)) {
    throw new RangeError("shadow pair limit must be a positive safe integer");
  }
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
  params.push(Math.min(opts.limit ?? SHADOW_READ_MAX, SHADOW_READ_MAX));

  const rows = db
    .prepare<
      ShadowPairRow,
      (string | number)[]
    >(`${SELECT_SHADOW_PAIRS} ${where} ORDER BY created_at DESC, pair_id ASC LIMIT ?`)
    .all(...params);
  return rows.map(mapShadowPairRow);
}

export function readShadowPairsInWindow(
  db: Database,
  repos: readonly string[],
  window: ShadowPairWindow,
): ShadowPairRecord[] {
  const { since, until } = shadowPairWindowKeys(window);
  // Bound the indexed scan by whole seconds, then compare the exact instants.
  const rows = db
    .prepare<ShadowPairRow, [string, string, string]>(
      `${SELECT_SHADOW_PAIRS}
       WHERE created_at >= ? AND created_at < ?
         AND repo IN (SELECT value FROM json_each(?))
       ORDER BY created_at DESC, pair_id ASC`,
    )
    .all(since.slice(0, 19), `${until.slice(0, 19)}~`, JSON.stringify(repos));

  const selected: { instant: string; record: ShadowPairRecord }[] = [];
  for (const row of rows) {
    const instant = shadowPairUtcKey(row.created_at);
    if (instant < since || instant >= until) continue;
    if (
      row.sandbox_cache_hit !== null &&
      row.sandbox_cache_hit !== 0 &&
      row.sandbox_cache_hit !== 1
    ) {
      row.sandbox_cache_hit = null;
    }
    selected.push({ instant, record: mapShadowPairRow(row) });
  }
  selected.sort((a, b) => {
    if (a.instant !== b.instant) return a.instant > b.instant ? -1 : 1;
    return Buffer.compare(Buffer.from(a.record.pairId), Buffer.from(b.record.pairId));
  });
  return selected.map(({ record }) => record);
}

function mapShadowPairRow(row: ShadowPairRow): ShadowPairRecord {
  return {
    pairId: row.pair_id,
    createdAt: row.created_at,
    tag: row.tag,
    repo: row.repo,
    class: row.class,
    testhost: sideRecord(
      row.testhost_rc,
      row.testhost_outcome,
      row.testhost_defer_reason,
      row.testhost_skip_reason,
      row.testhost_output_truncated,
      row.testhost_duration_ms,
      row.testhost_cache_hit,
      row.testhost_failure_set_json,
      row.testhost_result_counts_json,
    ),
    sandbox: sideRecord(
      row.sandbox_rc,
      row.sandbox_outcome,
      row.sandbox_defer_reason,
      row.sandbox_skip_reason,
      row.sandbox_output_truncated,
      row.sandbox_duration_ms,
      row.sandbox_cache_hit,
      row.sandbox_failure_set_json,
      row.sandbox_result_counts_json,
    ),
    overhead_ms:
      row.testhost_duration_ms !== null &&
      row.sandbox_duration_ms !== null &&
      row.testhost_outcome !== null &&
      row.testhost_outcome !== "not_run" &&
      row.sandbox_outcome !== null &&
      row.sandbox_outcome !== "not_run"
        ? row.sandbox_duration_ms - row.testhost_duration_ms
        : null,
  };
}
