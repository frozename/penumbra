/** An exact rational value; `den` is always positive. */
export interface Ratio {
  num: bigint;
  den: bigint;
}

export type Rounding = "away" | "down" | "half-up";

export function ratio(num: bigint | number, den: bigint | number = 1n): Ratio {
  const n = BigInt(num);
  const d = BigInt(den);
  if (d === 0n) {
    throw new RangeError("ratio denominator must not be zero");
  }
  return d < 0n ? { num: -n, den: -d } : { num: n, den: d };
}

export function subtract(left: Ratio, right: Ratio): Ratio {
  return ratio(left.num * right.den - right.num * left.den, left.den * right.den);
}

/** (during - before) / before, as a percentage. `before` must be positive. */
export function relativeChangePct(before: Ratio, during: Ratio): Ratio {
  const change = subtract(during, before);
  return ratio(change.num * 100n * before.den, change.den * before.num);
}

/**
 * Converts a value to whole hundredths with the given rounding. Rounding away
 * from zero keeps a displayed delta on the same side of a two-decimal limit as
 * the exact delta; rounding down does the same for a displayed share against
 * a two-decimal minimum.
 */
export function toHundredths(value: Ratio, rounding: Rounding): bigint {
  const negative = value.num < 0n;
  const scaled = (negative ? -value.num : value.num) * 100n;
  const quotient = scaled / value.den;
  const remainder = scaled % value.den;
  let magnitude = quotient;
  if (rounding === "away" && remainder > 0n) {
    magnitude += 1n;
  } else if (rounding === "half-up" && remainder * 2n >= value.den) {
    magnitude += 1n;
  }
  return negative ? -magnitude : magnitude;
}

/** Parses a finite number with at most two decimal places into hundredths. */
export function hundredthsOf(value: number): bigint | null {
  if (!Number.isFinite(value)) {
    return null;
  }
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded) || Math.abs(scaled - rounded) > 1e-6) {
    return null;
  }
  return BigInt(rounded);
}

export function formatHundredths(hundredths: bigint, signed: boolean): string {
  const negative = hundredths < 0n;
  const magnitude = negative ? -hundredths : hundredths;
  const whole = (magnitude / 100n).toString();
  const fraction = (magnitude % 100n).toString().padStart(2, "0");
  let sign = negative ? "-" : "";
  if (signed && !negative) {
    sign = "+";
  }
  return `${sign}${whole}.${fraction}`;
}

/** Compares `value` with `hundredths / 100` exactly: negative, zero or positive. */
export function compareWithHundredths(value: Ratio, hundredths: bigint): number {
  const left = value.num * 100n;
  const right = hundredths * value.den;
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}
