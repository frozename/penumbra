import { type ShadowPairWindow, shadowPairWindowKeys } from "@penumbra/core/db/shadow-pairs";
import { readFileSync, statSync } from "node:fs";

const RATIO_MIN = 0.9;
const RATIO_MAX = 1.1;

interface DecodeCohort {
  workload: string;
  model: string;
  slots: number;
  tps: number;
}

interface DecodeGroup extends Omit<DecodeCohort, "tps"> {
  baseline_tps: number;
  measured_tps: number;
  decode_ratio: number | null;
  status: "pass" | "fail";
  reason: string | null;
}

export interface StrictDecodeResult {
  status: "pass" | "fail" | "not_available";
  ratio_min: number;
  ratio_max: number;
  groups: DecodeGroup[];
  reason: string | null;
}

function unavailableDecode(reason: string): StrictDecodeResult {
  return {
    status: "not_available",
    ratio_min: RATIO_MIN,
    ratio_max: RATIO_MAX,
    groups: [],
    reason,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIdentity(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isCohort(value: unknown): value is DecodeCohort {
  return (
    isObject(value) &&
    Object.keys(value).length === 4 &&
    isIdentity(value.workload) &&
    isIdentity(value.model) &&
    typeof value.slots === "number" &&
    Number.isSafeInteger(value.slots) &&
    value.slots > 0 &&
    typeof value.tps === "number" &&
    Number.isFinite(value.tps) &&
    value.tps > 0
  );
}

function collectCohorts(array: unknown, label: string): Map<string, DecodeCohort> {
  if (!Array.isArray(array) || array.length === 0) {
    throw new Error(`decode evidence ${label} must contain at least one cohort`);
  }
  const cohorts = new Map<string, DecodeCohort>();
  for (const value of array as unknown[]) {
    if (!isCohort(value)) throw new Error(`decode evidence has an invalid ${label} cohort`);
    const key = JSON.stringify([value.workload, value.model, value.slots]);
    if (cohorts.has(key)) throw new Error(`decode evidence has a duplicate ${label} cohort ${key}`);
    cohorts.set(key, value);
  }
  return cohorts;
}

function decimalParts(value: number): { coefficient: bigint; exponent: number } {
  const [mantissa = "", power = "0"] = value.toString().split("e");
  const [whole = "", fraction = ""] = mantissa.split(".");
  return { coefficient: BigInt(whole + fraction), exponent: Number(power) - fraction.length };
}

function compareCohort(baseline: DecodeCohort, measured: DecodeCohort): DecodeGroup {
  const reference = decimalParts(baseline.tps);
  const observation = decimalParts(measured.tps);
  const exponent = Math.min(reference.exponent, observation.exponent);
  const referenceInteger = reference.coefficient * 10n ** BigInt(reference.exponent - exponent);
  const measuredInteger = observation.coefficient * 10n ** BigInt(observation.exponent - exponent);
  const scaled = measuredInteger * 10n;
  const lower = referenceInteger * 9n;
  const upper = referenceInteger * 11n;
  const pass = scaled >= lower && scaled <= upper;
  const ratio = measured.tps / baseline.tps;
  const displayRatio = scaled === lower ? RATIO_MIN : scaled === upper ? RATIO_MAX : ratio;
  return {
    workload: baseline.workload,
    model: baseline.model,
    slots: baseline.slots,
    baseline_tps: baseline.tps,
    measured_tps: measured.tps,
    decode_ratio:
      Number.isFinite(displayRatio) &&
      (pass || displayRatio < RATIO_MIN || displayRatio > RATIO_MAX)
        ? displayRatio
        : null,
    status: pass ? "pass" : "fail",
    reason: pass ? null : "measured / baseline TPS falls outside [0.90, 1.10]",
  };
}

export function evaluateStrictDecode(
  evidence: unknown,
  windowKeys: ShadowPairWindow,
): StrictDecodeResult {
  if (evidence === undefined) return unavailableDecode("missing decode evidence");
  if (
    !isObject(evidence) ||
    Object.keys(evidence).length !== 5 ||
    typeof evidence.since !== "string" ||
    typeof evidence.until !== "string" ||
    evidence.complete !== true
  ) {
    return unavailableDecode(
      "decode evidence requires since, until, complete:true, baseline and measured",
    );
  }
  try {
    const keys = shadowPairWindowKeys({ since: evidence.since, until: evidence.until });
    if (keys.since !== windowKeys.since || keys.until !== windowKeys.until) {
      return unavailableDecode("decode evidence window does not match the report window");
    }
    const baseline = collectCohorts(evidence.baseline, "baseline");
    const measured = collectCohorts(evidence.measured, "measured");
    if (baseline.size !== measured.size) {
      return unavailableDecode("decode baseline and measured cohort sets differ");
    }
    const groups: DecodeGroup[] = [];
    for (const [key, reference] of baseline) {
      const observation = measured.get(key);
      if (observation === undefined) {
        return unavailableDecode(`decode evidence is missing measured cohort ${key}`);
      }
      groups.push(compareCohort(reference, observation));
    }
    const pass = groups.every((group) => group.status === "pass");
    return {
      status: pass ? "pass" : "fail",
      ratio_min: RATIO_MIN,
      ratio_max: RATIO_MAX,
      groups,
      reason: pass ? null : "at least one decode cohort failed",
    };
  } catch (error) {
    return unavailableDecode(error instanceof Error ? error.message : String(error));
  }
}

export function loadStrictDecode(path: string, windowKeys: ShadowPairWindow): StrictDecodeResult {
  let raw: string;
  try {
    if (!statSync(path).isFile()) return unavailableDecode("decode evidence must be a local file");
    raw = readFileSync(path, "utf8");
  } catch {
    return unavailableDecode("cannot read the decode evidence file");
  }

  let evidence: unknown;
  try {
    evidence = JSON.parse(raw);
  } catch {
    return unavailableDecode("decode evidence file is not valid JSON");
  }
  return evaluateStrictDecode(evidence, windowKeys);
}
