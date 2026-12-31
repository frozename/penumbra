import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  type BaselineThresholds,
  compareBaselines,
  type ResultSet,
  type WorkloadResult,
} from "./baseline-compare.js";

const HERE = import.meta.dir;
const SCRIPT = join(HERE, "baseline-compare.ts");

function fixture(name: string): string {
  return join(HERE, "fixtures", name);
}

function runScript(args: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync({
    cmd: [process.execPath, SCRIPT, ...args],
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function fixtureArgs(during: string): string[] {
  return [
    "--before",
    fixture("baseline-before.json"),
    "--during",
    fixture(during),
    "--thresholds",
    fixture("baseline-thresholds.json"),
  ];
}

const THRESHOLDS: BaselineThresholds = {
  schemaVersion: 1,
  latencyP50MaxIncreasePct: 10,
  latencyP90MaxIncreasePct: 15,
  throughputMaxDecreasePct: 10,
  errorRateMaxIncreasePoints: 0.5,
};

const BASE: WorkloadResult = {
  workload: "check-standard/test",
  runs: 400,
  errors: 2,
  windowSeconds: 3600,
  latencyP50Ms: 1200,
  latencyP90Ms: 2100,
};

function resultSet(label: string, workload: WorkloadResult): ResultSet {
  return { schemaVersion: 1, label, workloads: [workload] };
}

function statuses(during: Partial<WorkloadResult>, thresholds = THRESHOLDS): string[] {
  const report = compareBaselines(
    resultSet("before", BASE),
    resultSet("during", { ...BASE, ...during }),
    thresholds,
  );
  return report.workloads.flatMap((workload) =>
    workload.metrics.map((metric) => `${metric.metric}:${metric.status}`),
  );
}

describe("baseline comparison script on the checked-in fixture", () => {
  test("prints exactly the expected report and exits 0 when every metric is within threshold", async () => {
    const result = runScript(fixtureArgs("baseline-during-pass.json"));
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(await Bun.file(fixture("baseline-pass.expected.txt")).text());
    expect(result.exitCode).toBe(0);
  });

  test("prints exactly the expected report and exits 1 when a metric is outside its threshold", async () => {
    const result = runScript(fixtureArgs("baseline-during-fail.json"));
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(await Bun.file(fixture("baseline-fail.expected.txt")).text());
    expect(result.exitCode).toBe(1);
  });

  test("--json prints the same verdict as structured data", () => {
    const result = runScript([...fixtureArgs("baseline-during-fail.json"), "--json"]);
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as {
      status: string;
      outside: number;
      workloads: { workload: string; metrics: { metric: string; delta: number }[] }[];
    };
    expect(report.status).toBe("fail");
    expect(report.outside).toBe(2);
    expect(report.workloads.map((workload) => workload.workload)).toEqual([
      "check-standard/lint",
      "check-standard/test",
    ]);
    expect(report.workloads[1]?.metrics[0]).toMatchObject({
      metric: "latency_p50_ms",
      delta: 10.09,
    });
  });
});

describe("baseline comparison usage errors exit 2", () => {
  test("a missing flag", () => {
    const result = runScript(["--before", fixture("baseline-before.json")]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--during is required");
  });

  test("an unknown or repeated flag", () => {
    expect(runScript([...fixtureArgs("baseline-during-pass.json"), "--verbose"]).exitCode).toBe(2);
    const repeated = runScript([
      ...fixtureArgs("baseline-during-pass.json"),
      "--before",
      fixture("baseline-before.json"),
    ]);
    expect(repeated.exitCode).toBe(2);
    expect(repeated.stderr).toContain("--before given more than once");
  });

  test("an unreadable or malformed input file", () => {
    const missing = runScript([
      "--before",
      fixture("does-not-exist.json"),
      "--during",
      fixture("baseline-during-pass.json"),
      "--thresholds",
      fixture("baseline-thresholds.json"),
    ]);
    expect(missing.exitCode).toBe(2);
    const wrongShape = runScript([
      "--before",
      fixture("baseline-thresholds.json"),
      "--during",
      fixture("baseline-during-pass.json"),
      "--thresholds",
      fixture("baseline-thresholds.json"),
    ]);
    expect(wrongShape.exitCode).toBe(2);
    expect(wrongShape.stderr).toContain("before:");
  });
});

describe("compareBaselines thresholds", () => {
  test("latency passes at its limit and fails one millisecond past it", () => {
    expect(statuses({ latencyP50Ms: 1320 })).toContain("latency_p50_ms:pass");
    expect(statuses({ latencyP50Ms: 1321 })).toContain("latency_p50_ms:fail");
    expect(statuses({ latencyP90Ms: 2415 })).toContain("latency_p90_ms:pass");
    expect(statuses({ latencyP90Ms: 2416 })).toContain("latency_p90_ms:fail");
  });

  test("throughput passes at its limit and fails one run short of it", () => {
    expect(statuses({ runs: 360, errors: 0 })).toContain("throughput_per_hour:pass");
    expect(statuses({ runs: 359, errors: 0 })).toContain("throughput_per_hour:fail");
    expect(statuses({ runs: 720, windowSeconds: 7200, errors: 0 })).toContain(
      "throughput_per_hour:pass",
    );
  });

  test("error rate passes at its limit and fails one error past it", () => {
    expect(statuses({ errors: 4 })).toContain("error_rate_pct:pass");
    expect(statuses({ errors: 5 })).toContain("error_rate_pct:fail");
  });

  test("fractional thresholds are compared exactly", () => {
    const tight = { ...THRESHOLDS, latencyP50MaxIncreasePct: 0.25 };
    expect(statuses({ latencyP50Ms: 1203 }, tight)).toContain("latency_p50_ms:pass");
    expect(statuses({ latencyP50Ms: 1204 }, tight)).toContain("latency_p50_ms:fail");
  });

  test("improvements always pass", () => {
    expect(
      statuses({ latencyP50Ms: 600, latencyP90Ms: 1000, runs: 800, errors: 0 }).every((entry) =>
        entry.endsWith(":pass"),
      ),
    ).toBe(true);
  });

  test("rejects result sets whose workloads differ", () => {
    expect(() =>
      compareBaselines(
        resultSet("before", BASE),
        resultSet("during", { ...BASE, workload: "check-standard/lint" }),
        THRESHOLDS,
      ),
    ).toThrow(
      "workload sets differ: missing during the soak: check-standard/test; missing before the cutover: check-standard/lint",
    );
  });
});
