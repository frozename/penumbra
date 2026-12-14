import { posix } from "node:path";

import { isBunTestFile } from "./shard-pilot-plan.js";

/**
 * `inconclusive`: there is no authoritative summary and some shard output lacks per-file headers
 * (bun omits them, and every passing result, when CLAUDECODE is set), so a name seen in two shards
 * cannot be told apart from two files that legitimately share a test name.
 */
export type DuplicateBasis = "authoritative" | "cross_shard" | "inconclusive";

export interface DuplicateEvidence {
  count: number;
  basis: DuplicateBasis;
  samples: string[];
}

export interface Registrations {
  names: Record<string, number>;
  /** Header file → test name → count. Every header seen has an entry, even with no results. */
  byFile: Record<string, Record<string, number>>;
  /** Every result line followed a file header, and a run that ran tests printed result lines. */
  fileAttributed: boolean;
}

export interface RegistrationShard {
  output: Registrations;
  /** Task cwd relative to the worktree root; bun prints header paths relative to it. */
  cwd?: string | undefined;
}

type Counts = Map<string, number>;

const STATUS_LINE_RE = /^\((pass|fail|skip|todo)\) (.*)$/;
const HEADER_RE = /^(\S.*):\s*$/;
const MAX_DUPLICATE_SAMPLES = 20;

function testName(rest: string): string {
  let name = rest.trim();
  if (name.endsWith("]")) {
    const at = name.lastIndexOf(" [");
    if (at >= 0) name = name.slice(0, at).trimEnd();
  }
  return name;
}

/** Bun's default reporter prints `path/to/file.test.ts:` before that file's results. */
function headerFile(line: string): string | null {
  const path = HEADER_RE.exec(line)?.[1]?.replace(/^\.\//, "");
  return path !== undefined && isBunTestFile(path) ? path : null;
}

function bump(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

/** Result lines by status, by name and by the file header they follow. */
export function collectRegistrations(
  plain: string,
  ran: number | null,
): Registrations & { byStatus: Record<string, number> } {
  const names: Record<string, number> = {};
  const byFile: Record<string, Record<string, number>> = {};
  const byStatus: Record<string, number> = { pass: 0, fail: 0, skip: 0, todo: 0 };
  let file: string | null = null;
  let seen = 0;
  let unattributed = 0;
  for (const line of plain.split(/\r?\n/)) {
    const match = STATUS_LINE_RE.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) {
      file = headerFile(line) ?? file;
      if (file !== null) byFile[file] ??= {};
      continue;
    }
    const name = testName(match[2]);
    if (name === "") continue;
    seen += 1;
    bump(names, name);
    bump(byStatus, match[1]);
    if (file === null) unattributed += 1;
    else bump(byFile[file] ?? (byFile[file] = {}), name);
  }
  const fileAttributed = unattributed === 0 && (seen > 0 || (ran ?? 0) === 0);
  return { names, byFile, byStatus, fileAttributed };
}

function filePath(cwd: string | undefined, file: string): string {
  return posix.isAbsolute(file) ? file : posix.join(cwd ?? ".", file);
}

function keyedByFile(out: Registrations, cwd: string | undefined): Counts {
  const counts: Counts = new Map();
  for (const [file, names] of Object.entries(out.byFile)) {
    const path = filePath(cwd, file);
    for (const [name, n] of Object.entries(names)) {
      const key = `${path}: ${name}`;
      counts.set(key, (counts.get(key) ?? 0) + n);
    }
  }
  return counts;
}

function keyedByName(out: Registrations): Counts {
  return new Map(Object.entries(out.names));
}

/** Registrations the shards made beyond the authoritative run's, per key. */
function extrasOver(shards: Counts[], reference: Counts): Counts {
  const summed: Counts = new Map();
  for (const counts of shards) {
    for (const [key, n] of counts) summed.set(key, (summed.get(key) ?? 0) + n);
  }
  const extras: Counts = new Map();
  for (const [key, n] of summed) {
    const extra = n - (reference.get(key) ?? 0);
    if (extra > 0) extras.set(key, extra);
  }
  return extras;
}

/** Keys a later shard registered after an earlier shard already had them. */
function crossShardExtras(shards: Counts[]): Counts {
  const seen = new Set<string>();
  const extras: Counts = new Map();
  for (const counts of shards) {
    for (const [key, n] of counts) {
      if (seen.has(key)) extras.set(key, (extras.get(key) ?? 0) + n);
      else seen.add(key);
    }
  }
  return extras;
}

/** Shard header paths are comparable when each names a file the authoritative run printed. */
function pathsComparable(shards: RegistrationShard[], authoritative: Registrations): boolean {
  const known = new Set(Object.keys(authoritative.byFile).map((file) => filePath(".", file)));
  return shards.every((shard) =>
    Object.keys(shard.output.byFile).every((file) => known.has(filePath(shard.cwd, file))),
  );
}

function summarize(extras: Counts, basis: DuplicateBasis): DuplicateEvidence {
  return {
    count: [...extras.values()].reduce((sum, n) => sum + n, 0),
    basis,
    samples: [...extras.keys()].sort().slice(0, MAX_DUPLICATE_SAMPLES),
  };
}

/**
 * Tests registered more than once across shards, keyed by (file, test name) so that two files
 * sharing a test name are not duplicates. Against an authoritative summary, file keys are used
 * only when every output has headers whose paths match; otherwise names alone (a side-effect
 * import registers the importee's tests under the importer's header, once in the single process).
 */
export function duplicateEvidence(
  shards: RegistrationShard[],
  authoritative: (Registrations & { reachedSummary: boolean }) | null,
): DuplicateEvidence {
  const attributed = shards.every((shard) => shard.output.fileAttributed);
  if (authoritative?.reachedSummary === true) {
    const byFile =
      attributed && authoritative.fileAttributed && pathsComparable(shards, authoritative);
    const key = (out: Registrations, cwd?: string): Counts =>
      byFile ? keyedByFile(out, cwd) : keyedByName(out);
    const extras = extrasOver(
      shards.map((shard) => key(shard.output, shard.cwd)),
      key(authoritative),
    );
    return summarize(extras, "authoritative");
  }
  if (!attributed) return { count: 0, basis: "inconclusive", samples: [] };
  return summarize(
    crossShardExtras(shards.map((shard) => keyedByFile(shard.output, shard.cwd))),
    "cross_shard",
  );
}
