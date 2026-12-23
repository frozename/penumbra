import { z } from "zod";

import {
  InputError,
  parseFlags,
  parseWith,
  readInputJson,
  reportCliError,
  requireFlag,
} from "./io.js";
import {
  compareWithHundredths,
  formatHundredths,
  hundredthsOf,
  type Ratio,
  ratio,
  relativeChangePct,
  subtract,
  toHundredths,
} from "./numbers.js";

const COMMAND = "baseline-compare";
const USAGE =
  "bun scripts/shadow-soak/baseline-compare.ts --before FILE --during FILE --thresholds FILE [--json]";

const name = z
  .string()
  .regex(/^[\x21-\x7e]{1,128}$/u, "must be 1 to 128 printable ASCII characters without spaces");

const WorkloadResultSchema = z
  .strictObject({
    workload: name,
    runs: z.int().positive(),
    errors: z.int().nonnegative(),
    windowSeconds: z.int().positive(),
    latencyP50Ms: z.int().positive(),
    latencyP90Ms: z.int().positive(),
  })
  .refine((row) => row.errors <= row.runs, {
    message: "errors must not exceed runs",
    path: ["errors"],
  })
  .refine((row) => row.latencyP90Ms >= row.latencyP50Ms, {
    message: "latencyP90Ms must not be below latencyP50Ms",
    path: ["latencyP90Ms"],
  });

const ResultSetSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    label: name,
    workloads: z.array(WorkloadResultSchema).min(1).max(1000),
  })
  .refine(
    (set) => new Set(set.workloads.map((row) => row.workload)).size === set.workloads.length,
    {
      message: "workload names must be unique",
      path: ["workloads"],
    },
  );

function percent(max: number): z.ZodNumber {
  return z
    .number()
    .min(0)
    .max(max)
    .refine((value) => hundredthsOf(value) !== null, "must have at most two decimal places");
}

const ThresholdsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  latencyP50MaxIncreasePct: percent(10_000),
  latencyP90MaxIncreasePct: percent(10_000),
  throughputMaxDecreasePct: percent(100),
  errorRateMaxIncreasePoints: percent(100),
});

export type BaselineThresholds = z.infer<typeof ThresholdsSchema>;
export type ResultSet = z.infer<typeof ResultSetSchema>;
export type WorkloadResult = z.infer<typeof WorkloadResultSchema>;

export type MetricName =
  | "error_rate_pct"
  | "latency_p50_ms"
  | "latency_p90_ms"
  | "throughput_per_hour";
type ThresholdKey = Exclude<keyof BaselineThresholds, "schemaVersion">;

interface MetricSpec {
  metric: MetricName;
  label: string;
  threshold: ThresholdKey;
  /** Which way the metric regresses; the limit applies in that direction. */
  worse: "down" | "up";
  /** Relative change in percent, or absolute change in percentage points. */
  change: "points" | "relative";
  /** Latency is shown in whole milliseconds; the others with two decimals. */
  unit: "%" | "/h" | "ms";
  value: (row: WorkloadResult) => Ratio;
}

const METRICS: readonly MetricSpec[] = [
  {
    metric: "latency_p50_ms",
    label: "latency p50",
    threshold: "latencyP50MaxIncreasePct",
    worse: "up",
    change: "relative",
    unit: "ms",
    value: (row) => ratio(row.latencyP50Ms),
  },
  {
    metric: "latency_p90_ms",
    label: "latency p90",
    threshold: "latencyP90MaxIncreasePct",
    worse: "up",
    change: "relative",
    unit: "ms",
    value: (row) => ratio(row.latencyP90Ms),
  },
  {
    metric: "throughput_per_hour",
    label: "throughput",
    threshold: "throughputMaxDecreasePct",
    worse: "down",
    change: "relative",
    unit: "/h",
    value: (row) => ratio(BigInt(row.runs) * 3600n, row.windowSeconds),
  },
  {
    metric: "error_rate_pct",
    label: "error rate",
    threshold: "errorRateMaxIncreasePoints",
    worse: "up",
    change: "points",
    unit: "%",
    value: (row) => ratio(BigInt(row.errors) * 100n, row.runs),
  },
];

export interface MetricComparison {
  metric: MetricName;
  before: number;
  during: number;
  /** Signed change, rounded away from zero to two decimals: percent, or points for error rate. */
  delta: number;
  /** Signed limit in the regressing direction. */
  limit: number;
  status: "fail" | "pass";
}

export interface WorkloadComparison {
  workload: string;
  status: "fail" | "pass";
  metrics: MetricComparison[];
}

export interface BaselineReport {
  status: "fail" | "pass";
  before: string;
  during: string;
  thresholds: BaselineThresholds;
  outside: number;
  total: number;
  workloads: WorkloadComparison[];
}

function displayValue(spec: MetricSpec, value: Ratio): number {
  return spec.unit === "ms"
    ? Number(value.num / value.den)
    : Number(toHundredths(value, "half-up")) / 100;
}

function compareMetric(
  spec: MetricSpec,
  before: WorkloadResult,
  during: WorkloadResult,
  thresholds: BaselineThresholds,
): MetricComparison {
  const was = spec.value(before);
  const now = spec.value(during);
  const change = spec.change === "relative" ? relativeChangePct(was, now) : subtract(now, was);
  const limitHundredths = hundredthsOf(thresholds[spec.threshold]) ?? 0n;
  const signedLimit = spec.worse === "up" ? limitHundredths : -limitHundredths;
  const order = compareWithHundredths(change, signedLimit);
  const within = spec.worse === "up" ? order <= 0 : order >= 0;
  return {
    metric: spec.metric,
    before: displayValue(spec, was),
    during: displayValue(spec, now),
    delta: Number(toHundredths(change, "away")) / 100,
    limit: Number(signedLimit) / 100,
    status: within ? "pass" : "fail",
  };
}

function byName(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function indexWorkloads(set: ResultSet): Map<string, WorkloadResult> {
  return new Map(set.workloads.map((row) => [row.workload, row]));
}

function assertSameWorkloads(
  before: Map<string, WorkloadResult>,
  during: Map<string, WorkloadResult>,
): void {
  const missingDuring = [...before.keys()].filter((key) => !during.has(key)).toSorted(byName);
  const missingBefore = [...during.keys()].filter((key) => !before.has(key)).toSorted(byName);
  const parts: string[] = [];
  if (missingDuring.length > 0) {
    parts.push(`missing during the soak: ${missingDuring.join(", ")}`);
  }
  if (missingBefore.length > 0) {
    parts.push(`missing before the cutover: ${missingBefore.join(", ")}`);
  }
  if (parts.length > 0) {
    throw new InputError(`workload sets differ: ${parts.join("; ")}`);
  }
}

export function compareBaselines(
  before: ResultSet,
  during: ResultSet,
  thresholds: BaselineThresholds,
): BaselineReport {
  const beforeRows = indexWorkloads(before);
  const duringRows = indexWorkloads(during);
  assertSameWorkloads(beforeRows, duringRows);
  const workloads = [...beforeRows.keys()].toSorted(byName).map((workload): WorkloadComparison => {
    const was = beforeRows.get(workload);
    const now = duringRows.get(workload);
    if (was === undefined || now === undefined) {
      throw new InputError(`workload ${workload} is missing`);
    }
    const metrics = METRICS.map((spec) => compareMetric(spec, was, now, thresholds));
    const status = metrics.every((metric) => metric.status === "pass") ? "pass" : "fail";
    return { workload, status, metrics };
  });
  const all = workloads.flatMap((workload) => workload.metrics);
  const outside = all.filter((metric) => metric.status === "fail").length;
  return {
    status: outside === 0 ? "pass" : "fail",
    before: before.label,
    during: during.label,
    thresholds,
    outside,
    total: all.length,
    workloads,
  };
}

function fixed(value: number, signed: boolean): string {
  return formatHundredths(BigInt(Math.round(value * 100)), signed);
}

function specFor(metric: MetricName): MetricSpec {
  const spec = METRICS.find((candidate) => candidate.metric === metric);
  if (spec === undefined) {
    throw new Error(`unknown metric ${metric}`);
  }
  return spec;
}

function formatMetricLine(metric: MetricComparison): string {
  const spec = specFor(metric.metric);
  const absolute = (value: number): string =>
    spec.unit === "ms" ? `${String(value)} ms` : `${fixed(value, false)}${spec.unit}`;
  const changeUnit = spec.change === "relative" ? "%" : " pp";
  return (
    `  ${spec.label}: ${absolute(metric.before)} -> ${absolute(metric.during)} ` +
    `(${fixed(metric.delta, true)}${changeUnit}, limit ${fixed(metric.limit, true)}${changeUnit}) ` +
    metric.status.toUpperCase()
  );
}

function formatThresholds(thresholds: BaselineThresholds): string {
  const parts = METRICS.map((spec) => {
    const sign = spec.worse === "up" ? "+" : "-";
    const unit = spec.change === "relative" ? "%" : " pp";
    return `${spec.label} ${sign}${fixed(thresholds[spec.threshold], false)}${unit}`;
  });
  return `thresholds: ${parts.join(", ")}`;
}

export function formatBaselineReport(report: BaselineReport): string {
  const lines = [
    "shadow soak baseline comparison",
    `before: ${report.before}`,
    `during: ${report.during}`,
    formatThresholds(report.thresholds),
  ];
  for (const workload of report.workloads) {
    lines.push(`workload ${workload.workload}:`, ...workload.metrics.map(formatMetricLine));
  }
  lines.push(
    report.status === "pass"
      ? "verdict: PASS"
      : `verdict: FAIL (${String(report.outside)} of ${String(report.total)} metrics outside threshold)`,
  );
  return `${lines.join("\n")}\n`;
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const flags = parseFlags(argv, {
      values: ["--before", "--during", "--thresholds"],
      switches: ["--json"],
    });
    const paths = ["--before", "--during", "--thresholds"].map((flag) => requireFlag(flags, flag));
    const [beforePath = "", duringPath = "", thresholdsPath = ""] = paths;
    const before = parseWith(ResultSetSchema, await readInputJson(beforePath, "before"), "before");
    const during = parseWith(ResultSetSchema, await readInputJson(duringPath, "during"), "during");
    const thresholds = parseWith(
      ThresholdsSchema,
      await readInputJson(thresholdsPath, "thresholds"),
      "thresholds",
    );
    const report = compareBaselines(before, during, thresholds);
    process.stdout.write(
      flags.switches.has("--json")
        ? `${JSON.stringify(report, null, 2)}\n`
        : formatBaselineReport(report),
    );
    return report.status === "pass" ? 0 : 1;
  } catch (error) {
    return reportCliError(COMMAND, USAGE, error);
  }
}

if (import.meta.main) {
  process.exitCode = await main(Bun.argv.slice(2));
}
