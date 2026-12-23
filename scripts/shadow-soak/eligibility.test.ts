import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { SoakAnnotation, SoakAnnotations } from "./annotations.js";

import { evaluateSoakEligibility, MIN_SOAK_WINDOW_MS } from "./eligibility.js";

const HERE = import.meta.dir;
const SCRIPT = join(HERE, "eligibility.ts");
const SINCE = "2026-01-05T00:00:00Z";
const SEVEN_DAYS_LATER = "2026-01-12T00:00:00Z";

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

function mismatches(count: number, explained = false): SoakAnnotation[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "mismatch" as const,
    leaseId: `lease-${String(index)}`,
    at: "2026-01-06T00:00:00Z",
    host: { exitStatus: 0, resultDigest: "a".repeat(64) },
    shadow: { exitStatus: 1, resultDigest: "a".repeat(64) },
    explained,
    ...(explained ? { explanation: "known nondeterministic test" } : {}),
  }));
}

function soak(overrides: Partial<SoakAnnotations> = {}): SoakAnnotations {
  return {
    since: SINCE,
    until: SEVEN_DAYS_LATER,
    shadowLeases: 1000,
    annotations: [],
    ...overrides,
  };
}

const retirement = (explained: boolean): SoakAnnotation => ({
  type: "retirement",
  leaseId: "lease-r",
  at: "2026-01-07T00:00:00Z",
  reason: "slot reset failed",
  explained,
  ...(explained ? { explanation: "planned node restart" } : {}),
});

const containmentFailure: SoakAnnotation = {
  type: "containment_failure",
  leaseId: "lease-c",
  at: "2026-01-08T00:00:00Z",
  detail: "fork-bomb workload exhausted the host pid limit",
};

describe("soak window criterion", () => {
  test("exactly seven days passes", () => {
    const result = evaluateSoakEligibility(soak());
    expect(result.windowMs).toBe(MIN_SOAK_WINDOW_MS);
    expect(result.criteria.soakWindow).toBe("pass");
    expect(result.eligible).toBe(true);
  });

  test("one millisecond short of seven days fails", () => {
    const result = evaluateSoakEligibility(soak({ until: "2026-01-11T23:59:59.999Z" }));
    expect(result.criteria.soakWindow).toBe("fail");
    expect(result.eligible).toBe(false);
  });
});

describe("containment criterion", () => {
  test("zero containment failures passes", () => {
    expect(evaluateSoakEligibility(soak()).criteria.containmentFailures).toBe("pass");
  });

  test("one containment failure fails", () => {
    const result = evaluateSoakEligibility(soak({ annotations: [containmentFailure] }));
    expect(result.criteria.containmentFailures).toBe("fail");
    expect(result.eligible).toBe(false);
  });
});

describe("lease retirement criterion", () => {
  test("an explained retirement passes", () => {
    const result = evaluateSoakEligibility(soak({ annotations: [retirement(true)] }));
    expect(result.criteria.unexplainedRetirements).toBe("pass");
    expect(result.eligible).toBe(true);
  });

  test("one unexplained retirement fails", () => {
    const result = evaluateSoakEligibility(soak({ annotations: [retirement(false)] }));
    expect(result.unexplainedRetirements).toBe(1);
    expect(result.criteria.unexplainedRetirements).toBe("fail");
    expect(result.eligible).toBe(false);
  });
});

describe("host match criterion", () => {
  test("exactly 99% of shadow leases matching passes", () => {
    const result = evaluateSoakEligibility(soak({ annotations: mismatches(10) }));
    expect(result.matched).toBe(990);
    expect(result.criteria.hostMatch).toBe("pass");
    expect(result.eligible).toBe(true);
  });

  test("one mismatch past 99% fails", () => {
    const result = evaluateSoakEligibility(soak({ annotations: mismatches(11) }));
    expect(result.matched).toBe(989);
    expect(result.criteria.hostMatch).toBe("fail");
    expect(result.eligible).toBe(false);
  });

  test("explained mismatches still count as not matching", () => {
    const result = evaluateSoakEligibility(soak({ annotations: mismatches(11, true) }));
    expect(result.unexplainedMismatches).toBe(0);
    expect(result.criteria.hostMatch).toBe("fail");
  });

  test("a soak that compared no shadow leases fails", () => {
    const result = evaluateSoakEligibility(soak({ shadowLeases: 0 }));
    expect(result.criteria.hostMatch).toBe("fail");
    expect(result.eligible).toBe(false);
  });
});

describe("eligibility script on the checked-in fixtures", () => {
  test("an eligible soak prints exactly the expected report and exits 0", async () => {
    const result = runScript(["--annotations", fixture("annotations-eligible.jsonl")]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(await Bun.file(fixture("eligibility-eligible.expected.txt")).text());
    expect(result.exitCode).toBe(0);
  });

  test("an ineligible soak prints exactly the expected report and exits 1", async () => {
    const result = runScript(["--annotations", fixture("annotations-not-eligible.jsonl")]);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      await Bun.file(fixture("eligibility-not-eligible.expected.txt")).text(),
    );
    expect(result.exitCode).toBe(1);
  });

  test("--json reports the criteria as structured data", () => {
    const result = runScript([
      "--annotations",
      fixture("annotations-not-eligible.jsonl"),
      "--json",
    ]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      eligible: false,
      failed: 3,
      criteria: {
        soakWindow: "fail",
        containmentFailures: "fail",
        unexplainedRetirements: "fail",
        hostMatch: "pass",
      },
    });
  });

  test("an unusable file or missing flag exits 2", () => {
    const wrongFormat = runScript(["--annotations", fixture("baseline-thresholds.json")]);
    expect(wrongFormat.exitCode).toBe(2);
    expect(wrongFormat.stderr).toContain("line 1:");
    const noFlag = runScript([]);
    expect(noFlag.exitCode).toBe(2);
    expect(noFlag.stderr).toContain("--annotations is required");
  });
});
