import {
  isReconcilerShardPilotTag,
  readShadowPairsInWindow,
  type ShadowPairRecord,
  type ShadowPairSideRecord,
  shadowPairUtcKey,
  type ShadowPairWindow,
  shadowPairWindowKeys,
} from "@penumbra/core/db/shadow-pairs";
import { Database } from "bun:sqlite";
import { parseArgs } from "node:util";

import {
  evaluateStrictDecode,
  loadStrictDecode,
  type StrictDecodeResult,
} from "./heavy-jobs-shadow-report-strict-decode.js";
import {
  formatMismatchLines,
  mismatchFor,
  percentileNearestRank,
  type ShadowGateName,
  type ShadowGateResult,
  type ShadowRcMismatch,
} from "./heavy-jobs-shadow-report.js";

interface StrictSelection extends ShadowPairWindow {
  repos: readonly string[];
}

interface ComputeStrictReportOpts extends StrictSelection {
  decodeEvidence?: unknown;
}

interface StrictRunOpts extends StrictSelection {
  gufoJsonPath: string;
  json: boolean;
}

type Verdict = "pass" | "fail" | "insufficient";

interface StrictGate extends ShadowGateResult {
  reason: string | null;
}

interface StrictRepoReport {
  repo: string;
  status: Verdict;
  n: number;
  comparable_pairs: number;
  rc_matches: number;
  rc_agreement: number | null;
  rc_mismatches: ShadowRcMismatch[];
  overhead_count: number;
  overhead_p50_ms: number | null;
  overhead_p90_ms: number | null;
  cache_hit_count: number;
  cache_hit_known: number;
  cache_hit_share: number | null;
  testhost_ran: number;
  new_not_run_count: number;
  new_not_run_share: number | null;
  rc133_count: number;
  invalid_rc_rows: number;
  invalid_outcome_rows: number;
  gates: StrictGate[];
}

interface StrictShadowReport extends ShadowPairWindow {
  mode: "strict";
  status: Verdict;
  per_repo: StrictRepoReport[];
  gufo: StrictDecodeResult;
  reasons: string[];
}

interface RepoEvidence {
  comparable: number;
  testhostRan: number;
  newNotRun: number;
  rc133: number;
  missingRc: number;
  missingOutcome: number;
  overheads: number[];
  knownCache: number;
  cacheHits: number;
  mismatches: ShadowRcMismatch[];
}

function ran(side: ShadowPairSideRecord): boolean {
  return side.outcome === "pass" || side.outcome === "fail" || side.outcome === "timeout";
}

function isKnownDuration(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

function accumulateRepoPair(evidence: RepoEvidence, pair: ShadowPairRecord): void {
  const { testhost, sandbox } = pair;
  const testhostRan = ran(testhost);
  const sandboxRan = ran(sandbox);
  if (testhostRan) evidence.testhostRan += 1;
  if (testhostRan && !sandboxRan) evidence.newNotRun += 1;
  if (testhost.rc === 133 || sandbox.rc === 133) evidence.rc133 += 1;
  const knownTesthostOutcome = testhostRan || testhost.outcome === "not_run";
  const knownSandboxOutcome = sandboxRan || sandbox.outcome === "not_run";
  if (!knownTesthostOutcome || !knownSandboxOutcome) evidence.missingOutcome += 1;
  const testhostMissingRc = testhostRan && !Number.isSafeInteger(testhost.rc);
  const sandboxMissingRc = sandboxRan && !Number.isSafeInteger(sandbox.rc);
  if (testhostMissingRc || sandboxMissingRc) {
    evidence.missingRc += 1;
    return;
  }
  if (testhostRan && sandboxRan) recordComparablePair(evidence, pair);
}

function recordComparablePair(evidence: RepoEvidence, pair: ShadowPairRecord): void {
  const { testhost, sandbox } = pair;
  evidence.comparable += 1;
  if (testhost.rc !== sandbox.rc) evidence.mismatches.push(mismatchFor(pair));
  if (isKnownDuration(testhost.durationMs) && isKnownDuration(sandbox.durationMs)) {
    evidence.overheads.push(sandbox.durationMs - testhost.durationMs);
  }
  if (typeof sandbox.cacheHit === "boolean") {
    evidence.knownCache += 1;
    if (sandbox.cacheHit) evidence.cacheHits += 1;
  }
}

function share(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function gate(
  name: ShadowGateName,
  value: number | null,
  comparison: StrictGate["comparison"],
  threshold: number,
  missing: string | null = null,
): StrictGate {
  const fields = { gate: name, value, comparison, threshold };
  if (missing !== null || value === null) {
    return { ...fields, status: "not_available", reason: missing ?? "no eligible samples" };
  }
  const pass = comparison === "gte" ? value >= threshold : value <= threshold;
  return { ...fields, status: pass ? "pass" : "fail", reason: pass ? null : "threshold not met" };
}

function buildRepoGates(
  evidence: RepoEvidence,
  p50: number | null,
  p90: number | null,
): StrictGate[] {
  const { comparable, knownCache, overheads, missingRc, missingOutcome } = evidence;
  const durationReason =
    overheads.length < comparable ? "missing or invalid paired duration" : null;
  return [
    gate("min_pairs", comparable, "gte", 300),
    gate(
      "rc_agreement",
      share(comparable - evidence.mismatches.length, comparable),
      "gte",
      0.99,
      missingRc > 0 ? "missing or invalid return code for a ran side" : null,
    ),
    gate("overhead_p50", p50, "lte", 1000, durationReason),
    gate("overhead_p90", p90, "lte", 2100, durationReason),
    gate(
      "cache_hit",
      share(evidence.cacheHits, comparable),
      "gte",
      0.99,
      knownCache < comparable ? "missing or invalid sandbox cache evidence" : null,
    ),
    gate(
      "new_not_run",
      share(evidence.newNotRun, evidence.testhostRan),
      "lte",
      0.02,
      missingOutcome > 0 ? "missing or invalid outcome" : null,
    ),
    gate("rc133", evidence.rc133, "lte", 0),
  ];
}

function repoVerdict(gates: readonly StrictGate[]): Verdict {
  if (gates.some((entry) => entry.status === "fail" && entry.gate !== "min_pairs")) return "fail";
  return gates.every((entry) => entry.status === "pass") ? "pass" : "insufficient";
}

function computeRepo(repo: string, pairs: readonly ShadowPairRecord[]): StrictRepoReport {
  const evidence: RepoEvidence = {
    comparable: 0,
    testhostRan: 0,
    newNotRun: 0,
    rc133: 0,
    missingRc: 0,
    missingOutcome: 0,
    overheads: [],
    knownCache: 0,
    cacheHits: 0,
    mismatches: [],
  };
  for (const pair of pairs) accumulateRepoPair(evidence, pair);
  const { comparable, overheads } = evidence;
  overheads.sort((left, right) => left - right);
  const p50 = overheads.length > 0 ? percentileNearestRank(overheads, 0.5) : null;
  const p90 = overheads.length > 0 ? percentileNearestRank(overheads, 0.9) : null;
  const gates = buildRepoGates(evidence, p50, p90);
  return {
    repo,
    status: repoVerdict(gates),
    n: pairs.length,
    comparable_pairs: comparable,
    rc_matches: comparable - evidence.mismatches.length,
    rc_agreement: share(comparable - evidence.mismatches.length, comparable),
    rc_mismatches: evidence.mismatches,
    overhead_count: overheads.length,
    overhead_p50_ms: p50,
    overhead_p90_ms: p90,
    cache_hit_count: evidence.cacheHits,
    cache_hit_known: evidence.knownCache,
    cache_hit_share: share(evidence.cacheHits, comparable),
    testhost_ran: evidence.testhostRan,
    new_not_run_count: evidence.newNotRun,
    new_not_run_share: share(evidence.newNotRun, evidence.testhostRan),
    rc133_count: evidence.rc133,
    invalid_rc_rows: evidence.missingRc,
    invalid_outcome_rows: evidence.missingOutcome,
    gates,
  };
}

function validateRepos(repos: readonly string[]): void {
  if (repos.length === 0) throw new Error("at least one --repo is required");
  if (repos.some((repo) => repo.trim() === "")) {
    throw new Error("--repo requires a nonempty name");
  }
  if (new Set(repos).size !== repos.length) throw new Error("duplicate --repo name");
}

function buildReport(
  byRepo: ReadonlyMap<string, ShadowPairRecord[]>,
  window: ShadowPairWindow,
  gufo: StrictDecodeResult,
  readError: string | null = null,
): StrictShadowReport {
  const perRepo = Array.from(byRepo, ([repo, rows]) => computeRepo(repo, rows));
  let status: Verdict = "insufficient";
  if (gufo.status === "fail" || perRepo.some((repo) => repo.status === "fail")) status = "fail";
  else if (
    readError === null &&
    gufo.status === "pass" &&
    perRepo.every((repo) => repo.status === "pass")
  )
    status = "pass";

  return {
    mode: "strict",
    status,
    since: window.since,
    until: window.until,
    per_repo: perRepo,
    gufo,
    reasons: [readError, gufo.reason].filter((reason) => reason !== null),
  };
}

export function computeStrictShadowReport(
  pairs: readonly ShadowPairRecord[],
  opts: ComputeStrictReportOpts,
): StrictShadowReport {
  validateRepos(opts.repos);
  const keys = shadowPairWindowKeys(opts);
  const byRepo = new Map<string, ShadowPairRecord[]>(opts.repos.map((repo) => [repo, []]));
  for (const pair of pairs) {
    const bucket = byRepo.get(pair.repo);
    if (bucket === undefined || isReconcilerShardPilotTag(pair.tag)) continue;
    const key = shadowPairUtcKey(pair.createdAt);
    if (key >= keys.since && key < keys.until) bucket.push(pair);
  }
  return buildReport(byRepo, opts, evaluateStrictDecode(opts.decodeEvidence, keys));
}

function formatStrictReport(report: StrictShadowReport): string {
  const lines = [
    `strict verdict: ${report.status.toUpperCase()}`,
    `UTC window: [${report.since}, ${report.until})`,
  ];
  for (const reason of report.reasons) lines.push(reason);
  for (const repo of report.per_repo) lines.push(...formatRepo(repo));
  const { gufo } = report;
  lines.push(
    `decode: ${gufo.status.toUpperCase()} (operator-supplied evidence, inclusive ratio [${String(gufo.ratio_min)}, ${String(gufo.ratio_max)}])`,
  );
  for (const group of gufo.groups) {
    lines.push(
      `  ${group.workload} / ${group.model} / ${String(group.slots)} slots: decode_ratio ${String(group.decode_ratio ?? "out of range")} (${String(group.measured_tps)}/${String(group.baseline_tps)} TPS) -> ${group.status.toUpperCase()}`,
    );
  }
  return lines.join("\n");
}

function formatRepo(repo: StrictRepoReport): string[] {
  const comparable = String(repo.comparable_pairs);
  const lines = [
    `${repo.repo}: ${repo.status.toUpperCase()}, ${comparable}/${String(repo.n)} comparable rows`,
    `  rc agreement: ${String(repo.rc_matches)}/${comparable} (invalid RC rows: ${String(repo.invalid_rc_rows)})`,
    `  paired overhead samples: ${String(repo.overhead_count)}/${comparable}`,
    `  sandbox cache hits: ${String(repo.cache_hit_count)}/${comparable} (${String(repo.cache_hit_known)} known)`,
    `  new ran:false: ${String(repo.new_not_run_count)}/${String(repo.testhost_ran)} (testhost-ran, invalid outcome rows: ${String(repo.invalid_outcome_rows)})`,
  ];
  for (const entry of repo.gates) {
    const comparison = entry.comparison === "gte" ? ">=" : "<=";
    const reason = entry.reason === null ? "" : ` (${entry.reason})`;
    lines.push(
      `  ${entry.gate}: ${String(entry.value ?? "n/a")} ${comparison} ${String(entry.threshold)} -> ${entry.status.toUpperCase()}${reason}`,
    );
  }
  if (repo.rc_mismatches.length > 0) lines.push(...formatMismatchLines(repo.rc_mismatches));
  return lines;
}

export const STRICT_SHADOW_REPORT_USAGE =
  "penumbra heavy-jobs shadow-report --strict --repo NAME [--repo NAME ...] --since UTC --until UTC --gufo-json FILE [--json]";

export function parseStrictShadowReportArgs(args: string[]): StrictRunOpts {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      strict: { type: "boolean" },
      repo: { type: "string", multiple: true },
      since: { type: "string" },
      until: { type: "string" },
      "gufo-json": { type: "string" },
      json: { type: "boolean" },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option" || token.inlineValue)
      throw new Error("use separate strict flags and values");
    if (token.name !== "repo" && seen.has(token.name)) throw new Error(`duplicate --${token.name}`);
    seen.add(token.name);
  }
  const { strict, repo: repos = [], since, until, "gufo-json": gufoJsonPath, json } = values;
  validateRepos(repos);
  if (strict !== true || since === undefined || until === undefined || !gufoJsonPath?.trim()) {
    throw new Error("--strict, --since, --until and --gufo-json are required");
  }
  shadowPairWindowKeys({ since, until });
  return { repos, since, until, gufoJsonPath, json: json === true };
}

export function runStrictShadowReport(dbPath: string, opts: StrictRunOpts): Verdict {
  validateRepos(opts.repos);
  const keys = shadowPairWindowKeys(opts);
  const gufo = loadStrictDecode(opts.gufoJsonPath, keys);
  const byRepo = new Map<string, ShadowPairRecord[]>(opts.repos.map((repo) => [repo, []]));
  let readError: string | null = null;
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      const rows = readShadowPairsInWindow(db, opts.repos, opts);
      for (const row of rows) {
        if (!isReconcilerShardPilotTag(row.tag)) byRepo.get(row.repo)?.push(row);
      }
    } finally {
      db.close();
    }
  } catch (error) {
    readError = `cannot read shadow pairs: ${error instanceof Error ? error.message : String(error)}`;
  }
  const report = buildReport(byRepo, opts, gufo, readError);
  process.stdout.write(
    `${opts.json ? JSON.stringify(report, null, 2) : formatStrictReport(report)}\n`,
  );
  return report.status;
}
