import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  ANNOTATION_FORMAT,
  formatAnnotationLine,
  formatHeaderLine,
  formatSoakAnnotations,
  formatSummaryLine,
  parseSoakAnnotations,
  type SoakAnnotations,
} from "./annotations.js";

const FIXTURES = join(import.meta.dir, "fixtures");
const HOST = "a".repeat(64);
const SHADOW = "b".repeat(64);
const HEADER = formatHeaderLine("2026-01-05T00:00:00Z");
const SUMMARY = formatSummaryLine("2026-01-12T00:00:00Z", 10);

const DOC: SoakAnnotations = {
  since: "2026-01-05T00:00:00Z",
  until: "2026-01-12T00:00:00.500Z",
  shadowLeases: 10,
  annotations: [
    {
      type: "mismatch",
      leaseId: "lease 1",
      at: "2026-01-05T00:00:00Z",
      host: { exitStatus: 0, resultDigest: HOST },
      shadow: { exitStatus: 0, resultDigest: SHADOW },
      explained: false,
    },
    {
      type: "mismatch",
      leaseId: "lease-2",
      at: "2026-01-06T10:11:12.345Z",
      host: { exitStatus: 1, resultDigest: HOST },
      shadow: { exitStatus: null, resultDigest: null },
      explained: true,
      explanation: "shadow lease timed out",
    },
    {
      type: "retirement",
      leaseId: "lease-3",
      at: "2026-01-07T00:00:00Z",
      reason: "slot reset failed",
      explained: false,
      explanation: "under investigation",
    },
    {
      type: "retirement",
      leaseId: "lease-4",
      at: "2026-01-08T00:00:00Z",
      reason: "cleanup unproven",
      explained: true,
      explanation: "planned restart",
    },
    {
      type: "containment_failure",
      leaseId: "lease-5",
      at: "2026-01-12T00:00:00.499Z",
      detail: "memory-exhaust workload was not killed inside its limit",
    },
  ],
};

function body(...lines: string[]): string {
  return `${[HEADER, ...lines, SUMMARY].join("\n")}\n`;
}

function mismatchLine(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "mismatch",
    leaseId: "lease-1",
    at: "2026-01-06T00:00:00Z",
    host: { exitStatus: 0, resultDigest: HOST },
    shadow: { exitStatus: 1, resultDigest: HOST },
    explained: false,
    ...fields,
  });
}

describe("shadow soak annotation format round-trips through the eligibility parser", () => {
  test("a document survives format then parse unchanged", () => {
    const text = formatSoakAnnotations(DOC);
    expect(parseSoakAnnotations(text)).toEqual(DOC);
    expect(formatSoakAnnotations(parseSoakAnnotations(text))).toBe(text);
  });

  test("the checked-in files are in canonical form", async () => {
    for (const name of ["annotations-eligible.jsonl", "annotations-not-eligible.jsonl"]) {
      const text = await Bun.file(join(FIXTURES, name)).text();
      expect(formatSoakAnnotations(parseSoakAnnotations(text))).toBe(text);
    }
  });

  test("an append-only writer produces the same text line by line", () => {
    const lines = [
      formatHeaderLine(DOC.since),
      ...DOC.annotations.map(formatAnnotationLine),
      formatSummaryLine(DOC.until, DOC.shadowLeases),
    ];
    expect(lines.map((line) => `${line}\n`).join("")).toBe(formatSoakAnnotations(DOC));
    expect(lines[0]).toBe(
      `{"format":"${ANNOTATION_FORMAT}","version":1,"since":"2026-01-05T00:00:00Z"}`,
    );
  });

  test("a final line without a newline still parses", () => {
    expect(parseSoakAnnotations(`${HEADER}\n${SUMMARY}`).shadowLeases).toBe(10);
  });
});

describe("the parser fails closed", () => {
  const cases: [string, string, string][] = [
    ["empty input", "", "line 1: missing header"],
    ["a foreign file", `{"format":"other","version":1}\n`, "line 1: not a shadow soak"],
    [
      "a newer version",
      `{"format":"${ANNOTATION_FORMAT}","version":2,"since":"2026-01-05T00:00:00Z"}\n`,
      "line 1: unsupported version 2",
    ],
    ["no summary", `${HEADER}\n${mismatchLine()}\n`, "missing summary record"],
    ["a record after the summary", `${HEADER}\n${SUMMARY}\n${mismatchLine()}\n`, "line 2: summary"],
    ["a blank line", `${HEADER}\n\n${SUMMARY}\n`, "line 2: blank line"],
    ["invalid JSON", body("{not json"), "line 2: not valid JSON"],
    ["an unknown record type", body('{"type":"note"}'), 'line 2: unknown record type "note"'],
    ["an unknown field", body(mismatchLine({ extra: 1 })), "line 2:"],
    [
      "a bad digest",
      body(mismatchLine({ shadow: { exitStatus: 1, resultDigest: "ab" } })),
      "line 2:",
    ],
    [
      "a non-integer exit",
      body(mismatchLine({ shadow: { exitStatus: 1.5, resultDigest: HOST } })),
      "line 2:",
    ],
    [
      "identical sides",
      body(mismatchLine({ shadow: { exitStatus: 0, resultDigest: HOST } })),
      "line 2: host and shadow agree",
    ],
    [
      "explained without an explanation",
      body(mismatchLine({ explained: true })),
      "line 2: explanation: explanation is required",
    ],
    ["an impossible date", body(mismatchLine({ at: "2026-02-30T00:00:00Z" })), "line 2: at:"],
    ["a local-time stamp", body(mismatchLine({ at: "2026-01-06T00:00:00+01:00" })), "line 2: at:"],
    [
      "a record before the window",
      body(mismatchLine({ at: "2026-01-04T23:59:59Z" })),
      "line 2: at",
    ],
    [
      "a record at the window end",
      body(mismatchLine({ at: "2026-01-12T00:00:00Z" })),
      "line 2: at",
    ],
    [
      "a duplicate mismatch",
      body(mismatchLine(), mismatchLine({ at: "2026-01-07T00:00:00Z" })),
      "line 3: lease-1 already has a mismatch record on line 2",
    ],
    [
      "a duplicate retirement",
      body(
        '{"type":"retirement","leaseId":"x","at":"2026-01-06T00:00:00Z","reason":"r","explained":false}',
        '{"type":"retirement","leaseId":"x","at":"2026-01-07T00:00:00Z","reason":"r","explained":false}',
      ),
      "line 3: x already has a retirement record on line 2",
    ],
    [
      "a summary that ends before it starts",
      `${HEADER}\n${formatSummaryLine("2026-01-05T00:00:00Z", 1)}\n`,
      "line 2: until must be after since",
    ],
    [
      "more mismatches than leases",
      `${HEADER}\n${mismatchLine()}\n${formatSummaryLine("2026-01-12T00:00:00Z", 0)}\n`,
      "line 3: 1 mismatch records but only 0 shadow leases compared",
    ],
  ];

  for (const [label, text, message] of cases) {
    test(label, () => {
      expect(() => parseSoakAnnotations(text)).toThrow(message);
    });
  }

  test("a retirement and a mismatch may name the same lease", () => {
    const text = body(
      mismatchLine(),
      '{"type":"retirement","leaseId":"lease-1","at":"2026-01-06T00:00:01Z","reason":"r","explained":false}',
    );
    expect(parseSoakAnnotations(text).annotations).toHaveLength(2);
  });
});
