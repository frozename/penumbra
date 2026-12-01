export type FleetPolicy = "resident_first" | "quality_adjusted";

export interface FleetCandidate {
  seat: string;
  provider: "local" | "devin";
  resourceGroup: string;
  residency: "resident" | "cold";
  queueMs: number;
  switchMs: number;
  prefillMs: number;
  executionMs: number;
  validationMs: number;
  retryMs: number;
  quality?: { accepted: number; attempted: number };
  excluded?: string;
  hostedAllowed?: boolean;
}

export interface FleetPolicyInput {
  mode: FleetPolicy;
  baseline: string | null;
  candidates: readonly FleetCandidate[];
  fresh: boolean;
  deadlineMs?: number;
}

export interface FleetPolicyEvaluation {
  seat: string;
  resourceGroup: string;
  expectedMs: number | null;
  acceptanceProbability: number | null;
  expectedAcceptedRatePerHour: number | null;
  reasonCodes: readonly string[];
  eligible: boolean;
}

export interface FleetPolicyDecision {
  selected: string | null;
  action: "select" | "defer" | "baseline";
  evaluations: readonly FleetPolicyEvaluation[];
}

const HOUR_MS = 3_600_000;
const PRIOR_ATTEMPTS = 8;
const PRIOR_ACCEPTED = 4;
const MATERIAL_RATE_GAIN = 1.1;

type Evaluated = FleetPolicyEvaluation & { candidate: FleetCandidate };

function acceptance(quality: FleetCandidate["quality"]): number | null {
  if (
    !quality ||
    !Number.isSafeInteger(quality.attempted) ||
    !Number.isSafeInteger(quality.accepted) ||
    quality.attempted <= 0 ||
    quality.accepted < 0 ||
    quality.accepted > quality.attempted
  ) {
    return null;
  }
  return (quality.accepted + PRIOR_ACCEPTED) / (quality.attempted + PRIOR_ATTEMPTS);
}

function expectedDuration(candidate: FleetCandidate): number | null {
  const terms = [
    candidate.queueMs,
    candidate.switchMs,
    candidate.prefillMs,
    candidate.executionMs,
    candidate.validationMs,
    candidate.retryMs,
  ];
  if (terms.some((value) => !Number.isFinite(value) || value < 0)) return null;
  const total = terms.reduce((sum, term) => sum + term, 0);
  return Number.isFinite(total) && total >= 1 ? total : null;
}

function evaluate(candidate: FleetCandidate, input: FleetPolicyInput): Evaluated {
  const expectedMs = expectedDuration(candidate);
  const acceptanceProbability = acceptance(candidate.quality);
  const expectedAcceptedRatePerHour =
    expectedMs === null || acceptanceProbability === null
      ? null
      : (acceptanceProbability * HOUR_MS) / expectedMs;
  const eligibility = [
    candidate.excluded,
    candidate.provider === "devin" && candidate.hostedAllowed !== true
      ? "hosted_authorization_required"
      : undefined,
    expectedMs === null ? "invalid_timing_evidence" : undefined,
    expectedMs !== null && input.deadlineMs !== undefined && expectedMs > input.deadlineMs
      ? "deadline_exceeded"
      : undefined,
  ].filter((code) => code !== undefined);
  const reasonCodes = [
    ...eligibility,
    ...(candidate.switchMs > 0 ? ["switch_cost_included"] : []),
    ...(candidate.queueMs > 0 ? ["queue_delay_included"] : []),
    ...(acceptanceProbability === null ? ["quality_unmeasured"] : []),
    ...(input.fresh ? [] : ["stale_telemetry"]),
  ];
  return {
    seat: candidate.seat,
    resourceGroup: candidate.resourceGroup,
    expectedMs,
    acceptanceProbability,
    expectedAcceptedRatePerHour,
    reasonCodes,
    candidate,
    eligible: eligibility.length === 0,
  };
}

function residentOrder(left: Evaluated, right: Evaluated, baseline: string | null): number {
  return (
    Number(left.candidate.residency === "cold") - Number(right.candidate.residency === "cold") ||
    (left.expectedMs ?? Infinity) - (right.expectedMs ?? Infinity) ||
    Number(right.seat === baseline) - Number(left.seat === baseline)
  );
}

function result(
  rows: readonly Evaluated[],
  selected: Evaluated | undefined,
  action: FleetPolicyDecision["action"],
  reason: string,
): FleetPolicyDecision {
  return {
    selected: selected?.seat ?? null,
    action,
    evaluations: rows.map(({ candidate, eligible, reasonCodes, ...row }) => ({
      ...row,
      eligible,
      reasonCodes: [
        ...reasonCodes,
        ...(row.seat === selected?.seat ? [reason] : eligible ? ["other_candidate_preferred"] : []),
      ],
    })),
  };
}

function chooseQuality(
  rows: readonly Evaluated[],
  scope: readonly Evaluated[],
  baseline: Evaluated | undefined,
): FleetPolicyDecision {
  if (scope.some((row) => row.expectedAcceptedRatePerHour === null)) {
    return result(
      rows,
      baseline ?? scope[0],
      baseline ? "baseline" : "select",
      "quality_unmeasured",
    );
  }
  const best = scope.reduce((a, b) =>
    (a.expectedAcceptedRatePerHour ?? 0) >= (b.expectedAcceptedRatePerHour ?? 0) ? a : b,
  );
  if (
    baseline &&
    baseline.seat !== best.seat &&
    (best.expectedAcceptedRatePerHour ?? 0) <
      (baseline.expectedAcceptedRatePerHour ?? 0) * MATERIAL_RATE_GAIN
  ) {
    return result(rows, baseline, "baseline", "rate_gain_below_threshold");
  }
  return result(rows, best, "select", "quality_adjusted_rate");
}

export function selectFleetPolicy(input: FleetPolicyInput): FleetPolicyDecision {
  const rows = input.candidates.map((candidate) => evaluate(candidate, input));
  const eligible = rows.filter((row) => row.eligible);
  const baseline = eligible.find((row) => row.seat === input.baseline);
  if (!input.fresh) {
    return result(rows, baseline, baseline ? "baseline" : "defer", "baseline_on_stale_telemetry");
  }
  const locals = eligible.filter((row) => row.candidate.provider === "local");
  const scope = (locals.length > 0 ? locals : eligible).toSorted((a, b) =>
    residentOrder(a, b, input.baseline),
  );
  if (!scope[0]) return result(rows, undefined, "defer", "no_admissible_candidate");
  if (locals.length === 0) {
    return result(rows, scope[0], "select", "authorized_devin_escalation");
  }
  if (input.mode === "resident_first") return result(rows, scope[0], "select", "resident_first");
  return chooseQuality(
    rows,
    scope,
    scope.find((row) => row === baseline),
  );
}
