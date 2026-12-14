import {
  isReconcilerShardPilotTag,
  readShadowPairs,
  type ShadowPairRecord,
} from "@penumbra/core/db/shadow-pairs";
import { type ShadowCheckClass } from "@penumbra/core/normalize/shadow-check-output";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";

export interface ShadowReportThresholds {
  rcAgreementMin: number;
  overheadP50MaxMs: number;
  overheadP90MaxMs: number;
  cacheHitMin: number;
  newNotRunMax: number;
  rc133Max: number;
  minPairs: number;
}

export const DEFAULT_SHADOW_REPORT_THRESHOLDS: ShadowReportThresholds = {
  rcAgreementMin: 0.99,
  overheadP50MaxMs: 1000,
  overheadP90MaxMs: 2100,
  cacheHitMin: 0.99,
  newNotRunMax: 0.02,
  rc133Max: 0,
  minPairs: 300,
};

export const DEFAULT_GUFO_RATIO_MAX = 1.1;

export type ShadowGateName =
  | "rc_agreement"
  | "overhead_p50"
  | "overhead_p90"
  | "cache_hit"
  | "new_not_run"
  | "rc133"
  | "min_pairs";

export interface ShadowGateResult {
  gate: ShadowGateName;
  value: number | null;
  threshold: number;
  comparison: "gte" | "lte";
  status: "pass" | "fail" | "not_available";
}

export interface ShadowGufoResult {
  status: "not_available" | "pass" | "fail";
  decode_ratio: number | null;
  ratio_max: number;
  reason: string | null;
}

export interface ShadowRcMismatch {
  pair_id: string;
  repo: string;
  class: ShadowCheckClass;
  created_at: string;
  testhost_rc: number | null;
  sandbox_rc: number | null;
  testhost_only_failures: string[];
  sandbox_only_failures: string[];
}

export interface ShadowScopeMetrics {
  n: number;
  both_ran: number;
  rc_agreement: number | null;
  rc_mismatches: ShadowRcMismatch[];
  overhead_count: number;
  overhead_p50_ms: number | null;
  overhead_p90_ms: number | null;
  cache_hit_known: number;
  cache_hit_share: number | null;
  testhost_ran: number;
  new_not_run_count: number;
  new_not_run_share: number | null;
  rc133_count: number;
}

export interface ShadowRepoReport extends ShadowScopeMetrics {
  repo: string;
}

export type ShadowReportStatus = "no_data" | "insufficient" | "pass" | "fail";

export interface ShadowReport {
  status: ShadowReportStatus;
  n: number;
  thresholds: ShadowReportThresholds;
  overall: ShadowScopeMetrics;
  per_repo: ShadowRepoReport[];
  gates: ShadowGateResult[];
  gufo: ShadowGufoResult;
}

export interface ShadowReportOverrides {
  rcAgreementMin?: number;
  overheadP50MaxMs?: number;
  overheadP90MaxMs?: number;
  cacheHitMin?: number;
  newNotRunMax?: number;
  rc133Max?: number;
  minPairs?: number;
  gufoRatioMax?: number;
}

function testhostRan(pair: ShadowPairRecord): boolean {
  return pair.testhost.outcome !== null && pair.testhost.outcome !== "not_run";
}

function sandboxRan(pair: ShadowPairRecord): boolean {
  return pair.sandbox.outcome !== null && pair.sandbox.outcome !== "not_run";
}

function setDifference(left: readonly string[], right: readonly string[]): string[] {
  const rightSet = new Set(right);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of left) {
    if (rightSet.has(item) || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

export function percentileNearestRank(sorted: readonly number[], quantile: number): number {
  const index = Math.max(0, Math.ceil(quantile * sorted.length) - 1);
  const value = sorted[index];
  if (value === undefined) {
    throw new RangeError("percentile of an empty sample is undefined");
  }
  return value;
}

interface ScopeAccumulator {
  bothRan: number;
  rcMatches: number;
  cacheKnown: number;
  cacheHits: number;
  testhostRanCount: number;
  newNotRunCount: number;
  rc133Count: number;
  overheads: number[];
  mismatches: ShadowRcMismatch[];
}

export function mismatchFor(pair: ShadowPairRecord): ShadowRcMismatch {
  return {
    pair_id: pair.pairId,
    repo: pair.repo,
    class: pair.class,
    created_at: pair.createdAt,
    testhost_rc: pair.testhost.rc,
    sandbox_rc: pair.sandbox.rc,
    testhost_only_failures: setDifference(pair.testhost.failureSet, pair.sandbox.failureSet),
    sandbox_only_failures: setDifference(pair.sandbox.failureSet, pair.testhost.failureSet),
  };
}

function accumulatePair(acc: ScopeAccumulator, pair: ShadowPairRecord): void {
  const thRan = testhostRan(pair);
  const sbRan = sandboxRan(pair);
  if (thRan) acc.testhostRanCount += 1;
  if (thRan && !sbRan) acc.newNotRunCount += 1;
  if (pair.testhost.rc === 133 || pair.sandbox.rc === 133) acc.rc133Count += 1;
  if (pair.sandbox.cacheHit !== null) {
    acc.cacheKnown += 1;
    if (pair.sandbox.cacheHit) acc.cacheHits += 1;
  }
  if (pair.overhead_ms !== null) acc.overheads.push(pair.overhead_ms);
  if (!thRan || !sbRan) return;
  acc.bothRan += 1;
  if (pair.testhost.rc === pair.sandbox.rc) {
    acc.rcMatches += 1;
  } else {
    acc.mismatches.push(mismatchFor(pair));
  }
}

export function computeScopeMetrics(pairs: readonly ShadowPairRecord[]): ShadowScopeMetrics {
  const acc: ScopeAccumulator = {
    bothRan: 0,
    rcMatches: 0,
    cacheKnown: 0,
    cacheHits: 0,
    testhostRanCount: 0,
    newNotRunCount: 0,
    rc133Count: 0,
    overheads: [],
    mismatches: [],
  };
  for (const pair of pairs) {
    accumulatePair(acc, pair);
  }
  acc.overheads.sort((a, b) => a - b);
  return {
    n: pairs.length,
    both_ran: acc.bothRan,
    rc_agreement: acc.bothRan > 0 ? acc.rcMatches / acc.bothRan : null,
    rc_mismatches: acc.mismatches,
    overhead_count: acc.overheads.length,
    overhead_p50_ms: acc.overheads.length > 0 ? percentileNearestRank(acc.overheads, 0.5) : null,
    overhead_p90_ms: acc.overheads.length > 0 ? percentileNearestRank(acc.overheads, 0.9) : null,
    cache_hit_known: acc.cacheKnown,
    cache_hit_share: acc.cacheKnown > 0 ? acc.cacheHits / acc.cacheKnown : null,
    testhost_ran: acc.testhostRanCount,
    new_not_run_count: acc.newNotRunCount,
    new_not_run_share: acc.testhostRanCount > 0 ? acc.newNotRunCount / acc.testhostRanCount : null,
    rc133_count: acc.rc133Count,
  };
}

function resolveThresholds(overrides: ShadowReportOverrides | undefined): ShadowReportThresholds {
  return { ...DEFAULT_SHADOW_REPORT_THRESHOLDS, ...(overrides ?? {}) };
}

function gatedStatus(
  value: number | null,
  threshold: number,
  comparison: "gte" | "lte",
): ShadowGateResult["status"] {
  if (value === null) return "not_available";
  return comparison === "gte"
    ? value >= threshold
      ? "pass"
      : "fail"
    : value <= threshold
      ? "pass"
      : "fail";
}

function buildGates(
  metrics: ShadowScopeMetrics,
  thresholds: ShadowReportThresholds,
): ShadowGateResult[] {
  return [
    {
      gate: "rc_agreement",
      value: metrics.rc_agreement,
      threshold: thresholds.rcAgreementMin,
      comparison: "gte",
      status: gatedStatus(metrics.rc_agreement, thresholds.rcAgreementMin, "gte"),
    },
    {
      gate: "overhead_p50",
      value: metrics.overhead_p50_ms,
      threshold: thresholds.overheadP50MaxMs,
      comparison: "lte",
      status: gatedStatus(metrics.overhead_p50_ms, thresholds.overheadP50MaxMs, "lte"),
    },
    {
      gate: "overhead_p90",
      value: metrics.overhead_p90_ms,
      threshold: thresholds.overheadP90MaxMs,
      comparison: "lte",
      status: gatedStatus(metrics.overhead_p90_ms, thresholds.overheadP90MaxMs, "lte"),
    },
    {
      gate: "cache_hit",
      value: metrics.cache_hit_share,
      threshold: thresholds.cacheHitMin,
      comparison: "gte",
      status: gatedStatus(metrics.cache_hit_share, thresholds.cacheHitMin, "gte"),
    },
    {
      gate: "new_not_run",
      value: metrics.new_not_run_share,
      threshold: thresholds.newNotRunMax,
      comparison: "lte",
      status: gatedStatus(metrics.new_not_run_share, thresholds.newNotRunMax, "lte"),
    },
    {
      gate: "rc133",
      value: metrics.rc133_count,
      threshold: thresholds.rc133Max,
      comparison: "lte",
      status: gatedStatus(metrics.rc133_count, thresholds.rc133Max, "lte"),
    },
    {
      gate: "min_pairs",
      value: metrics.n,
      threshold: thresholds.minPairs,
      comparison: "gte",
      status: gatedStatus(metrics.n, thresholds.minPairs, "gte"),
    },
  ];
}

export interface ComputeShadowReportOpts {
  thresholds?: ShadowReportOverrides;
  gufo?: ShadowGufoResult;
}

export function computeShadowReport(
  allPairs: readonly ShadowPairRecord[],
  opts: ComputeShadowReportOpts = {},
): ShadowReport {
  const pairs = allPairs.filter((pair) => !isReconcilerShardPilotTag(pair.tag));
  const thresholds = resolveThresholds(opts.thresholds);
  const overall = computeScopeMetrics(pairs);
  const repos = new Map<string, ShadowPairRecord[]>();
  for (const pair of pairs) {
    const bucket = repos.get(pair.repo);
    if (bucket === undefined) {
      repos.set(pair.repo, [pair]);
    } else {
      bucket.push(pair);
    }
  }
  const perRepo: ShadowRepoReport[] = [];
  for (const repo of [...repos.keys()].sort()) {
    perRepo.push({ repo, ...computeScopeMetrics(repos.get(repo) ?? []) });
  }
  const gufo: ShadowGufoResult = opts.gufo ?? {
    status: "not_available",
    decode_ratio: null,
    ratio_max: DEFAULT_GUFO_RATIO_MAX,
    reason: "no --gufo-json file provided",
  };
  let status: ShadowReportStatus;
  if (pairs.length === 0) {
    status = "no_data";
  } else if (overall.n < thresholds.minPairs) {
    status = "insufficient";
  } else {
    const gates = buildGates(overall, thresholds);
    status = gates.every((gate) => gate.status === "pass") ? "pass" : "fail";
  }
  return {
    status,
    n: overall.n,
    thresholds,
    overall,
    per_repo: perRepo,
    gates: pairs.length === 0 ? [] : buildGates(overall, thresholds),
    gufo,
  };
}

export interface ShadowGufoFile {
  decode_ratio?: unknown;
}

export function evaluateGufoFile(
  gufoJsonPath: string | undefined,
  ratioMax: number,
): ShadowGufoResult {
  if (gufoJsonPath === undefined) {
    return {
      status: "not_available",
      decode_ratio: null,
      ratio_max: ratioMax,
      reason: "no --gufo-json file provided",
    };
  }
  let raw: string;
  try {
    raw = readFileSync(gufoJsonPath, "utf8");
  } catch {
    return {
      status: "not_available",
      decode_ratio: null,
      ratio_max: ratioMax,
      reason: `cannot read ${gufoJsonPath}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "not_available",
      decode_ratio: null,
      ratio_max: ratioMax,
      reason: `${gufoJsonPath} is not valid JSON`,
    };
  }
  const candidate: unknown =
    typeof parsed === "number" ? parsed : (parsed as ShadowGufoFile | null)?.decode_ratio;
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate <= 0) {
    return {
      status: "not_available",
      decode_ratio: null,
      ratio_max: ratioMax,
      reason: `${gufoJsonPath} has no positive numeric decode_ratio`,
    };
  }
  return {
    status: candidate <= ratioMax ? "pass" : "fail",
    decode_ratio: candidate,
    ratio_max: ratioMax,
    reason: null,
  };
}

function formatShare(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(4);
}

function formatMs(value: number | null): string {
  return value === null ? "n/a" : `${String(value)} ms`;
}

function formatScopeLines(label: string, metrics: ShadowScopeMetrics): string[] {
  return [
    `${label}:`,
    `  n: ${String(metrics.n)}`,
    `  rc agreement: ${formatShare(metrics.rc_agreement)} (${String(metrics.both_ran - metrics.rc_mismatches.length)}/${String(metrics.both_ran)} compared)`,
    `  overhead p50: ${formatMs(metrics.overhead_p50_ms)}`,
    `  overhead p90: ${formatMs(metrics.overhead_p90_ms)} (${String(metrics.overhead_count)} samples)`,
    `  cache hit share: ${formatShare(metrics.cache_hit_share)} (${String(metrics.cache_hit_known)} known)`,
    `  new ran:false share: ${formatShare(metrics.new_not_run_share)} (${String(metrics.new_not_run_count)}/${String(metrics.testhost_ran)} testhost-ran)`,
    `  rc 133 count: ${String(metrics.rc133_count)}`,
  ];
}

export function formatMismatchLines(mismatches: readonly ShadowRcMismatch[]): string[] {
  const lines = ["  rc mismatches:"];
  for (const mismatch of mismatches) {
    lines.push(
      `    ${mismatch.pair_id} [${mismatch.repo}/${mismatch.class}] testhost_rc=${String(mismatch.testhost_rc)} sandbox_rc=${String(mismatch.sandbox_rc)}`,
    );
    if (mismatch.testhost_only_failures.length > 0) {
      lines.push(`      testhost-only failures: ${mismatch.testhost_only_failures.join(", ")}`);
    }
    if (mismatch.sandbox_only_failures.length > 0) {
      lines.push(`      sandbox-only failures: ${mismatch.sandbox_only_failures.join(", ")}`);
    }
  }
  return lines;
}

function formatGufoLine(gufo: ShadowGufoResult): string {
  if (gufo.status === "not_available") {
    return `gufo decode: not available (${gufo.reason ?? "unavailable"})`;
  }
  return `gufo decode: ratio ${String(gufo.decode_ratio)} <= ${String(gufo.ratio_max)} -> ${gufo.status.toUpperCase()}`;
}

function formatVerdictLine(report: ShadowReport): string {
  if (report.status === "insufficient") {
    return `verdict: INSUFFICIENT (${String(report.n)} pairs < ${String(report.thresholds.minPairs)})`;
  }
  return `verdict: ${report.status.toUpperCase()}`;
}

export function formatShadowReport(report: ShadowReport): string {
  if (report.status === "no_data") {
    return "penumbra heavy-jobs shadow-report: no shadow data";
  }
  const lines: string[] = ["penumbra heavy-jobs shadow-report"];
  lines.push(...formatScopeLines("overall", report.overall));
  if (report.overall.rc_mismatches.length > 0) {
    lines.push(...formatMismatchLines(report.overall.rc_mismatches));
  }
  lines.push("per repo:");
  for (const repo of report.per_repo) {
    lines.push(...formatScopeLines(`  ${repo.repo}`, repo));
  }
  lines.push("gates:");
  for (const gate of report.gates) {
    const symbol = gate.comparison === "gte" ? ">=" : "<=";
    const value = gate.value === null ? "n/a" : String(gate.value);
    lines.push(
      `  ${gate.gate}: ${value} ${symbol} ${String(gate.threshold)} -> ${gate.status.toUpperCase()}`,
    );
  }
  lines.push(formatGufoLine(report.gufo));
  lines.push(formatVerdictLine(report));
  return lines.join("\n");
}

export interface RunHeavyJobsShadowReportOpts {
  dbPath: string;
  sinceIso?: string;
  thresholds?: ShadowReportOverrides;
  gufoJsonPath?: string;
  gufoRatioMax?: number;
  json?: boolean;
  print?: (line: string) => void;
}

function shadowPairsTableExists(db: Database): boolean {
  const row = db
    .query<
      { name: string },
      []
    >("SELECT name FROM sqlite_master WHERE type='table' AND name='shadow_pairs'")
    .get();
  return row !== null;
}

function loadShadowPairs(dbPath: string, sinceIso: string | undefined): ShadowPairRecord[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    if (!shadowPairsTableExists(db)) return [];
    return sinceIso !== undefined ? readShadowPairs(db, { sinceIso }) : readShadowPairs(db);
  } finally {
    db.close();
  }
}

function defaultPrint(line: string): void {
  process.stdout.write(`${line}\n`);
}

export function runHeavyJobsShadowReport(opts: RunHeavyJobsShadowReportOpts): ShadowReport {
  const print = opts.print ?? defaultPrint;
  if (opts.sinceIso !== undefined && !Number.isFinite(Date.parse(opts.sinceIso))) {
    throw new Error(`penumbra heavy-jobs shadow-report: --since must be an ISO-8601 timestamp`);
  }
  const report = computeShadowReport(loadShadowPairs(opts.dbPath, opts.sinceIso), {
    ...(opts.thresholds !== undefined ? { thresholds: opts.thresholds } : {}),
    gufo: evaluateGufoFile(opts.gufoJsonPath, opts.gufoRatioMax ?? DEFAULT_GUFO_RATIO_MAX),
  });
  if (opts.json === true) print(JSON.stringify(report, null, 2));
  else print(formatShadowReport(report));
  return report;
}

interface OverrideFlagSpec {
  flag: string;
  key: keyof ShadowReportOverrides;
  validate: (value: number) => boolean;
}

const OVERRIDE_FLAGS: readonly OverrideFlagSpec[] = [
  { flag: "--rc-agreement-min", key: "rcAgreementMin", validate: (v) => v >= 0 && v <= 1 },
  {
    flag: "--overhead-p50-max-ms",
    key: "overheadP50MaxMs",
    validate: (v) => Number.isSafeInteger(v) && v >= 0,
  },
  {
    flag: "--overhead-p90-max-ms",
    key: "overheadP90MaxMs",
    validate: (v) => Number.isSafeInteger(v) && v >= 0,
  },
  { flag: "--cache-hit-min", key: "cacheHitMin", validate: (v) => v >= 0 && v <= 1 },
  { flag: "--new-not-run-max", key: "newNotRunMax", validate: (v) => v >= 0 && v <= 1 },
  {
    flag: "--rc133-max",
    key: "rc133Max",
    validate: (v) => Number.isSafeInteger(v) && v >= 0,
  },
  {
    flag: "--min-pairs",
    key: "minPairs",
    validate: (v) => Number.isSafeInteger(v) && v > 0,
  },
  { flag: "--gufo-ratio-max", key: "gufoRatioMax", validate: (v) => Number.isFinite(v) && v > 0 },
];

export type ShadowReportFlagReader = (flag: string) => string | undefined;

export function parseShadowReportOverrides(
  command: string,
  readFlag: ShadowReportFlagReader,
): ShadowReportOverrides {
  const overrides: Record<string, number> = {};
  for (const spec of OVERRIDE_FLAGS) {
    const raw = readFlag(spec.flag);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || !spec.validate(value)) {
      throw new Error(`${command}: ${spec.flag} has an invalid value: ${raw}`);
    }
    overrides[spec.key] = value;
  }
  return overrides;
}
