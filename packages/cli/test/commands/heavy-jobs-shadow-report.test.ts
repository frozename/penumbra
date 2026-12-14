import {
  ensureShadowPairsTable,
  type ShadowPairRecord,
  writeShadowPair,
  type WriteShadowPairInput,
} from "@penumbra/core/db/shadow-pairs";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeScopeMetrics,
  computeShadowReport,
  DEFAULT_SHADOW_REPORT_THRESHOLDS,
  evaluateGufoFile,
  formatShadowReport,
  parseShadowReportOverrides,
  runHeavyJobsShadowReport,
} from "@src/commands/heavy-jobs-shadow-report.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // ignore: fall back to bundled SQLite if Homebrew lib is unavailable
  }
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "penumbra-shadow-report-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

interface PairFixture {
  repo?: string;
  testhostRc?: number | null;
  testhostOutcome?: "pass" | "fail" | "timeout" | "not_run" | null;
  testhostDurationMs?: number | null;
  testhostCacheHit?: boolean | null;
  testhostFailureSet?: string[];
  sandboxRc?: number | null;
  sandboxOutcome?: "pass" | "fail" | "timeout" | "not_run" | null;
  sandboxDurationMs?: number | null;
  sandboxCacheHit?: boolean | null;
  sandboxFailureSet?: string[];
  createdAt?: string;
}

function createdAtFor(index: number): string {
  const base = Date.UTC(2026, 8, 14, 0, 0, 0);
  return new Date(base + index * 1000).toISOString().replace(".000Z", "Z");
}

function fixtureInput(index: number, fixture: PairFixture = {}): WriteShadowPairInput {
  return {
    pairId: `pair-${String(index).padStart(6, "0")}`,
    createdAt: fixture.createdAt ?? createdAtFor(index),
    tag: "shadow-report-test",
    repo: fixture.repo ?? "penumbra",
    class: "test",
    testhost: {
      rc: fixture.testhostRc === undefined ? 0 : fixture.testhostRc,
      outcome: fixture.testhostOutcome === undefined ? "pass" : fixture.testhostOutcome,
      failureSet: fixture.testhostFailureSet ?? [],
      resultCounts: { pass: 4, fail: 0 },
      durationMs: fixture.testhostDurationMs === undefined ? 1000 : fixture.testhostDurationMs,
      cacheHit: fixture.testhostCacheHit === undefined ? true : fixture.testhostCacheHit,
    },
    sandbox: {
      rc: fixture.sandboxRc === undefined ? 0 : fixture.sandboxRc,
      outcome: fixture.sandboxOutcome === undefined ? "pass" : fixture.sandboxOutcome,
      failureSet: fixture.sandboxFailureSet ?? [],
      resultCounts: { pass: 4, fail: 0 },
      durationMs: fixture.sandboxDurationMs === undefined ? 1100 : fixture.sandboxDurationMs,
      cacheHit: fixture.sandboxCacheHit === undefined ? true : fixture.sandboxCacheHit,
    },
  };
}

function makePair(index: number, fixture: PairFixture = {}): ShadowPairRecord {
  const input = fixtureInput(index, fixture);
  const testhostRan = input.testhost.outcome !== null && input.testhost.outcome !== "not_run";
  const sandboxRan = input.sandbox.outcome !== null && input.sandbox.outcome !== "not_run";
  return {
    pairId: input.pairId,
    createdAt: input.createdAt,
    tag: input.tag,
    repo: input.repo,
    class: input.class,
    testhost: {
      rc: input.testhost.rc,
      outcome: input.testhost.outcome,
      deferReason: null,
      skipReason: null,
      outputTruncated: false,
      durationMs: input.testhost.durationMs ?? null,
      cacheHit: input.testhost.cacheHit ?? null,
      failureSet: [...input.testhost.failureSet],
      resultCounts: { ...input.testhost.resultCounts },
    },
    sandbox: {
      rc: input.sandbox.rc,
      outcome: input.sandbox.outcome,
      deferReason: null,
      skipReason: null,
      outputTruncated: false,
      durationMs: input.sandbox.durationMs ?? null,
      cacheHit: input.sandbox.cacheHit ?? null,
      failureSet: [...input.sandbox.failureSet],
      resultCounts: { ...input.sandbox.resultCounts },
    },
    overhead_ms:
      testhostRan &&
      sandboxRan &&
      (input.testhost.durationMs ?? null) !== null &&
      (input.sandbox.durationMs ?? null) !== null
        ? (input.sandbox.durationMs ?? 0) - (input.testhost.durationMs ?? 0)
        : null,
  };
}

function pairsWith(overrides: (index: number) => PairFixture, count: number): ShadowPairRecord[] {
  const pairs: ShadowPairRecord[] = [];
  for (let index = 0; index < count; index += 1) {
    pairs.push(makePair(index, overrides(index)));
  }
  return pairs;
}

function allPassingPairs(count: number): ShadowPairRecord[] {
  return pairsWith(() => ({}), count);
}

function gate(report: ReturnType<typeof computeShadowReport>, name: string): string {
  const found = report.gates.find((entry) => entry.gate === name);
  expect(found).toBeDefined();
  return found?.status ?? "missing";
}

describe("computeScopeMetrics", () => {
  test("computes rc agreement, overhead percentiles, cache share and new-not-run share", () => {
    const pairs = [
      makePair(0), // overhead 100
      makePair(1, { testhostDurationMs: 800 }), // overhead 300
      makePair(2, {
        testhostRc: 0,
        sandboxRc: 1,
        testhostFailureSet: ["a"],
        sandboxFailureSet: ["b"],
      }), // mismatch, overhead 100
      makePair(3, { sandboxOutcome: "not_run", sandboxRc: null }), // new not run, no overhead
    ];
    const metrics = computeScopeMetrics(pairs);
    expect(metrics.n).toBe(4);
    expect(metrics.both_ran).toBe(3);
    expect(metrics.rc_agreement).toBeCloseTo(2 / 3);
    expect(metrics.rc_mismatches).toHaveLength(1);
    expect(metrics.rc_mismatches[0]?.testhost_only_failures).toEqual(["a"]);
    expect(metrics.rc_mismatches[0]?.sandbox_only_failures).toEqual(["b"]);
    // sorted overheads: [100, 100, 300]; nearest-rank p50 = 100, p90 = 300
    expect(metrics.overhead_p50_ms).toBe(100);
    expect(metrics.overhead_p90_ms).toBe(300);
    expect(metrics.cache_hit_known).toBe(4);
    expect(metrics.cache_hit_share).toBe(1);
    expect(metrics.testhost_ran).toBe(4);
    expect(metrics.new_not_run_count).toBe(1);
    expect(metrics.new_not_run_share).toBeCloseTo(0.25);
    expect(metrics.rc133_count).toBe(0);
  });

  test("groups per repo and sorts repo names", () => {
    const pairs = [
      makePair(0, { repo: "zeta" }),
      makePair(1, { repo: "alpha" }),
      makePair(2, { repo: "alpha" }),
    ];
    const report = computeShadowReport(pairs, {
      thresholds: { minPairs: 1 },
    });
    expect(report.per_repo.map((entry) => entry.repo)).toEqual(["alpha", "zeta"]);
    expect(report.per_repo[0]?.n).toBe(2);
    expect(report.overall.n).toBe(3);
  });

  test("null metrics when no comparable data", () => {
    const pairs = [
      makePair(0, {
        testhostOutcome: "not_run",
        testhostRc: null,
        sandboxOutcome: "not_run",
        sandboxRc: null,
        testhostDurationMs: null,
        sandboxDurationMs: null,
        testhostCacheHit: null,
        sandboxCacheHit: null,
      }),
    ];
    const metrics = computeScopeMetrics(pairs);
    expect(metrics.rc_agreement).toBeNull();
    expect(metrics.overhead_p50_ms).toBeNull();
    expect(metrics.cache_hit_share).toBeNull();
    expect(metrics.new_not_run_share).toBeNull();
  });
});

describe("gate thresholds at the boundary", () => {
  test("min_pairs: 299 is insufficient, 300 is evaluated", () => {
    const insufficient = computeShadowReport(allPassingPairs(299));
    expect(insufficient.status).toBe("insufficient");
    expect(insufficient.gates.find((entry) => entry.gate === "min_pairs")?.status).toBe("fail");

    const enough = computeShadowReport(allPassingPairs(300));
    expect(enough.gates.find((entry) => entry.gate === "min_pairs")?.status).toBe("pass");
    expect(enough.status).toBe("pass");
  });

  test("rc agreement: exactly 0.99 passes, below fails", () => {
    // 297 matches + 3 mismatches out of 300 compared -> exactly 0.99
    const atThreshold = pairsWith(
      (index) =>
        index < 297
          ? {}
          : { testhostRc: 0, sandboxRc: 1, testhostFailureSet: [], sandboxFailureSet: ["boom"] },
      300,
    );
    const pass = computeShadowReport(atThreshold);
    expect(pass.overall.rc_agreement).toBe(0.99);
    expect(gate(pass, "rc_agreement")).toBe("pass");

    const justPast = pairsWith(
      (index) =>
        index < 296
          ? {}
          : { testhostRc: 0, sandboxRc: 1, testhostFailureSet: [], sandboxFailureSet: ["boom"] },
      300,
    );
    const fail = computeShadowReport(justPast);
    expect(fail.overall.rc_agreement).toBeCloseTo(296 / 300);
    expect(gate(fail, "rc_agreement")).toBe("fail");
    expect(fail.status).toBe("fail");
  });

  test("overhead p50: exactly 1000 ms passes, 1001 ms fails", () => {
    const atThreshold = allPassingPairs(300).map((pair) => ({
      ...pair,
      overhead_ms: 1000,
      sandbox: { ...pair.sandbox, durationMs: 2000 },
      testhost: { ...pair.testhost, durationMs: 1000 },
    }));
    const pass = computeShadowReport(atThreshold);
    expect(pass.overall.overhead_p50_ms).toBe(1000);
    expect(gate(pass, "overhead_p50")).toBe("pass");

    const justPast = allPassingPairs(300).map((pair) => ({
      ...pair,
      overhead_ms: 1001,
      sandbox: { ...pair.sandbox, durationMs: 2001 },
    }));
    const fail = computeShadowReport(justPast);
    expect(fail.overall.overhead_p50_ms).toBe(1001);
    expect(gate(fail, "overhead_p50")).toBe("fail");
  });

  test("overhead p90: exactly 2100 ms passes, 2101 ms fails", () => {
    const atThreshold = pairsWith(() => ({}), 300).map((pair) => ({
      ...pair,
      overhead_ms: 2100,
      sandbox: { ...pair.sandbox, durationMs: 3100 },
    }));
    const pass = computeShadowReport(atThreshold);
    expect(pass.overall.overhead_p90_ms).toBe(2100);
    expect(gate(pass, "overhead_p90")).toBe("pass");

    const justPast = pairsWith(() => ({}), 300).map((pair) => ({
      ...pair,
      overhead_ms: 2101,
      sandbox: { ...pair.sandbox, durationMs: 3101 },
    }));
    const fail = computeShadowReport(justPast);
    expect(fail.overall.overhead_p90_ms).toBe(2101);
    expect(gate(fail, "overhead_p90")).toBe("fail");
  });

  test("cache hit: exactly 0.99 passes, below fails", () => {
    const atThreshold = pairsWith((index) => ({ sandboxCacheHit: index < 297 }), 300);
    const pass = computeShadowReport(atThreshold);
    expect(pass.overall.cache_hit_share).toBe(0.99);
    expect(gate(pass, "cache_hit")).toBe("pass");

    const justPast = pairsWith((index) => ({ sandboxCacheHit: index < 296 }), 300);
    const fail = computeShadowReport(justPast);
    expect(gate(fail, "cache_hit")).toBe("fail");
  });

  test("new ran:false: exactly 0.02 passes, below-max+1 fails", () => {
    const atThreshold = pairsWith(
      (index) =>
        index < 6 ? { sandboxOutcome: "not_run", sandboxRc: null, sandboxDurationMs: null } : {},
      300,
    );
    const pass = computeShadowReport(atThreshold);
    expect(pass.overall.new_not_run_share).toBe(6 / 300);
    expect(gate(pass, "new_not_run")).toBe("pass");

    const justPast = pairsWith(
      (index) =>
        index < 7 ? { sandboxOutcome: "not_run", sandboxRc: null, sandboxDurationMs: null } : {},
      300,
    );
    const fail = computeShadowReport(justPast);
    expect(fail.overall.new_not_run_share).toBeCloseTo(7 / 300);
    expect(gate(fail, "new_not_run")).toBe("fail");
  });

  test("rc 133: zero passes, one fails", () => {
    const clean = allPassingPairs(300);
    expect(gate(computeShadowReport(clean), "rc133")).toBe("pass");

    const with133 = clean.map((pair, index) =>
      index === 0
        ? { ...pair, sandbox: { ...pair.sandbox, rc: 133, outcome: "fail" as const } }
        : pair,
    );
    const fail = computeShadowReport(with133);
    expect(fail.overall.rc133_count).toBe(1);
    expect(gate(fail, "rc133")).toBe("fail");
    expect(fail.status).toBe("fail");
  });

  test("thresholds are overridable", () => {
    const report = computeShadowReport(allPassingPairs(10), {
      thresholds: {
        minPairs: 5,
        overheadP50MaxMs: 50,
        overheadP90MaxMs: 50,
      },
    });
    expect(report.thresholds.minPairs).toBe(5);
    // overhead is 100 by default; relaxed threshold must fail, strict one already failed
    expect(report.thresholds.overheadP50MaxMs).toBe(50);
    expect(gate(report, "overhead_p50")).toBe("fail");
    expect(gate(report, "min_pairs")).toBe("pass");

    const relaxed = computeShadowReport(allPassingPairs(10), {
      thresholds: { minPairs: 5, overheadP50MaxMs: 200, overheadP90MaxMs: 200 },
    });
    expect(relaxed.status).toBe("pass");
  });
});

describe("evaluateGufoFile", () => {
  test("not available without a file", () => {
    const result = evaluateGufoFile(undefined, 1.1);
    expect(result.status).toBe("not_available");
    expect(result.decode_ratio).toBeNull();
  });

  test("not available for unreadable or invalid files", () => {
    expect(evaluateGufoFile(join(tempDir, "missing.json"), 1.1).status).toBe("not_available");
    const badPath = join(tempDir, "bad.json");
    writeFileSync(badPath, "not json{");
    expect(evaluateGufoFile(badPath, 1.1).status).toBe("not_available");
    const noRatioPath = join(tempDir, "noratio.json");
    writeFileSync(noRatioPath, JSON.stringify({ other: 1 }));
    expect(evaluateGufoFile(noRatioPath, 1.1).status).toBe("not_available");
  });

  test("pass at 1.1 and fail past it, with custom ratio max", () => {
    const passPath = join(tempDir, "gufo-pass.json");
    writeFileSync(passPath, JSON.stringify({ decode_ratio: 1.1 }));
    expect(evaluateGufoFile(passPath, 1.1).status).toBe("pass");
    const failPath = join(tempDir, "gufo-fail.json");
    writeFileSync(failPath, JSON.stringify({ decode_ratio: 1.11 }));
    expect(evaluateGufoFile(failPath, 1.1).status).toBe("fail");
    expect(evaluateGufoFile(failPath, 2).status).toBe("pass");
  });

  test("computeShadowReport carries gufo into gates output shape", () => {
    const report = computeShadowReport(allPassingPairs(300));
    expect(report.gufo.status).toBe("not_available");
    const withGufo = computeShadowReport(allPassingPairs(300), {
      gufo: { status: "pass", decode_ratio: 1.02, ratio_max: 1.1, reason: null },
    });
    expect(withGufo.gufo.decode_ratio).toBe(1.02);
    expect(withGufo.status).toBe("pass");
  });
});

describe("parseShadowReportOverrides", () => {
  test("parses valid overrides and rejects invalid values", () => {
    const flags: Record<string, string> = {
      "--rc-agreement-min": "0.95",
      "--min-pairs": "10",
      "--rc133-max": "2",
    };
    const overrides = parseShadowReportOverrides("cmd", (flag) => flags[flag]);
    expect(overrides.rcAgreementMin).toBe(0.95);
    expect(overrides.minPairs).toBe(10);
    expect(overrides.rc133Max).toBe(2);

    expect(() =>
      parseShadowReportOverrides("cmd", (flag) => (flag === "--min-pairs" ? "0" : undefined)),
    ).toThrow();
    expect(() =>
      parseShadowReportOverrides("cmd", (flag) =>
        flag === "--rc-agreement-min" ? "1.5" : undefined,
      ),
    ).toThrow();
    expect(() =>
      parseShadowReportOverrides("cmd", (flag) => (flag === "--cache-hit-min" ? "abc" : undefined)),
    ).toThrow();
  });
});

describe("runHeavyJobsShadowReport", () => {
  test("reports no shadow data when the table is absent", () => {
    const dbPath = join(tempDir, "db.sqlite");
    const db = new Database(dbPath);
    db.run("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    db.close();
    const lines: string[] = [];
    const report = runHeavyJobsShadowReport({ dbPath, print: (line) => lines.push(line) });
    expect(report.status).toBe("no_data");
    expect(lines.join("\n")).toContain("no shadow data");
  });

  test("reports no shadow data when the db file is missing", () => {
    const lines: string[] = [];
    const report = runHeavyJobsShadowReport({
      dbPath: join(tempDir, "absent.sqlite"),
      print: (line) => lines.push(line),
    });
    expect(report.status).toBe("no_data");
    expect(lines.join("\n")).toContain("no shadow data");
  });

  test("reads pairs from the database, honoring --since, and emits JSON", () => {
    const dbPath = join(tempDir, "db.sqlite");
    const db = new Database(dbPath);
    ensureShadowPairsTable(db);
    writeShadowPair(db, fixtureInput(0, { createdAt: "2026-09-01T00:00:00Z" }));
    writeShadowPair(db, fixtureInput(1, { createdAt: "2026-09-10T00:00:00Z" }));
    writeShadowPair(
      db,
      fixtureInput(2, { createdAt: "2026-09-14T00:00:00Z", sandboxCacheHit: false }),
    );
    db.close();

    const lines: string[] = [];
    const report = runHeavyJobsShadowReport({
      dbPath,
      sinceIso: "2026-09-05T00:00:00Z",
      json: true,
      print: (line) => lines.push(line),
    });
    expect(report.n).toBe(2);
    const parsed = JSON.parse(lines.join("\n")) as {
      status: string;
      n: number;
      overall: { n: number; rc_agreement: number | null };
      per_repo: { repo: string; n: number }[];
      gates: { gate: string }[];
      gufo: { status: string };
    };
    expect(parsed.n).toBe(2);
    expect(parsed.overall.n).toBe(2);
    expect(parsed.per_repo).toHaveLength(1);
    expect(parsed.gates.map((entry) => entry.gate)).toContain("min_pairs");
    expect(parsed.gufo.status).toBe("not_available");

    const humanLines: string[] = [];
    const humanReport = runHeavyJobsShadowReport({
      dbPath,
      print: (line) => humanLines.push(line),
    });
    expect(humanReport.status).toBe("insufficient");
    expect(humanLines.join("\n")).toContain("verdict: INSUFFICIENT");
    expect(humanLines.join("\n")).toContain("penumbra heavy-jobs shadow-report");
  });

  test("rejects a non-ISO --since value", () => {
    const dbPath = join(tempDir, "db.sqlite");
    const db = new Database(dbPath);
    ensureShadowPairsTable(db);
    db.close();
    expect(() =>
      runHeavyJobsShadowReport({ dbPath, sinceIso: "not-a-date", print: () => undefined }),
    ).toThrow(/ISO-8601/);
  });

  test("gufo json file feeds the report", () => {
    const dbPath = join(tempDir, "db.sqlite");
    const db = new Database(dbPath);
    ensureShadowPairsTable(db);
    db.close();
    const gufoPath = join(tempDir, "gufo.json");
    writeFileSync(gufoPath, JSON.stringify({ decode_ratio: 1.05 }));
    const report = runHeavyJobsShadowReport({
      dbPath,
      gufoJsonPath: gufoPath,
      print: () => undefined,
    });
    expect(report.gufo.status).toBe("pass");
    expect(report.gufo.decode_ratio).toBe(1.05);
  });
});

describe("formatShadowReport", () => {
  test("prints PASS lines per gate and mismatch detail", () => {
    const pairs = pairsWith(
      (index) =>
        index === 0
          ? {
              testhostRc: 0,
              sandboxRc: 1,
              testhostFailureSet: ["only-th"],
              sandboxFailureSet: ["only-sb"],
            }
          : {},
      3,
    );
    const report = computeShadowReport(pairs, { thresholds: { minPairs: pairs.length } });
    const text = formatShadowReport(report);
    expect(text).toContain("rc mismatches:");
    expect(text).toContain("testhost-only failures: only-th");
    expect(text).toContain("sandbox-only failures: only-sb");
    expect(text).toContain("gates:");
    expect(text).toContain("min_pairs:");
    expect(text).toContain("verdict:");
    expect(DEFAULT_SHADOW_REPORT_THRESHOLDS.rcAgreementMin).toBe(0.99);
  });
});

describe("reconciler shard pilot rows", () => {
  test("are dropped before any metric is computed", () => {
    const passing = allPassingPairs(300);
    const pilot = pairsWith(() => ({ sandboxRc: 1, sandboxOutcome: "fail" }), 5).map(
      (row, index) => ({
        ...row,
        pairId: `pilot-${String(index)}`,
        tag: "reconciler-shard-pilot:h1",
      }),
    );

    const withPilot = computeShadowReport([...passing, ...pilot]);
    const without = computeShadowReport(passing);

    expect(withPilot).toEqual(without);
    expect(withPilot.n).toBe(300);
    expect(gate(withPilot, "rc_agreement")).toBe("pass");
  });
});
