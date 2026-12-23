import {
  type ContainmentFailureAnnotation,
  type ExecutionSide,
  type MismatchAnnotation,
  parseSoakAnnotations,
  type RetirementAnnotation,
  type SoakAnnotation,
  type SoakAnnotations,
} from "./annotations.js";
import { parseFlags, readInputText, reportCliError, requireFlag } from "./io.js";
import { formatHundredths, ratio, toHundredths } from "./numbers.js";

const COMMAND = "eligibility";
const USAGE = "bun scripts/shadow-soak/eligibility.ts --annotations FILE [--json]";
const DAY_MS = 86_400_000;

/** Pass criteria ratified for the shadow soak (frozename/cell#166). */
export const MIN_SOAK_WINDOW_MS = 7 * DAY_MS;
export const MIN_HOST_MATCH_PCT = 99;

type Status = "fail" | "pass";

export interface SoakEligibility {
  eligible: boolean;
  failed: number;
  since: string;
  until: string;
  windowMs: number;
  shadowLeases: number;
  matched: number;
  unexplainedMismatches: number;
  unexplainedRetirements: number;
  criteria: {
    soakWindow: Status;
    containmentFailures: Status;
    unexplainedRetirements: Status;
    hostMatch: Status;
  };
  mismatches: MismatchAnnotation[];
  retirements: RetirementAnnotation[];
  containmentFailures: ContainmentFailureAnnotation[];
}

function byTime(left: SoakAnnotation, right: SoakAnnotation): number {
  const order = Date.parse(left.at) - Date.parse(right.at);
  if (order !== 0) {
    return order;
  }
  if (left.leaseId === right.leaseId) {
    return 0;
  }
  return left.leaseId < right.leaseId ? -1 : 1;
}

function status(pass: boolean): Status {
  return pass ? "pass" : "fail";
}

function hostMatchPasses(matched: number, shadowLeases: number): boolean {
  return (
    shadowLeases > 0 && BigInt(matched) * 100n >= BigInt(MIN_HOST_MATCH_PCT) * BigInt(shadowLeases)
  );
}

export function evaluateSoakEligibility(doc: SoakAnnotations): SoakEligibility {
  const sorted = doc.annotations.toSorted(byTime);
  const mismatches = sorted.filter((row): row is MismatchAnnotation => row.type === "mismatch");
  const retirements = sorted.filter(
    (row): row is RetirementAnnotation => row.type === "retirement",
  );
  const containmentFailures = sorted.filter(
    (row): row is ContainmentFailureAnnotation => row.type === "containment_failure",
  );
  const windowMs = Date.parse(doc.until) - Date.parse(doc.since);
  const matched = doc.shadowLeases - mismatches.length;
  const unexplainedRetirements = retirements.filter((row) => !row.explained).length;
  const criteria = {
    soakWindow: status(windowMs >= MIN_SOAK_WINDOW_MS),
    containmentFailures: status(containmentFailures.length === 0),
    unexplainedRetirements: status(unexplainedRetirements === 0),
    hostMatch: status(hostMatchPasses(matched, doc.shadowLeases)),
  };
  const failed = Object.values(criteria).filter((value) => value === "fail").length;
  return {
    eligible: failed === 0,
    failed,
    since: doc.since,
    until: doc.until,
    windowMs,
    shadowLeases: doc.shadowLeases,
    matched,
    unexplainedMismatches: mismatches.filter((row) => !row.explained).length,
    unexplainedRetirements,
    criteria,
    mismatches,
    retirements,
    containmentFailures,
  };
}

function exitText(side: ExecutionSide): string {
  return side.exitStatus === null ? "none" : String(side.exitStatus);
}

function explainedText(row: { explained: boolean; explanation?: string }): string {
  const word = row.explained ? "explained" : "unexplained";
  return row.explanation === undefined ? word : `${word}: ${row.explanation}`;
}

function mismatchLine(row: MismatchAnnotation): string {
  const digest = row.host.resultDigest === row.shadow.resultDigest ? "same" : "differs";
  return (
    `  ${row.leaseId} at ${row.at}: exit host ${exitText(row.host)} shadow ${exitText(row.shadow)}, ` +
    `digest ${digest}, ${explainedText(row)}`
  );
}

function hostMatchLine(result: SoakEligibility): string {
  const minimum = `minimum ${formatHundredths(BigInt(MIN_HOST_MATCH_PCT) * 100n, false)}%`;
  const share =
    result.shadowLeases === 0
      ? "no shadow leases compared"
      : `${formatHundredths(toHundredths(ratio(BigInt(result.matched) * 100n, result.shadowLeases), "down"), false)}%`;
  return `  host match: ${String(result.matched)} of ${String(result.shadowLeases)} (${share}, ${minimum}) ${result.criteria.hostMatch.toUpperCase()}`;
}

function criteriaLines(result: SoakEligibility): string[] {
  const days = (ms: number): string =>
    formatHundredths(toHundredths(ratio(ms, DAY_MS), "down"), false);
  const { criteria } = result;
  return [
    "criteria:",
    `  soak window: ${days(result.windowMs)} days (minimum ${days(MIN_SOAK_WINDOW_MS)} days) ${criteria.soakWindow.toUpperCase()}`,
    `  containment failures: ${String(result.containmentFailures.length)} (maximum 0) ${criteria.containmentFailures.toUpperCase()}`,
    `  unexplained lease retirements: ${String(result.unexplainedRetirements)} (maximum 0) ${criteria.unexplainedRetirements.toUpperCase()}`,
    hostMatchLine(result),
  ];
}

function recordLines(result: SoakEligibility): string[] {
  return [
    `mismatches: ${String(result.mismatches.length)} (${String(result.unexplainedMismatches)} unexplained)`,
    ...result.mismatches.map(mismatchLine),
    `lease retirements: ${String(result.retirements.length)} (${String(result.unexplainedRetirements)} unexplained)`,
    ...result.retirements.map(
      (row) => `  ${row.leaseId} at ${row.at}: ${row.reason}, ${explainedText(row)}`,
    ),
    `containment failures: ${String(result.containmentFailures.length)}`,
    ...result.containmentFailures.map((row) => `  ${row.leaseId} at ${row.at}: ${row.detail}`),
  ];
}

export function formatSoakEligibility(result: SoakEligibility): string {
  const lines = [
    "shadow soak eligibility",
    `window: ${result.since} to ${result.until}`,
    `shadow leases compared: ${String(result.shadowLeases)}`,
    ...criteriaLines(result),
    ...recordLines(result),
    result.eligible
      ? "verdict: ELIGIBLE for owner sign-off"
      : `verdict: NOT ELIGIBLE (${String(result.failed)} of 4 criteria failed)`,
  ];
  return `${lines.join("\n")}\n`;
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const flags = parseFlags(argv, { values: ["--annotations"], switches: ["--json"] });
    const path = requireFlag(flags, "--annotations");
    const doc = parseSoakAnnotations(await readInputText(path, "annotations"));
    const result = evaluateSoakEligibility(doc);
    process.stdout.write(
      flags.switches.has("--json")
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatSoakEligibility(result),
    );
    return result.eligible ? 0 : 1;
  } catch (error) {
    return reportCliError(COMMAND, USAGE, error);
  }
}

if (import.meta.main) {
  process.exitCode = await main(Bun.argv.slice(2));
}
