// Input is combined stdout+stderr text with ANSI escapes already stripped. This ports
// testhost-run's shadow-comparison semantics (result_counts / failure_set).

export const SHADOW_CHECK_CLASSES = ["test", "typecheck", "lint"] as const;
export type ShadowCheckClass = (typeof SHADOW_CHECK_CLASSES)[number];

export type ShadowResultCounts = Record<string, number>;

const COUNT_LINE_RE = /^\s*(\d+) (pass|fail|skip|todo)\s*$/;
const NON_TEST_ERROR_LINE_RE = /(?:: error TS\d+|^error TS\d+:|^\s+\d+:\d+\s+error\s)/;
const TIME_SUFFIX_RE = /\s*\[[\d.]+\s*m?s\]\s*$/;
const TSC_FILE_DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\): error (TS\d+)/;
const TSC_GLOBAL_RE = /^error (?:TS\d+):/;
const ESLINT_FILE_HEADER_SKIP_RE = /^✖|^\d+ problem/;
// Split like testhost-run's single `^\s+(\d+):(\d+)\s+error\s+.*?\s{2,}(\S+)$` match:
// the prefix anchors line:col, the tail takes the last whitespace-delimited token
// behind a 2+ space gap. One combined regex backtracks super-linearly (regexp lint).
const ESLINT_ERROR_PREFIX_RE = /^\s+(\d+):(\d+)\s+error\s/;
const ESLINT_RULE_TAIL_RE = /\s{2,}(\S+)$/;

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

function collectTestCounts(lines: string[], counts: ShadowResultCounts): void {
  for (const line of lines) {
    const match = COUNT_LINE_RE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      // The last summary wins, mirroring testhost-run.
      counts[match[2]] = Number(match[1]);
    }
  }
}

export function normalizeResultCounts(
  jobClass: ShadowCheckClass,
  text: string,
): ShadowResultCounts {
  const counts: ShadowResultCounts = {};
  if (jobClass === "test") {
    collectTestCounts(splitLines(text), counts);
    return counts;
  }
  counts["errors"] = splitLines(text).filter((line) => NON_TEST_ERROR_LINE_RE.test(line)).length;
  return counts;
}

function collectTestFailures(lines: string[], failures: Set<string>): void {
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (!line.startsWith("(fail) ")) continue;
    failures.add(line.slice(7).replace(TIME_SUFFIX_RE, ""));
  }
}

function collectTypecheckFailures(lines: string[], failures: Set<string>): void {
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const match = TSC_FILE_DIAGNOSTIC_RE.exec(line);
    if (
      match?.[1] !== undefined &&
      match[2] !== undefined &&
      match[3] !== undefined &&
      match[4] !== undefined
    ) {
      failures.add(`${match[1]}:${match[2]}:${match[3]} ${match[4]}`);
    } else if (TSC_GLOBAL_RE.test(line)) {
      failures.add(line);
    }
  }
}

function collectLintFailures(lines: string[], failures: Set<string>): void {
  let currentFile: string | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (
      line !== "" &&
      !/^\s/.test(line) &&
      (line.includes("/") || line.includes("\\") || /\.[cm]?[jt]sx?$/.test(line.trim())) &&
      !ESLINT_FILE_HEADER_SKIP_RE.test(line)
    ) {
      currentFile = line.trim();
    }
    const prefix = ESLINT_ERROR_PREFIX_RE.exec(line);
    if (prefix === null) continue;
    const lineNo = prefix[1];
    const col = prefix[2];
    if (lineNo === undefined || col === undefined) continue;
    const rule = ESLINT_RULE_TAIL_RE.exec(line.slice(prefix[0].length))?.[1];
    if (rule === undefined) continue;
    // testhost-run formats an error line that precedes any file header with
    // cur=None; "%s" renders it as "None", so the port keeps that spelling.
    failures.add(`${currentFile ?? "None"}:${lineNo}:${col} ${rule}`);
  }
}

export function normalizeFailureSet(jobClass: ShadowCheckClass, text: string): string[] {
  const failures = new Set<string>();
  const lines = splitLines(text);
  if (jobClass === "test") {
    collectTestFailures(lines, failures);
  } else if (jobClass === "typecheck") {
    collectTypecheckFailures(lines, failures);
  } else {
    collectLintFailures(lines, failures);
  }
  return [...failures].sort();
}
