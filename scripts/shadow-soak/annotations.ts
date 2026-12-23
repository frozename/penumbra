import { z } from "zod";

import { describeIssue, InputError } from "./io.js";

/**
 * Shadow soak mismatch annotations: JSON Lines, written append-only by the
 * soak and read by the eligibility parser. Line 1 is the header, the last
 * line is the summary, and every line between is one annotation.
 */
export const ANNOTATION_FORMAT = "penumbra.shadow-soak.annotations";
export const ANNOTATION_VERSION = 1;

export interface ExecutionSide {
  /** Process exit status, or null when the side produced none (killed, timed out, never finished). */
  exitStatus: number | null;
  /** Lowercase SHA-256 hex digest of the side's normalized result, or null when it produced none. */
  resultDigest: string | null;
}

/** A shadow lease whose exit status or result digest differs from host execution. */
export interface MismatchAnnotation {
  type: "mismatch";
  leaseId: string;
  at: string;
  host: ExecutionSide;
  shadow: ExecutionSide;
  explained: boolean;
  explanation?: string;
}

export interface RetirementAnnotation {
  type: "retirement";
  leaseId: string;
  at: string;
  reason: string;
  explained: boolean;
  explanation?: string;
}

export interface ContainmentFailureAnnotation {
  type: "containment_failure";
  leaseId: string;
  at: string;
  detail: string;
}

export type SoakAnnotation =
  | ContainmentFailureAnnotation
  | MismatchAnnotation
  | RetirementAnnotation;

export interface SoakAnnotations {
  since: string;
  until: string;
  /** Shadow leases compared with host execution in the window, matching or not. */
  shadowLeases: number;
  annotations: SoakAnnotation[];
}

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/u;

export function isUtcTimestamp(value: string): boolean {
  const match = TIMESTAMP.exec(value);
  if (match === null) {
    return false;
  }
  const parsed = new Date(Date.parse(value));
  const actual = [
    parsed.getUTCFullYear(),
    parsed.getUTCMonth() + 1,
    parsed.getUTCDate(),
    parsed.getUTCHours(),
    parsed.getUTCMinutes(),
    parsed.getUTCSeconds(),
  ];
  return actual.every((field, index) => field === Number(match[index + 1]));
}

const timestamp = z
  .string()
  .refine(isUtcTimestamp, "must be a UTC timestamp such as 2026-01-05T00:00:00Z");
const leaseId = z
  .string()
  .regex(/^[\x20-\x7e]{1,128}$/u, "must be 1 to 128 printable ASCII characters")
  .refine((value) => !value.includes("@@"), "must not contain @@");
const text = z
  .string()
  .regex(/^\P{Cc}{1,1024}$/u, "must be 1 to 1024 characters without control characters")
  .refine((value) => value.trim() !== "", "must not be blank");
const side = z.strictObject({
  exitStatus: z.int().min(0).max(255).nullable(),
  resultDigest: z
    .string()
    .regex(/^[\da-f]{64}$/u, "must be a lowercase SHA-256 hex digest")
    .nullable(),
});

const explanationRequired = {
  message: "explanation is required when explained is true",
  path: ["explanation"],
};

function hasExplanation(row: { explained: boolean; explanation?: string | undefined }): boolean {
  return !row.explained || row.explanation !== undefined;
}

const MismatchSchema = z
  .strictObject({
    type: z.literal("mismatch"),
    leaseId,
    at: timestamp,
    host: side,
    shadow: side,
    explained: z.boolean(),
    explanation: text.optional(),
  })
  .refine(hasExplanation, explanationRequired)
  .refine(
    (row) =>
      row.host.exitStatus !== row.shadow.exitStatus ||
      row.host.resultDigest !== row.shadow.resultDigest,
    "host and shadow agree on exit status and result digest, so this is not a mismatch",
  );

const RetirementSchema = z
  .strictObject({
    type: z.literal("retirement"),
    leaseId,
    at: timestamp,
    reason: text,
    explained: z.boolean(),
    explanation: text.optional(),
  })
  .refine(hasExplanation, explanationRequired);

const ContainmentFailureSchema = z.strictObject({
  type: z.literal("containment_failure"),
  leaseId,
  at: timestamp,
  detail: text,
});

const SummarySchema = z.strictObject({
  type: z.literal("summary"),
  until: timestamp,
  shadowLeases: z.int().nonnegative(),
});

const HeaderSchema = z.strictObject({
  format: z.literal(ANNOTATION_FORMAT),
  version: z.literal(ANNOTATION_VERSION),
  since: timestamp,
});

const RecordSchema = z.discriminatedUnion("type", [
  MismatchSchema,
  RetirementSchema,
  ContainmentFailureSchema,
  SummarySchema,
]);
type ParsedRecord = z.infer<typeof RecordSchema>;
type ParsedSummary = z.infer<typeof SummarySchema>;

const RECORD_TYPES: ReadonlySet<string> = new Set([
  "containment_failure",
  "mismatch",
  "retirement",
  "summary",
]);

interface Numbered<T> {
  value: T;
  line: number;
}

function lineError(line: number, message: string): InputError {
  return new InputError(`line ${String(line)}: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withExplanation<T extends object>(
  base: T,
  explanation: string | undefined,
): T & { explanation?: string } {
  return explanation === undefined ? base : { ...base, explanation };
}

function toAnnotation(record: Exclude<ParsedRecord, ParsedSummary>): SoakAnnotation {
  switch (record.type) {
    case "mismatch": {
      const { type, leaseId: id, at, host, shadow, explained } = record;
      return withExplanation(
        { type, leaseId: id, at, host: { ...host }, shadow: { ...shadow }, explained },
        record.explanation,
      );
    }
    case "retirement": {
      const { type, leaseId: id, at, reason, explained } = record;
      return withExplanation({ type, leaseId: id, at, reason, explained }, record.explanation);
    }
    case "containment_failure": {
      const { type, leaseId: id, at, detail } = record;
      return { type, leaseId: id, at, detail };
    }
  }
}

function splitLines(input: string): string[] {
  const body = input.endsWith("\n") ? input.slice(0, -1) : input;
  return body === "" ? [] : body.split("\n");
}

function parseJsonLine(source: string, line: number): unknown {
  if (source.trim() === "") {
    throw lineError(line, "blank line");
  }
  try {
    return JSON.parse(source) as unknown;
  } catch {
    throw lineError(line, "not valid JSON");
  }
}

function parseHeader(source: string | undefined): string {
  if (source === undefined) {
    throw lineError(1, "missing header");
  }
  const value = parseJsonLine(source, 1);
  if (!isObject(value) || value["format"] !== ANNOTATION_FORMAT) {
    throw lineError(1, `not a shadow soak annotation file (expected format ${ANNOTATION_FORMAT})`);
  }
  if (value["version"] !== ANNOTATION_VERSION) {
    throw lineError(1, `unsupported version ${String(value["version"])}`);
  }
  const header = HeaderSchema.safeParse(value);
  if (!header.success) {
    throw lineError(1, describeIssue(header.error));
  }
  return header.data.since;
}

function parseRecord(source: string, line: number): ParsedRecord {
  const value = parseJsonLine(source, line);
  const type = isObject(value) ? value["type"] : undefined;
  if (typeof type !== "string") {
    throw lineError(line, "record has no type");
  }
  if (!RECORD_TYPES.has(type)) {
    throw lineError(line, `unknown record type ${JSON.stringify(type)}`);
  }
  const record = RecordSchema.safeParse(value);
  if (!record.success) {
    throw lineError(line, describeIssue(record.error));
  }
  return record.data;
}

function checkWindow(
  since: string,
  summary: Numbered<ParsedSummary>,
  annotations: readonly Numbered<SoakAnnotation>[],
): void {
  const start = Date.parse(since);
  const end = Date.parse(summary.value.until);
  if (end <= start) {
    throw lineError(summary.line, "until must be after since");
  }
  for (const { value, line } of annotations) {
    const at = Date.parse(value.at);
    if (at < start || at >= end) {
      throw lineError(line, `at ${value.at} is outside the soak window`);
    }
  }
}

function checkDuplicates(annotations: readonly Numbered<SoakAnnotation>[]): void {
  const seen = new Map<string, number>();
  for (const { value, line } of annotations) {
    if (value.type === "containment_failure") {
      continue;
    }
    const key = `${value.type}\u0000${value.leaseId}`;
    const first = seen.get(key);
    if (first !== undefined) {
      throw lineError(
        line,
        `${value.leaseId} already has a ${value.type} record on line ${String(first)}`,
      );
    }
    seen.set(key, line);
  }
}

function checkMismatchCount(
  summary: Numbered<ParsedSummary>,
  annotations: readonly Numbered<SoakAnnotation>[],
): void {
  const count = annotations.filter(({ value }) => value.type === "mismatch").length;
  if (count > summary.value.shadowLeases) {
    throw lineError(
      summary.line,
      `${String(count)} mismatch records but only ${String(summary.value.shadowLeases)} shadow leases compared`,
    );
  }
}

/** The eligibility parser: strict, and fails closed on anything it cannot vouch for. */
export function parseSoakAnnotations(input: string): SoakAnnotations {
  const lines = splitLines(input);
  const since = parseHeader(lines[0]);
  const annotations: Numbered<SoakAnnotation>[] = [];
  let summary: Numbered<ParsedSummary> | undefined;
  for (const [index, source] of lines.slice(1).entries()) {
    if (summary !== undefined) {
      throw lineError(summary.line, "summary must be the last record");
    }
    const line = index + 2;
    const record = parseRecord(source, line);
    if (record.type === "summary") {
      summary = { value: record, line };
    } else {
      annotations.push({ value: toAnnotation(record), line });
    }
  }
  if (summary === undefined) {
    throw new InputError(
      "missing summary record: the soak has not closed or the file is truncated",
    );
  }
  checkWindow(since, summary, annotations);
  checkDuplicates(annotations);
  checkMismatchCount(summary, annotations);
  return {
    since,
    until: summary.value.until,
    shadowLeases: summary.value.shadowLeases,
    annotations: annotations.map(({ value }) => value),
  };
}

function checked<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new InputError(`invalid ${what}: ${describeIssue(result.error)}`);
  }
  return result.data;
}

export function formatHeaderLine(since: string): string {
  const header = { format: ANNOTATION_FORMAT, version: ANNOTATION_VERSION, since };
  checked(HeaderSchema, header, "header");
  return JSON.stringify(header);
}

export function formatSummaryLine(until: string, shadowLeases: number): string {
  const summary = { type: "summary", until, shadowLeases };
  checked(SummarySchema, summary, "summary");
  return JSON.stringify(summary);
}

function canonical(annotation: SoakAnnotation): Record<string, unknown> {
  switch (annotation.type) {
    case "mismatch": {
      const { type, leaseId: id, at, host, shadow, explained, explanation } = annotation;
      const sides = {
        host: { exitStatus: host.exitStatus, resultDigest: host.resultDigest },
        shadow: { exitStatus: shadow.exitStatus, resultDigest: shadow.resultDigest },
      };
      return withExplanation({ type, leaseId: id, at, ...sides, explained }, explanation);
    }
    case "retirement": {
      const { type, leaseId: id, at, reason, explained, explanation } = annotation;
      return withExplanation({ type, leaseId: id, at, reason, explained }, explanation);
    }
    case "containment_failure": {
      const { type, leaseId: id, at, detail } = annotation;
      return { type, leaseId: id, at, detail };
    }
  }
}

/** One annotation line, validated, with keys in canonical order. */
export function formatAnnotationLine(annotation: SoakAnnotation): string {
  const line = canonical(annotation);
  checked(RecordSchema, line, "annotation");
  return JSON.stringify(line);
}

export function formatSoakAnnotations(doc: SoakAnnotations): string {
  const lines = [
    formatHeaderLine(doc.since),
    ...doc.annotations.map(formatAnnotationLine),
    formatSummaryLine(doc.until, doc.shadowLeases),
  ];
  const text = `${lines.join("\n")}\n`;
  parseSoakAnnotations(text);
  return text;
}
