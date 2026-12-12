import { createHash } from "node:crypto";

export interface BunTestReport {
  rawOutput: string;
  output: string;
  pass: number | null;
  fails: number | null;
  errors: number;
  reachedSummary: boolean;
  knownPanic: boolean;
  failureKeys: string[];
  failureNames: string[];
  assertionFailureKeys: string[];
}

const ANSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, "g");

function lastNum(out: string, re: RegExp): number | null {
  const matches = [...out.matchAll(re)];
  const last = matches.at(-1);
  return last ? Number(last[1]) : null;
}

function normalizeFailureName(name: string): string {
  return name.replace(/\s+\[[^\]\n]*\]\s*$/, "").trim();
}

function collectNames(out: string, marker: "fail" | "error"): string[] {
  const names: string[] = [];
  const re = new RegExp(`^\\(${marker}\\)\\s+(.+?)\\s*$`, "gm");
  for (const match of out.matchAll(re)) {
    const raw = match[1];
    if (!raw) continue;
    const normalized = normalizeFailureName(raw);
    if (normalized) names.push(normalized);
  }
  return names;
}

function fingerprintProjection(parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

function normalizeSuitePath(path: string): string {
  let normalized = path.trim();
  const packageIndex = normalized.lastIndexOf("/packages/");
  if (packageIndex >= 0) normalized = normalized.slice(packageIndex + 1);
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized;
}

function suitePathFromHeader(line: string): string | null {
  const match = /^(.+?\.(?:test|spec)\.[cm]?[tj]sx?):\s*$/.exec(line);
  return match?.[1] ? normalizeSuitePath(match[1]) : null;
}

function suitePathFromStack(line: string): string | null {
  const match = /\bat\s+(?:file:\/\/)?(\S+\.(?:test|spec)\.[cm]?[tj]sx?):\d+:\d+/.exec(line);
  return match?.[1] ? normalizeSuitePath(match[1]) : null;
}

function collectAssertionFailureKeys(output: string): string[] {
  const keys: string[] = [];
  let sawAssertion = false;
  for (const line of output.split(/\r?\n/)) {
    const result = /^\((fail|pass|error|skip|todo)\)\s+(\S.*)$/.exec(line);
    if (result) {
      const [, kind, name] = result;
      if (kind === "fail" && name && sawAssertion) keys.push(`fail:${normalizeFailureName(name)}`);
      sawAssertion = false;
    } else if (suitePathFromHeader(line) || line === "-------------------------------") {
      // Bun wraps errors outside a test in dashed separators.
      sawAssertion = false;
    } else if (/^(?:error: expect\(|AssertionError:)/.test(line)) {
      sawAssertion = true;
    }
  }
  return keys;
}

function collectFailureSuitePaths(out: string): string[] {
  return collectUnhandledSuites(out, true);
}

function collectUnhandledErrorNames(out: string): string[] {
  return collectUnhandledSuites(out, false);
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- Preserve the existing test-output parser while grandfathering its pre-existing complexity.
function collectUnhandledSuites(out: string, includeFailures: boolean): string[] {
  const suitePaths = new Set<string>();
  let currentSuite: string | null = null;
  let pendingUnhandledError = false;

  for (const line of out.split(/\r?\n/)) {
    const suitePath = suitePathFromHeader(line);
    if (suitePath) {
      currentSuite = suitePath;
      pendingUnhandledError = false;
      continue;
    }

    if (includeFailures && /^\((?:fail|error)\)\s+/.test(line) && currentSuite) {
      suitePaths.add(currentSuite);
    }

    if (line === "# Unhandled error between tests") {
      if (currentSuite) suitePaths.add(currentSuite);
      pendingUnhandledError = currentSuite === null;
      continue;
    }

    if (pendingUnhandledError) {
      const stackSuitePath = suitePathFromStack(line);
      if (stackSuitePath) {
        suitePaths.add(stackSuitePath);
        pendingUnhandledError = false;
      }
    }
  }

  return [...suitePaths].sort();
}

function unenumerableFailureKey(init: {
  fails: number | null;
  errors: number;
  reportedFailureCount: number;
  failureKeys: string[];
  failureSuitePaths: string[];
}): string {
  const sortedKeys = [...init.failureKeys].sort();
  const sortedSuitePaths = [...new Set(init.failureSuitePaths)].sort();
  const missingCount = Math.max(0, init.reportedFailureCount - init.failureKeys.length);
  const projection = [
    `fails=${String(init.fails ?? "unknown")}`,
    `errors=${String(init.errors)}`,
    `known=${String(init.failureKeys.length)}`,
    `missing=${String(missingCount)}`,
    `keys=${fingerprintProjection(sortedKeys)}`,
    `suites=${fingerprintProjection(sortedSuitePaths)}`,
  ];
  return `unparsed:${projection.join(":")}`;
}

export function parseBunTestReport(rawOutput: string): BunTestReport {
  const output = rawOutput.replaceAll(ANSI_PATTERN, "");
  // Whole summary lines only (" 2 pass", " 1 error", " 2 errors"): test titles and
  // logs carry text like "HTTP 503 error", and Bun pluralises only "errors".
  const pass = lastNum(output, /^[ \t]*(\d+) pass[ \t]*$/gm);
  const fails = lastNum(output, /^[ \t]*(\d+) fail[ \t]*$/gm);
  const errors = lastNum(output, /^[ \t]*(\d+) errors?[ \t]*$/gm) ?? 0;
  const reachedSummary = /Ran\s+\d+\s+tests?\b/.test(output);
  const knownPanic = /Bun has crashed|panic\(main thread\)/.test(output);
  const failNames = collectNames(output, "fail");
  const errorNames = [...collectNames(output, "error"), ...collectUnhandledErrorNames(output)];
  const failureNames = [...failNames, ...errorNames];
  const failureKeys = [
    ...failNames.map((name) => `fail:${name}`),
    ...errorNames.map((name) => `error:${name}`),
  ];
  const failureSuitePaths = collectFailureSuitePaths(output);
  // Bun counts a test file that fails to load as both a fail and an error, without a
  // "(fail)" line, so the fails that have no such line overlap the errors.
  const loadFailures = Math.min(errors, Math.max(0, (fails ?? 0) - failNames.length));
  const reportedFailureCount = (fails ?? 0) + errors - loadFailures;
  if (reportedFailureCount > failureKeys.length) {
    failureKeys.push(
      unenumerableFailureKey({
        fails,
        errors,
        reportedFailureCount,
        failureKeys,
        failureSuitePaths,
      }),
    );
  }
  return {
    rawOutput,
    output,
    pass,
    fails,
    errors,
    reachedSummary,
    knownPanic,
    failureKeys,
    failureNames,
    assertionFailureKeys: collectAssertionFailureKeys(output),
  };
}

export function isKnownBunTeardownPanicPass(report: BunTestReport): boolean {
  return report.reachedSummary && report.fails === 0 && report.errors === 0 && report.knownPanic;
}
