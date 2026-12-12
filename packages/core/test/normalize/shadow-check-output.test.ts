import { expect, test } from "bun:test";

import { normalizeFailureSet, normalizeResultCounts } from "@src/normalize/shadow-check-output.js";

interface GoldenExpectation {
  counts: Record<string, number>;
  failureSet: string[];
}

const GOLDEN_CASES = [
  { name: "bun-test", jobClass: "test" },
  { name: "tsc", jobClass: "typecheck" },
  { name: "eslint", jobClass: "lint" },
  { name: "eslint-paths", jobClass: "lint" },
] as const;

for (const golden of GOLDEN_CASES) {
  test(`${golden.name} output matches the testhost-run golden fixtures`, async () => {
    const text = await Bun.file(
      new URL(`fixtures/shadow-check-${golden.name}.txt`, import.meta.url),
    ).text();
    const expected = (await Bun.file(
      new URL(`fixtures/shadow-check-${golden.name}.expected.json`, import.meta.url),
    ).json()) as GoldenExpectation;
    expect(normalizeResultCounts(golden.jobClass, text)).toEqual(expected.counts);
    expect(normalizeFailureSet(golden.jobClass, text)).toEqual(expected.failureSet);
  });
}

test("test result_counts mirrors the testhost-run vectors", () => {
  expect(
    normalizeResultCounts(
      "test",
      " 14 pass\n 2 skip\n 1 fail\n 40 expect() calls\nRan 17 tests across 1 file.\n",
    ),
  ).toEqual({ pass: 14, skip: 2, fail: 1 });
  expect(
    normalizeResultCounts(
      "typecheck",
      "src/a.ts(3,4): error TS2322: x\nsrc/b.ts(1,1): error TS2304: y\nerror TS5058: z\n",
    ),
  ).toEqual({ errors: 3 });
});

test("test result_counts lets the last summary win", () => {
  expect(normalizeResultCounts("test", " 1 pass\n 1 fail\n 2 pass\n 0 fail\n")).toEqual({
    pass: 2,
    fail: 0,
  });
});

test("test result_counts ignores count-like lines with trailing text", () => {
  expect(normalizeResultCounts("test", "12 passing\n 3 fail soon\n")).toEqual({});
});

test("test failure set strips duration suffixes and dedupes", () => {
  expect(
    normalizeFailureSet(
      "test",
      "(fail) same [1ms]\n(fail) same [2ms]\n(fail) slow [1.5s]\n(fail) plain\n",
    ),
  ).toEqual(["plain", "same", "slow"]);
});

test("test failure set handles CRLF output", () => {
  expect(normalizeFailureSet("test", "a.test.ts:\r\n(fail) crlf case\r\n 1 fail\r\n")).toEqual([
    "crlf case",
  ]);
  expect(normalizeResultCounts("test", "a.test.ts:\r\n(fail) crlf case\r\n 1 fail\r\n")).toEqual({
    fail: 1,
  });
});

test("typecheck failure set keeps global diagnostics verbatim", () => {
  expect(
    normalizeFailureSet(
      "typecheck",
      "src/a.ts(3,4): error TS2322: x\nerror TS5058: z\nsrc/a.ts(9,9): warning TSfoo\n",
    ),
  ).toEqual(["error TS5058: z", "src/a.ts:3:4 TS2322"]);
});

test("typecheck error counts count matching lines once", () => {
  expect(
    normalizeResultCounts(
      "typecheck",
      "src/a.ts(1,1): error TS1: first: error TS2: second\n  2:3 error some-rule  rule-name\n",
    ),
  ).toEqual({ errors: 2 });
});

test("lint failure set renders error lines before any file header as None", () => {
  expect(normalizeFailureSet("lint", "  1:2  error  Something  some-rule\n")).toEqual([
    "None:1:2 some-rule",
  ]);
});

test("lint failure set ignores the problems footer as a file header", () => {
  expect(
    normalizeFailureSet("lint", "✖ /fatal/output line\n  1:1  error  Cfg  no-inline-config\n"),
  ).toEqual(["None:1:1 no-inline-config"]);
});

test("lint failure set sorts deterministically across files", () => {
  expect(
    normalizeFailureSet(
      "lint",
      "/repo/src/b.ts\n  2:1  error  B  rule-b\n/repo/src/a.ts\n  1:1  error  A  rule-a\n",
    ),
  ).toEqual(["/repo/src/a.ts:1:1 rule-a", "/repo/src/b.ts:2:1 rule-b"]);
});
