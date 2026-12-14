import { describe, expect, test } from "bun:test";

import {
  aggregateJob,
  authoritativeEvidence,
  type AuthoritativeEvidence,
  classifyTask,
  type JobAggregate,
  type JobTaskInput,
  parseTaskOutput,
} from "@src/worker/shard-pilot-evidence.js";

const ADOPT_NAMES = Array.from({ length: 18 }, (_, i) => `engine adopt > case ${String(i)}`);
const SANDBOX_NAMES = [
  "storage sandbox preload > DEV_STORAGE points at a fresh sandbox under the system temp dir",
  "storage sandbox preload > the composites dir resolves inside the sandbox",
];
const G3 = "G3: get noderuns reports an empty workloads dir";

/**
 * Bun 1.4 default-reporter output (stderr): a `path:` header precedes each file's results. A test
 * file imported by another test file registers its tests under the importer's header.
 */
function bunFiles(files: [string, string[]][], init: { summary?: boolean } = {}): string {
  const lines = files.flatMap(([file, names]) => [
    "",
    `${file}:`,
    ...names.map((name) => `(pass) ${name} [1.00ms]`),
  ]);
  const ran = files.reduce((sum, [, names]) => sum + names.length, 0);
  if (init.summary !== false) {
    lines.push(
      "",
      ` ${String(ran)} pass`,
      " 0 fail",
      `Ran ${String(ran)} tests across ${String(files.length)} files. [5.00ms]`,
    );
  }
  return `bun test v1.4.3 (c6da4a4d3)\n${lines.join("\n")}\n`;
}

/** The same run with the per-file headers stripped (e.g. a reporter that omits them). */
function headerless(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.endsWith(".test.ts:"))
    .join("\n");
}

type RecapFile = [file: string, pass: string[], fail?: string[], skip?: string[]];

/**
 * Bun 1.4.3 output for a run with failures or skips: after the last file's results it repeats the
 * skipped, pending and failed tests (`N tests skipped:` / `N tests failed:` and their result
 * lines) with no file header, so they follow the last file's header. Captured on the MacBook.
 */
function bunRecap(files: RecapFile[]): string {
  const lines = files.flatMap(([file, pass, fail = [], skip = []]) => [
    "",
    `${file}:`,
    ...pass.map((name) => `(pass) ${name} [1.00ms]`),
    ...fail.map((name) => `(fail) ${name} [1.00ms]`),
    ...skip.map((name) => `(skip) ${name}`),
  ]);
  const all = (pick: (file: RecapFile) => string[] | undefined): string[] =>
    files.flatMap((file) => pick(file) ?? []);
  const [pass, fail, skip] = [all((f) => f[1]), all((f) => f[2]), all((f) => f[3])];
  if (skip.length > 0) {
    lines.push("", `${String(skip.length)} tests skipped:`, ...skip.map((n) => `(skip) ${n}`), "");
  }
  if (fail.length > 0) {
    lines.push(
      "",
      `${String(fail.length)} tests failed:`,
      ...fail.map((n) => `(fail) ${n} [1.00ms]`),
    );
  }
  lines.push(
    "",
    ` ${String(pass.length)} pass`,
    ...(skip.length > 0 ? [` ${String(skip.length)} skip`] : []),
    ` ${String(fail.length)} fail`,
    `Ran ${String(pass.length + fail.length + skip.length)} tests across ${String(files.length)} files. [5.00ms]`,
  );
  return `bun test v1.4.3 (c6da4a4d3)\n${lines.join("\n")}\n`;
}

function task(text: string, cwd?: string): JobTaskInput {
  const output = parseTaskOutput(text);
  const result = {
    ran: true as const,
    exitCode: 0,
    stdout: "",
    stderr: text,
    timedOut: false,
    durationMs: 1,
  };
  const { outcome, reason } = classifyTask(result, null, output);
  return { outcome, reason, output, ...(cwd === undefined ? {} : { cwd }) };
}

function auth(text: string): AuthoritativeEvidence {
  return authoritativeEvidence(
    {
      timedOut: false,
      envFailure: false,
      resourceKilled: false,
      passed: true,
      exitCode: 0,
      stdout: "",
      stderr: text,
    },
    null,
    1234,
  );
}

const TIMED_OUT: AuthoritativeEvidence = {
  ...auth(""),
  verdict: "timeout",
  timedOut: true,
};

function job(
  tasks: JobTaskInput[],
  authoritative: AuthoritativeEvidence | null,
  files: number,
): JobAggregate {
  return aggregateJob({
    tasks,
    authoritative,
    enumeratedFiles: files,
    baselineFailureKeys: [],
    inputChanged: false,
  });
}

describe("parseTaskOutput file attribution", () => {
  test("attributes each result to the file header that precedes it", () => {
    const out = parseTaskOutput(
      bunFiles([
        ["t/a.test.ts", ["x", "y"]],
        ["t/b.test.ts", ["x"]],
      ]),
    );
    expect(out.fileAttributed).toBe(true);
    expect(out.byFile).toEqual({ "t/a.test.ts": { x: 1, y: 1 }, "t/b.test.ts": { x: 1 } });
    expect(out.names).toEqual({ x: 2, y: 1 });
  });

  test("results without a preceding header leave the output unattributed", () => {
    const out = parseTaskOutput(headerless(bunFiles([["t/a.test.ts", ["x"]]])));
    expect(out.fileAttributed).toBe(false);
    expect(out.names).toEqual({ x: 1 });
  });

  test("a summary with tests but no result lines (CLAUDECODE reporter) is unattributed", () => {
    const out = parseTaskOutput(" 4 pass\n 0 fail\nRan 4 tests across 2 files. [5.00ms]\n");
    expect(out).toMatchObject({ reachedSummary: true, ran: 4, fileAttributed: false });
  });
});

describe("aggregateJob duplicate registration by file and name", () => {
  test("pilot1: identical names in different files across shards are not duplicates", () => {
    const tasks = [
      task(
        bunFiles([
          ["packages/cli/test/storage-sandbox.test.ts", SANDBOX_NAMES],
          ["packages/cli/test/get-noderuns-file-warnings.test.ts", [G3]],
        ]),
      ),
      task(
        bunFiles([
          ["packages/remote/test/storage-sandbox.test.ts", SANDBOX_NAMES],
          ["packages/cli/test/get-noderuns-knob-warnings.test.ts", [G3]],
        ]),
      ),
    ];
    const result = job(tasks, TIMED_OUT, 4);
    // Without an authoritative run a name shared across shards by two files cannot be told apart
    // from a side-effect import, so the check is inconclusive rather than clean or invalid.
    expect(result.duplicates).toMatchObject({ count: 0, basis: "inconclusive" });
    expect(result.duplicates.samples).toContain(
      `packages/cli/test/storage-sandbox.test.ts: ${SANDBOX_NAMES[0] ?? ""}`,
    );
    expect(result.duplicates.samples).toContain(
      `packages/remote/test/storage-sandbox.test.ts: ${SANDBOX_NAMES[0] ?? ""}`,
    );
    expect(result.duplicates.samples).toHaveLength(6);
    expect(result.valid).toBe(true);
    expect(result.invalid_reasons).toEqual([]);
  });

  test("shards with no test name in common are clean on the cross-shard basis", () => {
    const tasks = [
      task(bunFiles([["t/a.test.ts", ["a ok"]]])),
      task(bunFiles([["t/b.test.ts", ["b ok"]]])),
    ];
    const result = job(tasks, TIMED_OUT, 2);
    expect(result.duplicates).toEqual({ count: 0, basis: "cross_shard", samples: [] });
    expect(result.valid).toBe(true);
  });

  test("side-effect import split across shards is not reported clean without an authoritative run", () => {
    // b.test.ts imports a.test.ts through a specifier the planner's static scan missed, so the
    // two files land in different shards. Bun lists a's tests under b's header in shard 1, and
    // the summed file count still matches (1 + 1 == 2). Known limitation: without the
    // authoritative run this cannot be told apart from two files sharing test names, so the
    // check is inconclusive (non-invalidating) and names the colliding keys.
    const tasks = [
      task(bunFiles([["t/a.test.ts", ["X", "Y"]]])),
      task(bunFiles([["t/b.test.ts", ["X", "Y", "b ok"]]])),
    ];
    const result = job(tasks, TIMED_OUT, 2);
    expect(result.duplicates).toEqual({
      count: 0,
      basis: "inconclusive",
      samples: ["t/a.test.ts: X", "t/a.test.ts: Y", "t/b.test.ts: X", "t/b.test.ts: Y"],
    });
    expect(result.count_mismatch).toMatchObject({ mismatch: false, basis: "enumerated" });
    expect(result.valid).toBe(true);
  });

  test("one file run by two shards is a cross-shard duplicate", () => {
    // Bun prints the same header in both shards only when the plan gives one file to two shards;
    // a side-effect import is the inconclusive case below.
    const tasks = [
      task(
        bunFiles([
          ["t/engine-adopt.test.ts", ADOPT_NAMES],
          ["t/a.test.ts", ["a ok"]],
        ]),
      ),
      task(bunFiles([["t/engine-adopt.test.ts", ADOPT_NAMES]])),
    ];
    const result = job(tasks, TIMED_OUT, 2);
    expect(result.duplicates).toMatchObject({ count: 18, basis: "cross_shard" });
    expect(result.duplicates.samples[0]).toBe("t/engine-adopt.test.ts: engine adopt > case 0");
    expect(result.valid).toBe(false);
    expect(result.invalid_reasons).toEqual(["duplicate_registration", "count_mismatch"]);
  });

  test("header paths are qualified by the task cwd in package mode", () => {
    const tasks = [
      task(bunFiles([["test/storage-sandbox.test.ts", SANDBOX_NAMES]]), "packages/cli"),
      task(bunFiles([["test/storage-sandbox.test.ts", SANDBOX_NAMES]]), "packages/remote"),
    ];
    // Unqualified, the same relative header would be a definite duplicate (count 2).
    expect(job(tasks, TIMED_OUT, 2).duplicates).toMatchObject({
      count: 0,
      basis: "inconclusive",
    });
  });

  test("without file headers and without an authoritative summary the check is inconclusive", () => {
    const tasks = [
      task(headerless(bunFiles([["packages/cli/test/storage-sandbox.test.ts", SANDBOX_NAMES]]))),
      task(headerless(bunFiles([["packages/remote/test/storage-sandbox.test.ts", SANDBOX_NAMES]]))),
    ];
    const result = job(tasks, TIMED_OUT, 2);
    expect(result.duplicates).toEqual({
      count: 0,
      basis: "inconclusive",
      samples: [...SANDBOX_NAMES].sort(),
    });
    expect(result.valid).toBe(true);
    expect(result.count_mismatch).toMatchObject({ mismatch: false, basis: "enumerated" });
  });

  test("an inconclusive duplicate check still leaves a count mismatch invalid", () => {
    const tasks = [task(headerless(bunFiles([["t/a.test.ts", ["a"]]])))];
    const result = job(tasks, null, 2);
    expect(result.duplicates.basis).toBe("inconclusive");
    expect(result.invalid_reasons).toEqual(["count_mismatch"]);
  });

  test("side-effect import split across shards is a duplicate on the authoritative basis", () => {
    // schema.test.ts imports engine-adopt.test.ts: bun lists the importee's tests under the
    // importer's header, and once only in the single authoritative process.
    const tasks = [
      task(bunFiles([["t/schema.test.ts", [...ADOPT_NAMES, "schema ok"]]])),
      task(bunFiles([["t/engine-adopt.test.ts", ADOPT_NAMES]])),
    ];
    const authoritative = auth(
      bunFiles([
        ["t/schema.test.ts", [...ADOPT_NAMES, "schema ok"]],
        ["t/engine-adopt.test.ts", []],
      ]),
    );
    const result = job(tasks, authoritative, 2);
    expect(result.duplicates).toMatchObject({ count: 18, basis: "authoritative" });
    expect(result.duplicates.samples[0]).toBe("t/engine-adopt.test.ts: engine adopt > case 0");
    expect(result.invalid_reasons).toContain("duplicate_registration");
  });

  test("identical names in different files match the authoritative run file by file", () => {
    const cli = "packages/cli/test/storage-sandbox.test.ts";
    const remote = "packages/remote/test/storage-sandbox.test.ts";
    const tasks = [
      task(bunFiles([[cli, SANDBOX_NAMES]])),
      task(bunFiles([[remote, SANDBOX_NAMES]])),
    ];
    const authoritative = auth(
      bunFiles([
        [cli, SANDBOX_NAMES],
        [remote, SANDBOX_NAMES],
      ]),
    );
    const result = job(tasks, authoritative, 2);
    expect(result.duplicates).toEqual({ count: 0, basis: "authoritative", samples: [] });
    expect(result.valid).toBe(true);
  });

  test("authoritative headers whose paths do not match the shards fall back to names", () => {
    const tasks = [
      task(bunFiles([["test/a.test.ts", ["x"]]]), "packages/cli"),
      task(bunFiles([["test/a.test.ts", ["x"]]]), "packages/cli"),
    ];
    const authoritative = auth(bunFiles([["/abs/packages/cli/test/a.test.ts", ["x"]]]));
    expect(job(tasks, authoritative, 2).duplicates).toEqual({
      count: 1,
      basis: "authoritative",
      samples: ["x"],
    });
  });
});

describe("bun's end-of-run recap of failed and skipped tests", () => {
  test("recap lines are neither attributed to the last file nor counted again", () => {
    const out = parseTaskOutput(
      bunRecap([
        ["t/a.test.ts", ["x"], ["y"], ["s"]],
        ["t/b.test.ts", ["b"]],
      ]),
    );
    expect(out.fileAttributed).toBe(true);
    expect(out.byFile).toEqual({ "t/a.test.ts": { x: 1, y: 1, s: 1 }, "t/b.test.ts": { b: 1 } });
    expect(out.names).toEqual({ x: 1, y: 1, s: 1, b: 1 });
    expect(out).toMatchObject({ pass: 2, fail: 1, skip: 1, ran: 4 });
  });

  test("a recap-shaped line in test stdout does not hide the reporter's results", () => {
    // authoritativeEvidence parses stdout before stderr, so a test's own log comes first.
    const stdout = "2 tests failed:\n(fail) logged fixture [1.00ms]\n";
    const out = parseTaskOutput(`${stdout}\n${bunFiles([["t/a.test.ts", ["x"]]])}`);
    expect(out.fileAttributed).toBe(true);
    expect(out.byFile).toEqual({ "t/a.test.ts": { x: 1 } });
    expect(out.names).toEqual({ x: 1 });
  });

  test("a recap on every run is not a duplicate on the authoritative basis", () => {
    // Each recap would land under its run's last header: t/b.test.ts in shard 0 but
    // t/c.test.ts in the authoritative run, so (t/b.test.ts, y) would look like an extra.
    const tasks = [
      task(
        bunRecap([
          ["t/a.test.ts", ["x"], ["y"], ["s"]],
          ["t/b.test.ts", ["b"]],
        ]),
      ),
      task(bunRecap([["t/c.test.ts", ["c"], ["z"]]])),
    ];
    const authoritative = auth(
      bunRecap([
        ["t/a.test.ts", ["x"], ["y"], ["s"]],
        ["t/b.test.ts", ["b"]],
        ["t/c.test.ts", ["c"], ["z"]],
      ]),
    );
    const result = job(tasks, authoritative, 3);
    expect(result.duplicates).toEqual({ count: 0, basis: "authoritative", samples: [] });
    expect(result.invalid_reasons).not.toContain("duplicate_registration");
  });

  test("a recap on every shard is clean on the cross-shard basis", () => {
    const tasks = [
      task(
        bunRecap([
          ["t/a.test.ts", ["x"], ["y"], ["s"]],
          ["t/b.test.ts", ["b"]],
        ]),
      ),
      task(bunRecap([["t/c.test.ts", ["c"], ["z"]]])),
    ];
    const result = job(tasks, TIMED_OUT, 3);
    expect(result.duplicates).toEqual({ count: 0, basis: "cross_shard", samples: [] });
    expect(result.invalid_reasons).not.toContain("duplicate_registration");
  });

  test("a shard-only failure recap is not a duplicate on the name basis", () => {
    // Absolute authoritative headers force name keys; y failed in the shard only (a flake).
    const tasks = [
      task(bunRecap([["test/a.test.ts", ["x"], ["y"]]]), "packages/cli"),
      task(bunRecap([["test/b.test.ts", ["b"]]]), "packages/cli"),
    ];
    const authoritative = auth(
      bunRecap([
        ["/abs/packages/cli/test/a.test.ts", ["x", "y"]],
        ["/abs/packages/cli/test/b.test.ts", ["b"]],
      ]),
    );
    expect(job(tasks, authoritative, 2).duplicates).toEqual({
      count: 0,
      basis: "authoritative",
      samples: [],
    });
  });

  test("one file run by two failing shards is still counted once per extra registration", () => {
    const [first = "", ...rest] = ADOPT_NAMES;
    const tasks = [
      task(bunRecap([["t/engine-adopt.test.ts", rest, [first]]])),
      task(bunRecap([["t/engine-adopt.test.ts", rest, [first]]])),
    ];
    const result = job(tasks, TIMED_OUT, 1);
    expect(result.duplicates).toMatchObject({ count: 18, basis: "cross_shard" });
    expect(result.invalid_reasons).toContain("duplicate_registration");
  });
});
