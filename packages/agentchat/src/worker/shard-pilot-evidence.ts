import {
  RECONCILER_SHARD_PILOT_TAG,
  SHADOW_FAILURE_KEY_MAX,
  SHADOW_FAILURE_SET_MAX,
  type ShadowPairSideInput,
  type ShadowSkipReason,
  type WriteShadowPairInput,
} from "@penumbra/core/db/shadow-pairs";
import {
  normalizeFailureSet,
  normalizeResultCounts,
  type ShadowResultCounts,
} from "@penumbra/core/normalize/shadow-check-output";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import type { ShardCwdMode } from "./shard-pilot-plan.js";
import type { RemoteHeavyRunResult } from "./testhost-executor.js";

import { isKnownBunTeardownPanicPass, parseBunTestReport } from "./bun-test-output.js";

export type AbortCause = "deadline" | "cancelled" | "preempted" | "shutdown" | null;
export type TaskOutcome =
  | "pass"
  | "fail"
  | "deferred"
  | "timeout"
  | "timeout_shared_deadline"
  | "cancelled"
  | "preempted"
  | "shutdown"
  | "missing_summary"
  | "output_truncated"
  | "client_error";
export type InvalidReason =
  | "duplicate_registration"
  | "partial_results"
  | "count_mismatch"
  | "input_changed";
export type AuthoritativeVerdict = "pass" | "pass_preexisting" | "fail" | "error" | "timeout";
export type ShadowVerdict = "pass" | "pass_preexisting" | "fail" | "fail_unbaselined";

export interface TaskOutput {
  pass: number;
  fail: number;
  skip: number;
  todo: number;
  errors: number;
  ran: number | null;
  files: number | null;
  reachedSummary: boolean;
  teardownPanicPass: boolean;
  failureKeys: string[];
  failureSet: string[];
  resultCounts: ShadowResultCounts;
  names: Record<string, number>;
}

const STATUS_LINE_RE = /^\((pass|fail|skip|todo)\) (.*)$/;
const RAN_RE = /Ran\s+(\d+)\s+tests?\s+across\s+(\d+)\s+files?/g;
const INVALID_PRIORITY: readonly InvalidReason[] = [
  "duplicate_registration",
  "partial_results",
  "count_mismatch",
  "input_changed",
];
const MAX_DUPLICATE_SAMPLES = 20;
const MAX_NEW_FAILURE_KEYS = 64;

function testName(rest: string): string {
  let name = rest.trim();
  if (name.endsWith("]")) {
    const at = name.lastIndexOf(" [");
    if (at >= 0) name = name.slice(0, at).trimEnd();
  }
  return name;
}

export function parseTaskOutput(text: string): TaskOutput {
  const plain = stripVTControlCharacters(text);
  const report = parseBunTestReport(plain);
  const counts = normalizeResultCounts("test", plain);
  const names: Record<string, number> = {};
  const byStatus: Record<string, number> = { pass: 0, fail: 0, skip: 0, todo: 0 };
  for (const line of plain.split(/\r?\n/)) {
    const match = STATUS_LINE_RE.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const name = testName(match[2]);
    if (name === "") continue;
    names[name] = (names[name] ?? 0) + 1;
    byStatus[match[1]] = (byStatus[match[1]] ?? 0) + 1;
  }
  const totals = [...plain.matchAll(RAN_RE)].at(-1);
  const count = (key: string): number => counts[key] ?? byStatus[key] ?? 0;
  return {
    pass: count("pass"),
    fail: count("fail"),
    skip: count("skip"),
    todo: count("todo"),
    errors: report.errors,
    ran: totals?.[1] === undefined ? null : Number(totals[1]),
    files: totals?.[2] === undefined ? null : Number(totals[2]),
    reachedSummary: report.reachedSummary,
    teardownPanicPass: isKnownBunTeardownPanicPass(report),
    failureKeys: report.failureKeys,
    failureSet: normalizeFailureSet("test", plain),
    resultCounts: counts,
    names,
  };
}

function isDeferReason(reason: string): boolean {
  return reason.startsWith("defer:") || reason === "lock_not_acquired" || reason === "not_run";
}

function outputPassed(exitCode: number, output: TaskOutput): boolean {
  if (exitCode === 0) return output.fail === 0 && output.errors === 0;
  return output.teardownPanicPass;
}

export function classifyTask(
  result: RemoteHeavyRunResult | null,
  abortCause: AbortCause,
  output: TaskOutput | null,
): { outcome: TaskOutcome; reason: string | null } {
  if (abortCause === "deadline") return { outcome: "timeout_shared_deadline", reason: "deadline" };
  if (abortCause !== null) return { outcome: abortCause, reason: abortCause };
  if (result === null) return { outcome: "client_error", reason: "runner_rejected" };
  if (result.truncated === true) return { outcome: "output_truncated", reason: "output_truncated" };
  if (!result.ran) {
    return isDeferReason(result.reason)
      ? { outcome: "deferred", reason: result.reason }
      : { outcome: "client_error", reason: result.reason };
  }
  if (result.timedOut) return { outcome: "timeout", reason: "client_timeout" };
  if (output?.reachedSummary !== true) return { outcome: "missing_summary", reason: null };
  return { outcome: outputPassed(result.exitCode, output) ? "pass" : "fail", reason: null };
}

export interface AuthoritativeOutcome {
  timedOut: boolean;
  envFailure: boolean;
  resourceKilled: boolean;
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AuthoritativeEvidence {
  verdict: AuthoritativeVerdict;
  exitCode: number;
  timedOut: boolean;
  envFailure: boolean;
  resourceKilled: boolean;
  durationMs: number;
  preload: string[];
  output: TaskOutput;
}

export function authoritativeEvidence(
  outcome: AuthoritativeOutcome,
  result: { status: string; verification_environment_error?: true } | null,
  durationMs: number,
  preload: string[] = [],
): AuthoritativeEvidence {
  const verdict: AuthoritativeVerdict = outcome.timedOut
    ? "timeout"
    : outcome.envFailure || outcome.resourceKilled || result?.verification_environment_error
      ? "error"
      : outcome.passed
        ? "pass"
        : result === null
          ? "pass_preexisting"
          : "fail";
  return {
    verdict,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    envFailure: outcome.envFailure,
    resourceKilled: outcome.resourceKilled,
    durationMs: Math.max(0, Math.round(durationMs)),
    preload,
    output: parseTaskOutput(`${outcome.stdout}\n${outcome.stderr}`),
  };
}

export interface JobTaskInput {
  outcome: TaskOutcome;
  reason: string | null;
  output: TaskOutput | null;
}

export interface DuplicateEvidence {
  count: number;
  basis: "authoritative" | "cross_shard";
  samples: string[];
}

export interface CountEvidence {
  mismatch: boolean;
  basis: "authoritative" | "enumerated";
  shard_ran: number;
  shard_files: number;
  expected_ran: number | null;
  expected_files: number;
}

export interface JobAggregate {
  totals: { pass: number; fail: number; skip: number; todo: number; ran: number; files: number };
  duplicates: DuplicateEvidence;
  count_mismatch: CountEvidence | null;
  input_changed: boolean;
  valid: boolean;
  invalid_reasons: InvalidReason[];
  shadow_verdict: ShadowVerdict | null;
  new_failure_keys: string[];
  agrees: boolean | null;
  failure_set: string[];
}

function authoritativeExtras(
  outputs: TaskOutput[],
  authoritative: TaskOutput,
): Map<string, number> {
  const shardCounts = new Map<string, number>();
  for (const out of outputs) {
    for (const [name, n] of Object.entries(out.names)) {
      shardCounts.set(name, (shardCounts.get(name) ?? 0) + n);
    }
  }
  const extras = new Map<string, number>();
  for (const [name, n] of shardCounts) {
    const extra = n - (authoritative.names[name] ?? 0);
    if (extra > 0) extras.set(name, extra);
  }
  return extras;
}

function crossShardExtras(outputs: TaskOutput[]): Map<string, number> {
  const seen = new Set<string>();
  const extras = new Map<string, number>();
  for (const out of outputs) {
    for (const [name, n] of Object.entries(out.names)) {
      if (seen.has(name)) extras.set(name, (extras.get(name) ?? 0) + n);
      else seen.add(name);
    }
  }
  return extras;
}

function duplicateEvidence(
  outputs: TaskOutput[],
  authoritative: TaskOutput | null,
): DuplicateEvidence {
  const byAuthority = authoritative?.reachedSummary === true;
  const extras = byAuthority
    ? authoritativeExtras(outputs, authoritative)
    : crossShardExtras(outputs);
  return {
    count: [...extras.values()].reduce((sum, n) => sum + n, 0),
    basis: byAuthority ? "authoritative" : "cross_shard",
    samples: [...extras.keys()].sort().slice(0, MAX_DUPLICATE_SAMPLES),
  };
}

function countEvidence(
  outputs: TaskOutput[],
  authoritative: TaskOutput | null,
  enumeratedFiles: number,
): CountEvidence {
  const shardRan = outputs.reduce((sum, out) => sum + (out.ran ?? 0), 0);
  const shardFiles = outputs.reduce((sum, out) => sum + (out.files ?? 0), 0);
  if (authoritative?.reachedSummary === true && authoritative.ran !== null) {
    const expectedFiles = authoritative.files ?? enumeratedFiles;
    return {
      mismatch: shardRan !== authoritative.ran || shardFiles !== expectedFiles,
      basis: "authoritative",
      shard_ran: shardRan,
      shard_files: shardFiles,
      expected_ran: authoritative.ran,
      expected_files: expectedFiles,
    };
  }
  return {
    mismatch: shardFiles !== enumeratedFiles,
    basis: "enumerated",
    shard_ran: shardRan,
    shard_files: shardFiles,
    expected_ran: null,
    expected_files: enumeratedFiles,
  };
}

function shadowVerdictFor(
  tasks: JobTaskInput[],
  outputs: TaskOutput[],
  baselineFailureKeys: readonly string[] | null,
): { verdict: ShadowVerdict; newKeys: string[] } {
  if (tasks.every((t) => t.outcome === "pass")) return { verdict: "pass", newKeys: [] };
  const keys = [...new Set(outputs.flatMap((out) => out.failureKeys))].sort();
  if (baselineFailureKeys === null)
    return { verdict: "fail_unbaselined", newKeys: keys.slice(0, MAX_NEW_FAILURE_KEYS) };
  const baseline = new Set(baselineFailureKeys);
  const fresh = keys.filter((key) => !baseline.has(key));
  return fresh.length === 0
    ? { verdict: "pass_preexisting", newKeys: [] }
    : { verdict: "fail", newKeys: fresh.slice(0, MAX_NEW_FAILURE_KEYS) };
}

function isPassing(verdict: string): boolean {
  return verdict === "pass" || verdict === "pass_preexisting";
}

export function aggregateJob(input: {
  tasks: JobTaskInput[];
  authoritative: AuthoritativeEvidence | null;
  enumeratedFiles: number;
  baselineFailureKeys: readonly string[] | null;
  inputChanged: boolean;
}): JobAggregate {
  const outputs = input.tasks.flatMap((t) => (t.output === null ? [] : [t.output]));
  const sum = (key: "pass" | "fail" | "skip" | "todo"): number =>
    outputs.reduce((total, out) => total + out[key], 0);
  const authOutput = input.authoritative?.output ?? null;
  const partial = input.tasks.some((t) => t.outcome !== "pass" && t.outcome !== "fail");
  const duplicates = duplicateEvidence(outputs, authOutput);
  const counts = partial ? null : countEvidence(outputs, authOutput, input.enumeratedFiles);
  const flags: Record<InvalidReason, boolean> = {
    duplicate_registration: duplicates.count > 0,
    partial_results: partial,
    count_mismatch: counts?.mismatch === true,
    input_changed: input.inputChanged,
  };
  const invalid = INVALID_PRIORITY.filter((reason) => flags[reason]);
  const shadow = partial ? null : shadowVerdictFor(input.tasks, outputs, input.baselineFailureKeys);
  const authVerdict = input.authoritative?.verdict ?? "error";
  const comparable =
    invalid.length === 0 && shadow !== null && authVerdict !== "error" && authVerdict !== "timeout";
  return {
    totals: {
      pass: sum("pass"),
      fail: sum("fail"),
      skip: sum("skip"),
      todo: sum("todo"),
      ran: outputs.reduce((total, out) => total + (out.ran ?? 0), 0),
      files: outputs.reduce((total, out) => total + (out.files ?? 0), 0),
    },
    duplicates,
    count_mismatch: counts,
    input_changed: input.inputChanged,
    valid: invalid.length === 0,
    invalid_reasons: invalid,
    shadow_verdict: shadow?.verdict ?? null,
    new_failure_keys: shadow?.newKeys ?? [],
    agrees: comparable ? isPassing(shadow.verdict) === isPassing(authVerdict) : null,
    failure_set: [...new Set(outputs.flatMap((out) => out.failureSet))].sort(),
  };
}

function quotedStrings(value: string): string[] {
  return [...value.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((m) => m[1] ?? m[2] ?? "");
}

function testSection(text: string): string {
  const lines: string[] = [];
  let inTest = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^\[[^\]=]+\]$/.test(line)) inTest = line === "[test]";
    else if (inTest) lines.push(line);
  }
  return lines.join("\n");
}

/** The `[test] preload` entries of a bunfig.toml (string or array form); no TOML dependency. */
export function parseBunfigPreload(text: string | null): string[] {
  if (text === null) return [];
  const section = testSection(text);
  const at = section.search(/^preload\s*=/m);
  if (at < 0) return [];
  const value = section.slice(section.indexOf("=", at) + 1).trimStart();
  if (!value.startsWith("[")) return quotedStrings(value.split("\n")[0] ?? "");
  const close = value.indexOf("]");
  return quotedStrings(close < 0 ? value : value.slice(0, close));
}

export function taskEquivalence(
  mode: ShardCwdMode,
  cwd: string,
  preload: readonly string[],
  rootPreload: readonly string[],
): { equivalent: boolean; reasons: string[] } {
  const samePreload =
    preload.length === rootPreload.length && preload.every((entry, i) => entry === rootPreload[i]);
  const reasons = [
    ...(mode === "package" || cwd !== "." ? ["cwd"] : []),
    ...(samePreload ? [] : ["preload"]),
  ];
  return { equivalent: reasons.length === 0, reasons };
}

export interface PlanSummary {
  lanes: { index: number; tasks: number; files: number; estimated_ms: number }[];
  files: number;
  groups: number;
  timed_files: number;
  fallback_files: number;
  fallback_ms: number;
  timings_status: string;
}

export interface SlotEvidence {
  admitted: number;
  busy: number;
  down: boolean;
  free: number;
  needed: number;
}

export interface TaskRun extends JobTaskInput {
  lane: number;
  index: number;
  tag: string;
  cwd: string;
  preload: string[];
  equivalent: boolean;
  nonequivalentReasons: string[];
  files: string[];
  submittedAtMs: number | null;
  firstOutputAtMs: number | null;
  endedAtMs: number | null;
  exitCode: number | null;
  timedOut: boolean;
}

export interface TaskRecord {
  lane: number;
  index: number;
  tag: string;
  cwd: string;
  preload: string[];
  equivalent: boolean;
  nonequivalent_reasons: string[];
  files: string[];
  submitted_at: string | null;
  first_output_at: string | null;
  ended_at: string | null;
  queue_wait_ms: number | null;
  run_ms: number | null;
  exit_code: number | null;
  outcome: TaskOutcome;
  reason: string | null;
  pass: number;
  fail: number;
  skip: number;
  todo: number;
  ran: number | null;
  timed_out: boolean;
}

export interface ShardPilotRecord {
  schema: 1;
  tag: string;
  handoff_id: string;
  project_id: string | null;
  lanes: number;
  cwd_mode: ShardCwdMode;
  plan: PlanSummary | null;
  slots: SlotEvidence | null;
  submitted_at: string | null;
  verdict_at: string;
  job_wall_ms: number | null;
  deadline_ms: number;
  margin_ms: number | null;
  tasks: TaskRecord[];
  authoritative: Record<string, unknown> | null;
  totals: JobAggregate["totals"] | null;
  duplicates: DuplicateEvidence | null;
  count_mismatch: CountEvidence | null;
  input_changed: boolean;
  valid: boolean;
  invalid_reasons: InvalidReason[];
  skip_reason: ShadowSkipReason | null;
  skip_detail: string | null;
  shadow_verdict: ShadowVerdict | null;
  new_failure_keys: string[];
  agrees: boolean | null;
  failure_set: string[];
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function taskRecord(task: TaskRun): TaskRecord {
  const first = task.firstOutputAtMs;
  return {
    lane: task.lane,
    index: task.index,
    tag: task.tag,
    cwd: task.cwd,
    preload: task.preload,
    equivalent: task.equivalent,
    nonequivalent_reasons: task.nonequivalentReasons,
    files: task.files,
    submitted_at: iso(task.submittedAtMs),
    first_output_at: iso(first),
    ended_at: iso(task.endedAtMs),
    queue_wait_ms:
      first === null || task.submittedAtMs === null ? null : first - task.submittedAtMs,
    run_ms: first === null || task.endedAtMs === null ? null : task.endedAtMs - first,
    exit_code: task.exitCode,
    outcome: task.outcome,
    reason: task.reason,
    pass: task.output?.pass ?? 0,
    fail: task.output?.fail ?? 0,
    skip: task.output?.skip ?? 0,
    todo: task.output?.todo ?? 0,
    ran: task.output?.ran ?? null,
    timed_out:
      task.timedOut || task.outcome === "timeout" || task.outcome === "timeout_shared_deadline",
  };
}

function authoritativeRecord(auth: AuthoritativeEvidence): Record<string, unknown> {
  return {
    cwd: ".",
    preload: auth.preload,
    verdict: auth.verdict,
    exit_code: auth.exitCode,
    pass: auth.output.pass,
    fail: auth.output.fail,
    skip: auth.output.skip,
    ran: auth.output.ran,
    files: auth.output.files,
    timed_out: auth.timedOut,
    env_failure: auth.envFailure,
    resource_killed: auth.resourceKilled,
    duration_ms: auth.durationMs,
  };
}

interface RecordBase {
  handoffId: string;
  projectId: string | undefined;
  cwdMode: ShardCwdMode;
  lanes: number;
  deadlineMs: number;
  plan?: PlanSummary | null;
  slots?: SlotEvidence | null;
}

function emptyRecord(base: RecordBase, verdictAtMs: number): ShardPilotRecord {
  return {
    schema: 1,
    tag: `${RECONCILER_SHARD_PILOT_TAG}:${base.handoffId}`,
    handoff_id: base.handoffId,
    project_id: base.projectId ?? null,
    lanes: base.lanes,
    cwd_mode: base.cwdMode,
    plan: base.plan ?? null,
    slots: base.slots ?? null,
    submitted_at: null,
    verdict_at: new Date(verdictAtMs).toISOString(),
    job_wall_ms: null,
    deadline_ms: base.deadlineMs,
    margin_ms: null,
    tasks: [],
    authoritative: null,
    totals: null,
    duplicates: null,
    count_mismatch: null,
    input_changed: false,
    valid: false,
    invalid_reasons: [],
    skip_reason: null,
    skip_detail: null,
    shadow_verdict: null,
    new_failure_keys: [],
    agrees: null,
    failure_set: [],
  };
}

export function skipRecord(
  input: RecordBase & {
    nowMs: number;
    skipReason: ShadowSkipReason;
    detail?: string | null;
    authoritative?: AuthoritativeEvidence | null;
  },
): ShardPilotRecord {
  return {
    ...emptyRecord(input, input.nowMs),
    authoritative: input.authoritative ? authoritativeRecord(input.authoritative) : null,
    input_changed: input.skipReason === "input_changed",
    skip_reason: input.skipReason,
    skip_detail: input.detail ?? null,
  };
}

export function buildJobRecord(
  input: RecordBase & {
    submittedAtMs: number;
    verdictAtMs: number;
    tasks: TaskRun[];
    authoritative: AuthoritativeEvidence | null;
    aggregate: JobAggregate;
  },
): ShardPilotRecord {
  const wall = Math.max(0, input.verdictAtMs - input.submittedAtMs);
  const agg = input.aggregate;
  return {
    ...emptyRecord(input, input.verdictAtMs),
    submitted_at: new Date(input.submittedAtMs).toISOString(),
    job_wall_ms: wall,
    margin_ms: input.deadlineMs - wall,
    tasks: input.tasks.map(taskRecord),
    authoritative: input.authoritative ? authoritativeRecord(input.authoritative) : null,
    totals: agg.totals,
    duplicates: agg.duplicates,
    count_mismatch: agg.count_mismatch,
    input_changed: agg.input_changed,
    valid: agg.valid,
    invalid_reasons: agg.invalid_reasons,
    shadow_verdict: agg.shadow_verdict,
    new_failure_keys: agg.new_failure_keys,
    agrees: agg.agrees,
    failure_set: agg.failure_set,
  };
}

function capFailureSet(keys: readonly string[]): string[] {
  return keys.slice(0, SHADOW_FAILURE_SET_MAX).map((key) => key.slice(0, SHADOW_FAILURE_KEY_MAX));
}

function notRun(skipReason: ShadowSkipReason, durationMs: number | null): ShadowPairSideInput {
  return { rc: null, outcome: "not_run", skipReason, durationMs, failureSet: [], resultCounts: {} };
}

function testhostSide(auth: AuthoritativeEvidence | null): ShadowPairSideInput {
  if (auth === null) return { rc: null, outcome: null, failureSet: [], resultCounts: {} };
  if (auth.timedOut) {
    return {
      rc: 124,
      outcome: "timeout",
      durationMs: auth.durationMs,
      failureSet: [],
      resultCounts: {},
    };
  }
  if (auth.envFailure || auth.resourceKilled) return notRun("client_error", auth.durationMs);
  const passed = auth.verdict === "pass";
  return {
    rc: passed ? 0 : auth.exitCode === 0 ? 1 : auth.exitCode,
    outcome: passed ? "pass" : "fail",
    durationMs: auth.durationMs,
    failureSet: capFailureSet(auth.output.failureSet),
    resultCounts: { ...auth.output.resultCounts },
  };
}

const ABORT_OUTCOMES: ReadonlySet<TaskOutcome> = new Set(["cancelled", "preempted", "shutdown"]);

function sandboxSkip(
  record: ShardPilotRecord,
): ShadowSkipReason | { defer: string } | "timeout" | null {
  if (record.skip_reason !== null) return record.skip_reason;
  const outcomes = record.tasks.map((t) => t.outcome);
  const aborted = outcomes.find((o) => ABORT_OUTCOMES.has(o));
  if (aborted !== undefined) return aborted as ShadowSkipReason;
  const deferred = record.tasks.find((t) => t.outcome === "deferred");
  if (deferred !== undefined) return { defer: (deferred.reason ?? "not_run").slice(0, 512) };
  if (outcomes.some((o) => o === "timeout" || o === "timeout_shared_deadline")) return "timeout";
  if (outcomes.includes("output_truncated")) return "output_truncated";
  if (outcomes.includes("client_error")) return "client_error";
  return record.invalid_reasons[0] ?? null;
}

function sandboxCounts(record: ShardPilotRecord): ShadowResultCounts {
  const counts: ShadowResultCounts = {
    pass: record.totals?.pass ?? 0,
    fail: record.totals?.fail ?? 0,
    skip: record.totals?.skip ?? 0,
    todo: record.totals?.todo ?? 0,
    ran: record.totals?.ran ?? 0,
    files: record.totals?.files ?? 0,
    lanes: new Set(record.tasks.map((t) => t.lane)).size,
    tasks: record.tasks.length,
    duplicates: record.duplicates?.count ?? 0,
  };
  if (record.margin_ms !== null) {
    counts["margin_ms_nonneg"] = Math.max(0, record.margin_ms);
    counts["overrun_ms"] = Math.max(0, -record.margin_ms);
  }
  return counts;
}

function sandboxSide(record: ShardPilotRecord): ShadowPairSideInput {
  const skip = sandboxSkip(record);
  const durationMs = record.job_wall_ms;
  const evidence = {
    failureSet: capFailureSet(record.failure_set),
    resultCounts: sandboxCounts(record),
  };
  if (skip === "timeout") return { rc: 124, outcome: "timeout", durationMs, ...evidence };
  if (typeof skip === "object" && skip !== null) {
    return { rc: null, outcome: "not_run", deferReason: skip.defer, durationMs, ...evidence };
  }
  if (skip !== null) return { ...notRun(skip, durationMs), ...evidence };
  const passed = record.tasks.every((t) => t.outcome === "pass");
  return { rc: passed ? 0 : 1, outcome: passed ? "pass" : "fail", durationMs, ...evidence };
}

export function buildShadowPair(
  record: ShardPilotRecord,
  authoritative: AuthoritativeEvidence | null,
): WriteShadowPairInput {
  const repo = record.project_id?.trim() ?? "";
  return {
    pairId: randomUUID(),
    createdAt: record.verdict_at,
    tag: record.tag,
    repo: repo === "" ? "unassigned" : repo,
    class: "test",
    testhost: testhostSide(authoritative),
    sandbox: sandboxSide(record),
  };
}

export function shardPilotSummary(record: ShardPilotRecord): string {
  if (record.skip_reason !== null)
    return `shard pilot ${record.tag}: skipped (${record.skip_reason})`;
  return `shard pilot ${record.tag}: valid=${String(record.valid)} wall_ms=${String(record.job_wall_ms)} margin_ms=${String(record.margin_ms)}`;
}
