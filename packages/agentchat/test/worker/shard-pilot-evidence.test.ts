import {
  ensureShadowPairsTable,
  readShadowPairs,
  writeShadowPair,
} from "@penumbra/core/db/shadow-pairs";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  aggregateJob,
  authoritativeEvidence,
  type AuthoritativeEvidence,
  buildJobRecord,
  buildShadowPair,
  classifyTask,
  type JobTaskInput,
  parseBunfigPreload,
  parseTaskOutput,
  type ShardPilotRecord,
  skipRecord,
  taskEquivalence,
  type TaskOutcome,
  type TaskOutput,
} from "@src/worker/shard-pilot-evidence.js";
import type { RemoteHeavyRunResult } from "@src/worker/testhost-executor.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // ignore: fall back to bundled SQLite if Homebrew lib is unavailable
  }
}

const ADOPT_NAMES = Array.from({ length: 18 }, (_, i) => `engine adopt > case ${String(i)}`);

function bunOutput(init: {
  pass?: string[];
  fail?: string[];
  files?: number;
  summary?: boolean;
}): string {
  const pass = init.pass ?? [];
  const fail = init.fail ?? [];
  const lines = [
    ...pass.map((name) => `(pass) ${name} [1.00ms]`),
    ...fail.flatMap((name) => [
      "error: expect(received).toBe(expected)",
      `(fail) ${name} [2.00ms]`,
    ]),
  ];
  if (init.summary !== false) {
    lines.push(
      "",
      ` ${String(pass.length)} pass`,
      ` ${String(fail.length)} fail`,
      " 0 error",
      `Ran ${String(pass.length + fail.length)} tests across ${String(init.files ?? 1)} files. [5.00ms]`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function ran(stdout: string, exitCode = 0): Extract<RemoteHeavyRunResult, { ran: true }> {
  return { ran: true, exitCode, stdout, stderr: "", timedOut: false, durationMs: 10 };
}

function task(text: string, exitCode = 0, overrides: Partial<JobTaskInput> = {}): JobTaskInput {
  const output = parseTaskOutput(text);
  const { outcome, reason } = classifyTask(ran(text, exitCode), null, output);
  return { outcome, reason, output, ...overrides };
}

function auth(
  text: string,
  init: { passed?: boolean; exitCode?: number } = {},
): AuthoritativeEvidence {
  const passed = init.passed ?? true;
  return authoritativeEvidence(
    {
      timedOut: false,
      envFailure: false,
      resourceKilled: false,
      passed,
      exitCode: init.exitCode ?? (passed ? 0 : 1),
      stdout: text,
      stderr: "",
    },
    passed ? null : { status: "test_failed" },
    1234,
  );
}

describe("parseTaskOutput", () => {
  test("reads counts, totals, the summary flag, failure keys and the name multiset", () => {
    const esc = String.fromCharCode(0x1b);
    const out = parseTaskOutput(
      `${esc}[32m(pass)${esc}[0m a > one [1.00ms]\n${bunOutput({ pass: ["a > one", "b"], fail: ["c"], files: 2 })}`,
    );
    expect(out).toMatchObject({
      pass: 2,
      fail: 1,
      skip: 0,
      todo: 0,
      ran: 3,
      files: 2,
      reachedSummary: true,
      failureKeys: ["fail:c"],
    });
    expect(out.names).toEqual({ "a > one": 2, b: 1, c: 1 });
  });

  test("output without a summary has no totals", () => {
    const out = parseTaskOutput(bunOutput({ pass: ["a"], summary: false }));
    expect(out).toMatchObject({ reachedSummary: false, ran: null, files: null });
  });
});

describe("classifyTask", () => {
  const ok = parseTaskOutput(bunOutput({ pass: ["a"] }));
  test.each<
    [
      string,
      RemoteHeavyRunResult | null,
      Parameters<typeof classifyTask>[1],
      TaskOutput | null,
      TaskOutcome,
    ]
  >([
    ["pass", ran("x"), null, ok, "pass"],
    ["fail", ran("x", 1), null, parseTaskOutput(bunOutput({ fail: ["a"] })), "fail"],
    [
      "exit 75 DEFER",
      { ran: false, reason: "defer:saturated", durationMs: 1 },
      null,
      null,
      "deferred",
    ],
    [
      "lock not acquired",
      { ran: false, reason: "lock_not_acquired", durationMs: 1 },
      null,
      null,
      "deferred",
    ],
    ["exit 75 bare", { ran: false, reason: "not_run", durationMs: 1 }, null, null, "deferred"],
    ["client timeout 124", { ...ran(""), exitCode: 124, timedOut: true }, null, null, "timeout"],
    ["shared deadline abort", ran("", 130), "deadline", null, "timeout_shared_deadline"],
    ["never spawned past the deadline", null, "deadline", null, "timeout_shared_deadline"],
    ["ctx abort", ran("", 130), "cancelled", null, "cancelled"],
    ["preemption", ran("", 130), "preempted", null, "preempted"],
    ["shutdown", ran("", 130), "shutdown", null, "shutdown"],
    ["truncated", { ...ran("x"), truncated: true }, null, ok, "output_truncated"],
    ["missing summary", ran("x", 1), null, parseTaskOutput("(pass) a\n"), "missing_summary"],
    [
      "spawn failed",
      { ran: false, reason: "spawn_failed", durationMs: 1 },
      null,
      null,
      "client_error",
    ],
    ["usage", { ran: false, reason: "usage", durationMs: 1 }, null, null, "client_error"],
    [
      "unexpected exit",
      { ran: false, reason: "unexpected_exit:9", durationMs: 1 },
      null,
      null,
      "client_error",
    ],
    ["rejected runner", null, null, null, "client_error"],
  ])("%s", (_label, result, cause, output, expected) => {
    expect(classifyTask(result, cause, output).outcome).toBe(expected);
  });

  test("a deferred task keeps its defer reason", () => {
    expect(
      classifyTask({ ran: false, reason: "defer:saturated", durationMs: 1 }, null, null),
    ).toEqual({
      outcome: "deferred",
      reason: "defer:saturated",
    });
  });
});

describe("aggregateJob", () => {
  test("an assertion failure in exactly one shard fails the job with only that shard's keys", () => {
    const tasks = [
      task(bunOutput({ pass: ["a1", "a2"] })),
      task(bunOutput({ pass: ["b1"], fail: ["b2 breaks"] }), 1),
      task(bunOutput({ pass: ["c1", "c2", "c3"] })),
    ];
    const job = aggregateJob({
      tasks,
      authoritative: auth(
        bunOutput({ pass: ["a1", "a2", "b1", "c1", "c2", "c3"], fail: ["b2 breaks"], files: 3 }),
        {
          passed: false,
        },
      ),
      enumeratedFiles: 3,
      baselineFailureKeys: [],
      inputChanged: false,
    });
    expect(job.totals).toMatchObject({ pass: 6, fail: 1, ran: 7, files: 3 });
    expect(job).toMatchObject({
      valid: true,
      shadow_verdict: "fail",
      new_failure_keys: ["fail:b2 breaks"],
      agrees: true,
    });
  });

  test("baseline semantics: pre-existing, new and unbaselined failures", () => {
    const tasks = [task(bunOutput({ pass: ["a"], fail: ["old"] }), 1)];
    const base = {
      tasks,
      authoritative: auth(bunOutput({ pass: ["a"], fail: ["old"] }), { passed: false }),
      enumeratedFiles: 1,
      inputChanged: false,
    };
    expect(aggregateJob({ ...base, baselineFailureKeys: ["fail:old"] })).toMatchObject({
      shadow_verdict: "pass_preexisting",
      new_failure_keys: [],
    });
    expect(aggregateJob({ ...base, baselineFailureKeys: ["fail:other"] })).toMatchObject({
      shadow_verdict: "fail",
      new_failure_keys: ["fail:old"],
    });
    expect(aggregateJob({ ...base, baselineFailureKeys: null })).toMatchObject({
      shadow_verdict: "fail_unbaselined",
    });
  });

  test("a shard without a summary is partial, invalid and never a pass", () => {
    const tasks = [
      task(bunOutput({ pass: ["a"] })),
      task(bunOutput({ pass: ["b"], summary: false }), 1),
    ];
    const job = aggregateJob({
      tasks,
      authoritative: auth(bunOutput({ pass: ["a", "b"], files: 2 })),
      enumeratedFiles: 2,
      baselineFailureKeys: [],
      inputChanged: false,
    });
    expect(tasks[1]?.outcome).toBe("missing_summary");
    expect(job).toMatchObject({ valid: false, shadow_verdict: null, agrees: null });
    expect(job.invalid_reasons).toContain("partial_results");
    expect(job.totals.pass).toBe(2);
  });

  test("the same 18 tests registered twice are duplicates on the authoritative basis", () => {
    const tasks = [
      task(bunOutput({ pass: [...ADOPT_NAMES, "schema ok"] })),
      task(bunOutput({ pass: ADOPT_NAMES })),
    ];
    const job = aggregateJob({
      tasks,
      authoritative: auth(bunOutput({ pass: [...ADOPT_NAMES, "schema ok"], files: 2 })),
      enumeratedFiles: 2,
      baselineFailureKeys: [],
      inputChanged: false,
    });
    expect(job.duplicates).toMatchObject({ count: 18, basis: "authoritative" });
    expect(job.duplicates.samples).toHaveLength(18);
    expect(job.valid).toBe(false);
    expect(job.invalid_reasons).toContain("duplicate_registration");
  });

  test("without an authoritative summary duplicates fall back to the cross-shard basis", () => {
    const adopt = `t/engine-adopt.test.ts:\n${bunOutput({ pass: ADOPT_NAMES })}`;
    const tasks = [task(adopt), task(adopt)];
    const job = aggregateJob({
      tasks,
      authoritative: auth(bunOutput({ pass: ADOPT_NAMES, summary: false })),
      enumeratedFiles: 2,
      baselineFailureKeys: [],
      inputChanged: false,
    });
    expect(job.duplicates).toMatchObject({ count: 18, basis: "cross_shard" });
    expect(job.invalid_reasons).toEqual(["duplicate_registration"]);
  });

  test("summed shard totals that differ from the authoritative totals are a count mismatch", () => {
    const job = aggregateJob({
      tasks: [
        task(bunOutput({ pass: ["a"], files: 1 })),
        task(bunOutput({ pass: ["b"], files: 1 })),
      ],
      authoritative: auth(bunOutput({ pass: ["a", "b", "c"], files: 3 })),
      enumeratedFiles: 2,
      baselineFailureKeys: [],
      inputChanged: false,
    });
    expect(job.count_mismatch).toMatchObject({
      mismatch: true,
      basis: "authoritative",
      shard_ran: 2,
      expected_ran: 3,
    });
    expect(job.invalid_reasons).toEqual(["count_mismatch"]);
  });

  test("a changed input invalidates an otherwise passing job", () => {
    const job = aggregateJob({
      tasks: [task(bunOutput({ pass: ["a"] }))],
      authoritative: auth(bunOutput({ pass: ["a"] })),
      enumeratedFiles: 1,
      baselineFailureKeys: [],
      inputChanged: true,
    });
    expect(job).toMatchObject({
      valid: false,
      invalid_reasons: ["input_changed"],
      shadow_verdict: "pass",
      agrees: null,
    });
  });
});

describe("cwd and preload equivalence", () => {
  test("parses string and array preloads from the [test] section only", () => {
    expect(
      parseBunfigPreload(`[install]\npreload = "./x.ts"\n[test]\npreload = ["./a.ts", './b.ts']\n`),
    ).toEqual(["./a.ts", "./b.ts"]);
    expect(parseBunfigPreload(`[test]\npreload = "./setup.ts"\n`)).toEqual(["./setup.ts"]);
    expect(parseBunfigPreload(null)).toEqual([]);
  });

  test("root mode is equivalent with the root preload", () => {
    expect(taskEquivalence("root", ".", ["./setup.ts"], ["./setup.ts"])).toEqual({
      equivalent: true,
      reasons: [],
    });
  });

  test("package mode records the cwd and a differing preload", () => {
    expect(taskEquivalence("package", "packages/a", ["./a.ts"], ["./setup.ts"])).toEqual({
      equivalent: false,
      reasons: ["cwd", "preload"],
    });
    expect(taskEquivalence("package", "packages/a", ["./setup.ts"], ["./setup.ts"])).toEqual({
      equivalent: false,
      reasons: ["cwd"],
    });
  });
});

function writable(record: ShardPilotRecord, authoritative: AuthoritativeEvidence | null): void {
  const db = new Database(":memory:");
  ensureShadowPairsTable(db);
  writeShadowPair(db, buildShadowPair(record, authoritative));
  expect(readShadowPairs(db)).toHaveLength(1);
  db.close();
}

function recordFor(tasks: JobTaskInput[], authoritative: AuthoritativeEvidence): ShardPilotRecord {
  const aggregate = aggregateJob({
    tasks,
    authoritative,
    enumeratedFiles: tasks.length,
    baselineFailureKeys: [],
    inputChanged: false,
  });
  return buildJobRecord({
    handoffId: "h1",
    projectId: "alpha",
    cwdMode: "root",
    lanes: tasks.length,
    plan: null,
    slots: { admitted: 3, busy: 0, down: false, free: 3, needed: 3 },
    submittedAtMs: 1_000,
    verdictAtMs: 2_500,
    deadlineMs: 300_000,
    tasks: tasks.map((t, index) => ({
      ...t,
      lane: index,
      index: 0,
      tag: `reconciler-shard-pilot:h1:${String(index)}.0`,
      cwd: ".",
      preload: [],
      equivalent: true,
      nonequivalentReasons: [],
      files: [`t/${String(index)}.test.ts`],
      submittedAtMs: 1_000,
      firstOutputAtMs: 1_200,
      endedAtMs: 2_000,
      exitCode: 0,
      timedOut: false,
    })),
    authoritative,
    aggregate,
  });
}

describe("job record and shadow pair", () => {
  test("the record carries timing, margin and per-task evidence", () => {
    const record = recordFor([task(bunOutput({ pass: ["a"] }))], auth(bunOutput({ pass: ["a"] })));
    expect(record).toMatchObject({
      schema: 1,
      tag: "reconciler-shard-pilot:h1",
      handoff_id: "h1",
      project_id: "alpha",
      submitted_at: new Date(1_000).toISOString(),
      verdict_at: new Date(2_500).toISOString(),
      job_wall_ms: 1_500,
      deadline_ms: 300_000,
      margin_ms: 298_500,
      valid: true,
      skip_reason: null,
      authoritative: {
        cwd: ".",
        verdict: "pass",
        exit_code: 0,
        pass: 1,
        ran: 1,
        files: 1,
        duration_ms: 1234,
      },
    });
    expect(record.tasks[0]).toMatchObject({
      lane: 0,
      index: 0,
      submitted_at: new Date(1_000).toISOString(),
      first_output_at: new Date(1_200).toISOString(),
      ended_at: new Date(2_000).toISOString(),
      queue_wait_ms: 200,
      run_ms: 800,
      exit_code: 0,
      outcome: "pass",
      pass: 1,
      fail: 0,
      skip: 0,
      todo: 0,
      ran: 1,
      timed_out: false,
    });
  });

  test("a passing job writes a pass pair through the real validator", () => {
    const authoritative = auth(bunOutput({ pass: ["a"] }));
    const record = recordFor([task(bunOutput({ pass: ["a"] }))], authoritative);
    const pair = buildShadowPair(record, authoritative);
    expect(pair).toMatchObject({
      tag: "reconciler-shard-pilot:h1",
      repo: "alpha",
      class: "test",
      createdAt: record.verdict_at,
      testhost: { rc: 0, outcome: "pass", durationMs: 1234 },
      sandbox: { rc: 0, outcome: "pass", durationMs: 1_500 },
    });
    expect(pair.sandbox.resultCounts).toMatchObject({
      pass: 1,
      lanes: 1,
      tasks: 1,
      margin_ms_nonneg: 298_500,
      overrun_ms: 0,
    });
    writable(record, authoritative);
  });

  test("a deferred task writes not_run with the defer reason and no skip reason", () => {
    const authoritative = auth(bunOutput({ pass: ["a", "b"] }));
    const deferred: JobTaskInput = { outcome: "deferred", reason: "defer:saturated", output: null };
    const record = recordFor([task(bunOutput({ pass: ["a"] })), deferred], authoritative);
    const pair = buildShadowPair(record, authoritative);
    expect(pair.sandbox).toMatchObject({
      rc: null,
      outcome: "not_run",
      deferReason: "defer:saturated",
    });
    expect(pair.sandbox.skipReason ?? null).toBeNull();
    writable(record, authoritative);
  });

  test("a timed-out shard writes a timeout pair with rc 124", () => {
    const authoritative = auth(bunOutput({ pass: ["a", "b"] }));
    const timedOut: JobTaskInput = {
      outcome: "timeout_shared_deadline",
      reason: "deadline",
      output: null,
    };
    const record = recordFor([task(bunOutput({ pass: ["a"] })), timedOut], authoritative);
    expect(buildShadowPair(record, authoritative).sandbox).toMatchObject({
      rc: 124,
      outcome: "timeout",
    });
    writable(record, authoritative);
  });

  test("an invalid job writes its first invalid reason as the skip reason", () => {
    const authoritative = auth(bunOutput({ pass: ADOPT_NAMES }));
    const record = recordFor(
      [task(bunOutput({ pass: ADOPT_NAMES })), task(bunOutput({ pass: ADOPT_NAMES }))],
      authoritative,
    );
    expect(buildShadowPair(record, authoritative).sandbox).toMatchObject({
      outcome: "not_run",
      skipReason: "duplicate_registration",
    });
    writable(record, authoritative);
  });

  test("a skipped job writes a not_run pair with its skip reason", () => {
    const record = skipRecord({
      handoffId: "h1",
      projectId: undefined,
      cwdMode: "root",
      lanes: 3,
      deadlineMs: 300_000,
      nowMs: 5_000,
      skipReason: "insufficient_slots",
      detail: "free 1 < needed 3",
      slots: { admitted: 3, busy: 2, down: false, free: 1, needed: 3 },
    });
    expect(record).toMatchObject({ skip_reason: "insufficient_slots", valid: false, tasks: [] });
    const pair = buildShadowPair(record, null);
    expect(pair).toMatchObject({
      repo: "unassigned",
      testhost: { rc: null, outcome: null },
      sandbox: { rc: null, outcome: "not_run", skipReason: "insufficient_slots" },
    });
    writable(record, null);
  });

  test("an environment failure on the authoritative side is not_run client_error", () => {
    const envAuth = authoritativeEvidence(
      {
        timedOut: false,
        envFailure: true,
        resourceKilled: false,
        passed: false,
        exitCode: 1,
        stdout: "",
        stderr: "boom",
      },
      { status: "test_failed", verification_environment_error: true },
      5,
    );
    expect(envAuth.verdict).toBe("error");
    const record = recordFor([task(bunOutput({ pass: ["a"] }))], envAuth);
    expect(record.agrees).toBeNull();
    expect(buildShadowPair(record, envAuth).testhost).toMatchObject({
      rc: null,
      outcome: "not_run",
      skipReason: "client_error",
    });
    writable(record, envAuth);
  });
});
