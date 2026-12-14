import {
  ensureShadowPairsTable,
  type ShadowPairRecord,
  type ShadowPairSideRecord,
  writeShadowPair,
} from "@penumbra/core/db/shadow-pairs";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeStrictShadowReport } from "@src/commands/heavy-jobs-shadow-report-strict.js";
import { computeShadowReport } from "@src/commands/heavy-jobs-shadow-report.js";

const since = "2026-09-14T00:00:00Z";
const until = "2026-09-14T01:00:00.000Z";
const middle = "2026-09-14T00:30:00Z";
const baseline = { workload: "test", model: "fixture", slots: 2, tps: 100 };
const evidence = {
  since: "2026-09-14T00:00:00.000Z",
  until: "2026-09-14T01:00:00Z",
  complete: true,
  baseline: [baseline],
  measured: [baseline],
};
const opts = { since, until, repos: ["alpha"], decodeEvidence: evidence };

const ran: ShadowPairSideRecord = {
  rc: 0,
  outcome: "pass",
  durationMs: 3000,
  cacheHit: true,
  failureSet: [],
  resultCounts: {},
  deferReason: null,
  skipReason: null,
  outputTruncated: false,
};
const skipped: ShadowPairSideRecord = {
  ...ran,
  outcome: "not_run",
  rc: null,
  skipReason: "capacity",
};

function pair(index: number, overrides: Partial<ShadowPairRecord> = {}): ShadowPairRecord {
  return {
    pairId: `pair-${String(index).padStart(5, "0")}`,
    repo: "alpha",
    createdAt: middle,
    class: "test",
    tag: "fixture",
    testhost: ran,
    sandbox: ran,
    overhead_ms: 0,
    ...overrides,
  };
}

function pairs(
  count: number,
  create: (index: number) => ShadowPairRecord = pair,
): ShadowPairRecord[] {
  return Array.from({ length: count }, (_, index) => create(index));
}

type Report = ReturnType<typeof computeStrictShadowReport>;

function repoResult(report: Report, name = "alpha"): Report["per_repo"][number] {
  const repo = report.per_repo.find((entry) => entry.repo === name);
  if (repo === undefined) throw new Error(`Missing result for ${name}`);
  return repo;
}

function gate(report: Report, name: string): Report["per_repo"][number]["gates"][number] {
  const result = repoResult(report).gates.find((entry) => entry.gate === name);
  if (result === undefined) throw new Error(`Missing gate ${name}`);
  return result;
}

// Kills: counting all selected rows as comparable, or pooling across the allowlist.
test("requires 300 comparable rows from each requested repo", () => {
  const skippedRows = pairs(300, (i) =>
    i === 0 ? pair(i) : pair(i, { testhost: skipped, sandbox: skipped, overhead_ms: null }),
  );
  expect(computeShadowReport(skippedRows).status).toBe("pass");
  const mostlySkipped = computeStrictShadowReport(skippedRows, opts);
  expect(mostlySkipped.status).toBe("insufficient");
  expect(gate(mostlySkipped, "min_pairs")).toMatchObject({ value: 1, status: "fail" });
  expect(repoResult(mostlySkipped)).toMatchObject({
    n: 300,
    testhost_ran: 1,
    new_not_run_count: 0,
  });

  const pooledRows = [...pairs(299), pair(299, { repo: "beta", sandbox: { ...ran, rc: 1 } })];
  expect(computeShadowReport(pooledRows).status).toBe("pass");
  const pooled = computeStrictShadowReport(pooledRows, {
    ...opts,
    repos: ["alpha", "beta", "absent"],
  });
  expect(pooled.status).not.toBe("pass");
  expect(repoResult(pooled, "alpha")).toMatchObject({
    comparable_pairs: 299,
    status: "insufficient",
  });
  expect(repoResult(pooled, "beta")).toMatchObject({
    comparable_pairs: 1,
    rc_agreement: 0,
    status: "fail",
  });
  expect(repoResult(pooled, "absent")).toMatchObject({
    comparable_pairs: 0,
    status: "insufficient",
  });
});

// Kills: requiring success outcomes, including unlisted repos, and clamping negative overhead.
test("accepts independently passing repos and includes timeouts and signed paired overhead", () => {
  const timeout = { ...ran, rc: 124, outcome: "timeout" } as const;
  const timeoutPair = { testhost: timeout, sandbox: { ...timeout, durationMs: 2750 } };
  const result = computeStrictShadowReport(
    [
      ...pairs(300, (i) => pair(i, timeoutPair)),
      ...pairs(300, (i) => pair(i + 300, { ...timeoutPair, repo: "beta" })),
      pair(600, { repo: "unlisted", sandbox: { ...ran, rc: 133, cacheHit: null } }),
    ],
    { ...opts, repos: ["alpha", "beta"] },
  );
  expect(result.status).toBe("pass");
  expect(result.per_repo.map((entry) => entry.repo)).toEqual(["alpha", "beta"]);
  for (const repo of result.per_repo) {
    expect(repo).toMatchObject({
      status: "pass",
      comparable_pairs: 300,
      rc_agreement: 1,
      overhead_p50_ms: -250,
      overhead_p90_ms: -250,
      cache_hit_share: 1,
      rc133_count: 0,
    });
  }
});

// Kills: null equals null, noninteger RCs counting as runs, and silently dropping an unmatched ran side.
test.each([null, 1.5])("blocks a ran side with invalid RC %s even with 300 comparables", (rc) => {
  for (const extra of [
    pair(300, { testhost: { ...ran, rc }, sandbox: { ...ran, rc } }),
    pair(300, { testhost: { ...ran, rc }, sandbox: skipped }),
    pair(300, { testhost: skipped, sandbox: { ...ran, rc } }),
  ]) {
    const result = computeStrictShadowReport([...pairs(300), extra], opts);
    expect(result.status).toBe("insufficient");
    expect(repoResult(result)).toMatchObject({
      comparable_pairs: 300,
      overhead_count: 300,
      cache_hit_known: 300,
    });
    const agreement = gate(result, "rc_agreement");
    expect(agreement.status).toBe("not_available");
    expect(agreement.reason).toContain("return code");
  }
});

// Kills: treating omitted/invalid duration or cache as complete evidence and unknown cache as a hit.
test.each([
  ["overhead_p50", { ...ran, durationMs: null }, { overhead_count: 299 }],
  ["overhead_p90", { ...ran, durationMs: -1 }, { overhead_count: 299 }],
  ["overhead_p50", { ...ran, durationMs: Number.POSITIVE_INFINITY }, { overhead_count: 299 }],
  ["cache_hit", { ...ran, cacheHit: null }, { cache_hit_known: 299, cache_hit_share: 299 / 300 }],
] as const)("blocks incomplete %s evidence", (name, sandbox, counts) => {
  const result = computeStrictShadowReport([...pairs(299), pair(299, { sandbox })], opts);
  expect(result.status).toBe("insufficient");
  expect(repoResult(result)).toMatchObject({ comparable_pairs: 300, ...counts });
  expect(gate(result, name).status).toBe("not_available");
  expect(gate(result, name).reason).toMatch(/missing or invalid/u);
});

// Kills: null outcomes being treated as ordinary skips that can pass below the skip cap.
test("blocks unknown outcomes but counts recorded skips and deferrals", () => {
  const unknown = pair(300, { sandbox: { ...ran, rc: null, outcome: null } });
  const deferred = pair(301, { sandbox: { ...skipped, skipReason: null, deferReason: "busy" } });
  const result = computeStrictShadowReport(
    [...pairs(300), unknown, deferred, pair(302, { sandbox: skipped })],
    opts,
  );
  expect(result.status).toBe("insufficient");
  expect(repoResult(result)).toMatchObject({
    testhost_ran: 303,
    new_not_run_count: 3,
    comparable_pairs: 300,
    cache_hit_known: 300,
  });
  const newNotRun = gate(result, "new_not_run");
  expect(newNotRun.status).toBe("not_available");
  expect(newNotRun.reason).toContain("outcome");
});

// Kills: strict inequality at fixed minima and computing cache share on a different population.
test.each([
  ["rc_agreement", (i: number): ShadowPairSideRecord => ({ ...ran, rc: i < 4 ? 1 : 0 })],
  ["cache_hit", (i: number): ShadowPairSideRecord => ({ ...ran, cacheHit: i >= 4 })],
] as const)("enforces inclusive 99%% on %s", (name, sandboxFor) => {
  const at = computeStrictShadowReport(
    pairs(300, (i) => pair(i, { sandbox: sandboxFor(i + 1) })),
    opts,
  );
  const below = computeStrictShadowReport(
    pairs(300, (i) => pair(i, { sandbox: sandboxFor(i) })),
    opts,
  );
  expect(at.status).toBe("pass");
  expect(gate(at, name)).toMatchObject({ value: 0.99, status: "pass" });
  expect(below.status).toBe("fail");
  expect(gate(below, name)).toMatchObject({ value: 296 / 300, status: "fail" });
});

// Kills: percentile interpolation, unpaired timing, and strict inequality at the latency caps.
test("enforces nearest-rank p50 and p90 at and above the bounds", () => {
  function reportWithLatency(p50: number, p90: number): Report {
    return computeStrictShadowReport(
      pairs(300, (i) => {
        const overhead = i < 149 ? -20 : i === 149 ? p50 : i < 270 ? p90 : 8000;
        const durationMs = i % 2 === 0 ? 8000 : 1000;
        return pair(i, {
          testhost: { ...ran, durationMs },
          sandbox: { ...ran, durationMs: durationMs + overhead },
        });
      }),
      opts,
    );
  }
  expect(reportWithLatency(1000, 2100).status).toBe("pass");
  expect(gate(reportWithLatency(1001, 2100), "overhead_p50")).toMatchObject({
    value: 1001,
    status: "fail",
  });
  expect(gate(reportWithLatency(1000, 2101), "overhead_p90")).toMatchObject({
    value: 2101,
    status: "fail",
  });
});

// Kills: using comparables as the new-not-run denominator or missing RC 133 outside comparables.
test("enforces 2% of testhost-ran rows and rejects RC 133 on either side", () => {
  const report = (skips: number): Report =>
    computeStrictShadowReport(
      [
        ...pairs(350, (i) => pair(i, { sandbox: i < skips ? skipped : ran })),
        pair(350, { testhost: skipped, sandbox: skipped }),
      ],
      opts,
    );
  expect(report(7).status).toBe("pass");
  expect(gate(report(7), "new_not_run")).toMatchObject({ value: 0.02, status: "pass" });
  expect(report(8).status).toBe("fail");
  expect(gate(report(8), "new_not_run")).toMatchObject({ value: 8 / 350, status: "fail" });

  const rc133 = { ...ran, rc: 133 };
  for (const extra of [
    pair(300, { testhost: rc133, sandbox: skipped }),
    pair(300, { testhost: skipped, sandbox: rc133 }),
  ]) {
    const with133 = computeStrictShadowReport([...pairs(300), extra], opts);
    expect(with133.status).toBe("fail");
    expect(gate(with133, "rc133")).toMatchObject({ value: 1, status: "fail" });
  }
});

// Kills: bypassing missing/failed Gufo evidence or checking only the upper bound or one group.
test.each([
  [90, "pass"],
  [110, "pass"],
  [89.999, "fail"],
  [110.001, "fail"],
] as const)(
  "requires every decode group to meet both inclusive bounds at %s TPS",
  (tps, status) => {
    const other = { ...baseline, workload: "typecheck", model: "other", slots: 3 };
    const result = computeStrictShadowReport(pairs(300), {
      ...opts,
      decodeEvidence: {
        ...evidence,
        baseline: [baseline, other],
        measured: [{ ...other, tps }, baseline],
      },
    });
    expect(result.status).toBe(status);
    expect(result.gufo).toMatchObject({
      status,
      groups: [
        { decode_ratio: 1, status: "pass" },
        { decode_ratio: tps / 100, status },
      ],
    });
  },
);

test.each([
  ["absent", undefined],
  ["legacy scalar", 1],
  ["legacy object", { decode_ratio: 1 }],
  ["unattested", { ...evidence, complete: false }],
  ["wrong window", { ...evidence, until: "2026-09-14T01:00:00.0001Z" }],
  ["empty", { ...evidence, baseline: [], measured: [] }],
  ["duplicate measured", { ...evidence, measured: [baseline, baseline] }],
  ["duplicate baseline", { ...evidence, baseline: [baseline, baseline] }],
  ["different slots", { ...evidence, measured: [{ ...baseline, slots: 3 }] }],
  ["different model", { ...evidence, measured: [{ ...baseline, model: "other" }] }],
  ["different workload", { ...evidence, measured: [{ ...baseline, workload: "other" }] }],
  ["partial", { ...evidence, baseline: [baseline, { ...baseline, slots: 4 }] }],
  ["blank identity", { ...evidence, measured: [{ ...baseline, workload: " " }] }],
  ["zero baseline", { ...evidence, baseline: [{ ...baseline, tps: 0 }] }],
  ["negative measurement", { ...evidence, measured: [{ ...baseline, tps: -1 }] }],
  [
    "non-finite measurement",
    { ...evidence, measured: [{ ...baseline, tps: Number.POSITIVE_INFINITY }] },
  ],
  ["invalid slots", { ...evidence, measured: [{ ...baseline, slots: 0 }] }],
  ["fractional slots", { ...evidence, measured: [{ ...baseline, slots: 1.5 }] }],
] as const)("blocks %s decode evidence", (_label, decodeEvidence) => {
  // Kills: accepting guessed, partial, duplicate, unmatched or invalid decode measurements.
  const result = computeStrictShadowReport(pairs(300), { ...opts, decodeEvidence });
  expect(result.status).toBe("insufficient");
  expect(result.gufo.status).toBe("not_available");
  expect(result.gufo.reason?.length).toBeGreaterThan(0);
});

let root: string;
let gufoPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "penumbra-strict-shadow-"));
  gufoPath = join(root, "decode.json");
  writeFileSync(gufoPath, JSON.stringify(evidence));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function seed(rows: readonly ShadowPairRecord[]): void {
  const db = new Database(join(root, "db.sqlite"));
  try {
    ensureShadowPairsTable(db);
    db.transaction(() => {
      for (const row of rows) writeShadowPair(db, row);
    })();
  } finally {
    db.close();
  }
}

function cliArgs(repos = ["alpha"]): string[] {
  return [
    "--strict",
    ...repos.flatMap((repo) => ["--repo", repo]),
    "--since",
    since,
    "--until",
    until,
    "--gufo-json",
    gufoPath,
    "--json",
  ];
}

async function invoke(args = cliArgs()): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../../bin/penumbra.ts"),
      "heavy-jobs",
      "shadow-report",
      ...args,
    ],
    {
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, PENUMBRA_STORAGE_ROOT: root },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

function parseReport(stdout: string): Report {
  return JSON.parse(stdout) as Report;
}

// Kills: binary floating-point boundary checks and displaying a rounded passing boundary for a failure.
test.each([
  [9.27, "pass", 0.9],
  [11.33, "pass", 1.1],
  [9.269999999999998, "fail", 9.269999999999998 / 10.3],
  [11.330000000000002, "fail", null],
] as const)("strict subprocess compares decimal boundary at %s TPS", async (tps, status, ratio) => {
  seed(pairs(300));
  writeFileSync(
    gufoPath,
    JSON.stringify({
      ...evidence,
      baseline: [{ ...baseline, tps: 10.3 }],
      measured: [{ ...baseline, tps }],
    }),
  );
  const result = await invoke();
  expect(result.code).toBe(status === "pass" ? 0 : 1);
  expect(parseReport(result.stdout)).toMatchObject({
    status,
    gufo: { status, groups: [{ status, decode_ratio: ratio }] },
  });
});

// Kills: ignoring decimal exponents, overflowing cross-products, or underflowing tiny TPS.
test.each([
  [1e-300, 9e-301, "pass"],
  [1e-300, 8.999999999999999e-301, "fail"],
  [1e300, 1.1e300, "pass"],
  [1e300, 1.1000000000000002e300, "fail"],
  [5e-324, 1e-323, "fail"],
] as const)("compares scientific TPS values %s and %s exactly", (reference, observed, status) => {
  const result = computeStrictShadowReport(pairs(300), {
    ...opts,
    decodeEvidence: {
      ...evidence,
      baseline: [{ ...baseline, tps: reference }],
      measured: [{ ...baseline, tps: observed }],
    },
  });
  expect(result.gufo.status).toBe(status);
  expect(result.status).toBe(status);
});

// Kills: dropping mismatch annotations or failing a passing strict invocation.
test("strict subprocess reports PASS and preserves mismatch annotations in both formats", async () => {
  seed([
    ...pairs(299),
    pair(299, {
      testhost: { ...ran, failureSet: ["shared", "primary"] },
      sandbox: { ...ran, rc: 1, failureSet: ["shared", "secondary"] },
    }),
    ...pairs(300, (i) => pair(i + 300, { repo: "beta" })),
  ]);
  const passing = await invoke(cliArgs(["alpha", "beta"]));
  expect(passing.code).toBe(0);
  const report = parseReport(passing.stdout);
  expect(report).toMatchObject({ mode: "strict", status: "pass", since, until });
  expect(report.per_repo).toHaveLength(2);
  expect(repoResult(report).rc_mismatches).toEqual([
    {
      pair_id: "pair-00299",
      repo: "alpha",
      class: "test",
      created_at: middle,
      testhost_rc: 0,
      sandbox_rc: 1,
      testhost_only_failures: ["primary"],
      sandbox_only_failures: ["secondary"],
    },
  ]);

  const human = await invoke(cliArgs().filter((arg) => arg !== "--json"));
  expect(human.code).toBe(0);
  for (const part of [
    "strict verdict: PASS",
    "pair-00299",
    "testhost-only failures: primary",
    "sandbox-only failures: secondary",
    "decode_ratio",
  ]) {
    expect(human.stdout).toContain(part);
  }
  expect(human.stdout).toContain("299/300");
});

// Kills: silently omitting an allowlisted repo with no observed rows.
test("strict subprocess fails when an allowlisted repo is missing", async () => {
  seed(pairs(300));
  const result = await invoke(cliArgs(["alpha", "missing"]));
  expect(result.code).toBe(1);
  expect(repoResult(parseReport(result.stdout), "missing").status).toBe("insufficient");
});

// Kills: returning success for unreadable, malformed, legacy or failing decode evidence.
test.each([
  ["missing file", null, "not_available"],
  ["legacy ratio", "1", "not_available"],
  ["malformed JSON", "{", "not_available"],
  ["failed cohort", JSON.stringify({ ...evidence, measured: [{ ...baseline, tps: 111 }] }), "fail"],
] as const)("strict subprocess rejects %s decode evidence", async (label, content, status) => {
  seed(pairs(300));
  if (content === null) rmSync(gufoPath);
  else writeFileSync(gufoPath, content);
  const result = await invoke();
  expect(result.code).toBe(1);
  const { gufo } = parseReport(result.stdout);
  expect(gufo.status).toBe(status);
  if (label === "missing file") expect(gufo.reason).toContain("read");
});

// Kills: reusing the diagnostic LIMIT, losing tied rows, lexicographic UTC bounds, or ignoring RC 133 on an older row.
test("strict subprocess reads an uncapped half-open window with deterministic ties", async () => {
  const earliest = pair(0, { createdAt: "2026-09-14T00:00:00.000Z", sandbox: { ...ran, rc: 133 } });
  seed([
    earliest,
    ...pairs(1001, (i) => pair(i + 1)),
    pair(1002, { createdAt: "2026-09-14T01:00:00Z", sandbox: skipped }),
    pair(1003, { createdAt: "2026-09-14T01:00:00.000Z", sandbox: skipped }),
    pair(1004, { createdAt: "2026-09-13T23:59:59.9999Z", sandbox: skipped }),
    pair(1005, { createdAt: "2026-09-14T00:59:59.9999Z" }),
    pair(1006, { repo: "unlisted", sandbox: { ...ran, rc: 133 } }),
  ]);
  const result = await invoke();
  expect(result.code).toBe(1);
  const report = parseReport(result.stdout);
  expect(repoResult(report)).toMatchObject({
    n: 1003,
    comparable_pairs: 1003,
    new_not_run_count: 0,
    rc133_count: 1,
  });
  expect(repoResult(report).rc_mismatches.map((entry) => entry.pair_id)).toEqual([earliest.pairId]);

  const diagnostic = await invoke(["--json"]);
  expect(diagnostic.code).toBe(0);
  expect(JSON.parse(diagnostic.stdout)).toMatchObject({ n: 1000, status: "pass" });
});

// Kills: using the diagnostic CLI exit status for small or pooled strict populations.
test("strict subprocess blocks skipped and pooled false passes", async () => {
  seed([
    ...pairs(299),
    pair(299, { repo: "beta", sandbox: { ...ran, rc: 1 } }),
    ...pairs(300, (i) =>
      pair(
        i + 300,
        i === 0 ? { repo: "skip" } : { repo: "skip", testhost: skipped, sandbox: skipped },
      ),
    ),
  ]);
  const skippedReport = await invoke(cliArgs(["skip"]));
  expect(skippedReport.code).toBe(1);
  expect(repoResult(parseReport(skippedReport.stdout), "skip").comparable_pairs).toBe(1);
  const pooled = await invoke(cliArgs(["alpha", "beta"]));
  expect(pooled.code).toBe(1);
  expect(repoResult(parseReport(pooled.stdout), "beta").rc_agreement).toBe(0);
});

// Kills: forgiving parsing, unknown threshold overrides, and silently falling back to diagnostics.
test.each([
  ["missing allowlist", ["--strict", "--since", since, "--until", until, "--gufo-json", "file"]],
  ["missing evidence option", ["--strict", "--repo", "alpha", "--since", since, "--until", until]],
  ["missing upper bound", ["--strict", "--repo", "alpha", "--since", since, "--gufo-json", "file"]],
  ["ambiguous strict marker", ["--strict=true"]],
  [
    "missing strict marker",
    ["--repo", "alpha", "--since", since, "--until", until, "--gufo-json", "file"],
  ],
  ...[
    ["--repo"],
    ["--repo", "alpha"],
    ["--repo", " "],
    ["--strict"],
    ["--json"],
    ["--since", since],
    ["--until", until],
    ["--gufo-json", "file"],
    ["--unknown"],
    ["--min-pairs", "1"],
    ["--rc-agreement-min", "0"],
    ["--overhead-p50-max-ms", "5000"],
    ["--overhead-p90-max-ms", "5000"],
    ["--cache-hit-min", "0"],
    ["--new-not-run-max", "1"],
    ["--rc133-max", "1"],
    ["--gufo-ratio-max", "2"],
    ["--"],
  ].map((extra) => [`extra ${extra.join(" ")}`, extra] as const),
] as const)("strict subprocess rejects %s", async (label, args) => {
  const result = await invoke(label.startsWith("extra ") ? [...cliArgs(), ...args] : [...args]);
  expect(result).toMatchObject({ code: 2, stdout: "" });
  expect(result.stderr).toContain("usage:");
});

// Kills: accepting Date.parse normalization, offsets, reversed or empty windows.
test.each([
  ["2026-02-30T00:00:00Z", until],
  ["2026-09-14T00:00:00+00:00", until],
  ["2026-09-14T00:00:00", until],
  [until, since],
  [since, "2026-09-14T00:00:00.000Z"],
] as const)("strict subprocess rejects the invalid window %s / %s", async (start, end) => {
  const result = await invoke([
    "--strict",
    "--repo",
    "alpha",
    "--since",
    start,
    "--until",
    end,
    "--gufo-json",
    gufoPath,
  ]);
  expect(result).toMatchObject({ code: 2, stdout: "" });
  expect(result.stderr).toContain("usage:");
});

// Kills: opening a missing database read-write or allowing zero samples to pass.
test("strict subprocess reports unavailable data without creating a database", async () => {
  const result = await invoke();
  expect(result.code).toBe(1);
  const report = parseReport(result.stdout);
  expect(report.status).toBe("insufficient");
  expect(report.reasons.join(" ")).toContain("cannot read shadow pairs");
  expect(repoResult(report)).toMatchObject({
    n: 0,
    comparable_pairs: 0,
    rc_agreement: null,
    new_not_run_share: null,
    cache_hit_share: null,
  });
  expect(existsSync(join(root, "db.sqlite"))).toBe(false);
});

// Kills: truncating mismatch annotations when strict JSON is written to a pipe.
test("strict subprocess emits every mismatch in a large JSON report", async () => {
  seed(pairs(300, (i) => pair(i, { sandbox: { ...ran, rc: 1, failureSet: ["fixture"] } })));
  const result = await invoke();
  expect(result.code).toBe(1);
  expect(
    repoResult(parseReport(result.stdout)).rc_mismatches.map((entry) => entry.pair_id),
  ).toEqual(pairs(300).map((entry) => entry.pairId));
});

test("reconciler shard pilot rows are excluded from the strict report", () => {
  const rows = pairs(300);
  const pilot = pairs(10, (i) =>
    pair(1000 + i, { tag: "reconciler-shard-pilot:h1", sandbox: { ...ran, rc: 1 } }),
  );

  const withPilot = computeStrictShadowReport([...rows, ...pilot], opts);

  expect(withPilot).toEqual(computeStrictShadowReport(rows, opts));
  expect(repoResult(withPilot)).toMatchObject({ n: 300, comparable_pairs: 300 });
});

// Kills: dropping the pilot-tag filter on the strict CLI read path, which would count pilot rows
// (sandbox rc=1) as rc mismatches in the promotion evidence.
test("strict subprocess excludes reconciler shard pilot rows read from the database", async () => {
  const rows = pairs(300);
  const pilot = pairs(10, (i) =>
    pair(1000 + i, {
      tag: "reconciler-shard-pilot:h1",
      sandbox: { ...ran, rc: 1, failureSet: ["fixture"] },
    }),
  );
  seed([...rows, ...pilot]);
  const withPilot = await invoke();
  rmSync(join(root, "db.sqlite"), { force: true });
  seed(rows);
  const without = await invoke();

  expect(withPilot.code).toBe(0);
  expect(withPilot.stdout).toBe(without.stdout);
  expect(repoResult(parseReport(withPilot.stdout))).toMatchObject({
    n: 300,
    comparable_pairs: 300,
    rc_mismatches: [],
  });
});
