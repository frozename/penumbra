import { posix } from "node:path";

import { isBunTestFile } from "./shard-pilot-plan.js";

/**
 * `inconclusive` (never invalidating; the count check still applies): there is no authoritative
 * summary and a test name was registered in two or more shards without a definite (file, name)
 * repeat. Either some shard output lacks per-file headers (bun omits them, and every passing
 * result, when CLAUDECODE is set), or the name appears under different file headers. The latter is
 * either two files that legitimately share test names or a side-effect import the planner's static
 * scan missed (bun lists the importee's tests under the importer's header, so the summed file
 * count still matches); without the authoritative run the two cannot be told apart. Samples are
 * the colliding names, file-qualified when headers are present.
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
/** Bun's end-of-run recap (`N tests failed:` etc.) repeats result lines without a file header. */
const RECAP_RE = /^\d+ tests? (?:failed|skipped|todo):\s*$/;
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

interface Section {
  file: string | null;
  /** Inside bun's recap, whose result lines repeat counted results without a file header. */
  recap: boolean;
}

/**
 * The section after a non-result line. A file header ends a recap: a marker seen before one was a
 * test's own output (authoritative output is stdout, then the reporter's stderr).
 */
function nextSection(section: Section, line: string): Section {
  const header = headerFile(line);
  if (header !== null) return { file: header, recap: false };
  return RECAP_RE.test(line) ? { file: null, recap: true } : section;
}

/** Result lines by status, by name and by the file header they follow, minus bun's recap. */
export function collectRegistrations(
  plain: string,
  ran: number | null,
): Registrations & { byStatus: Record<string, number> } {
  const names: Record<string, number> = {};
  const byFile: Record<string, Record<string, number>> = {};
  const byStatus: Record<string, number> = { pass: 0, fail: 0, skip: 0, todo: 0 };
  let section: Section = { file: null, recap: false };
  let seen = 0;
  let unattributed = 0;
  for (const line of plain.split(/\r?\n/)) {
    const match = STATUS_LINE_RE.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) {
      section = nextSection(section, line);
      if (section.file !== null) byFile[section.file] ??= {};
      continue;
    }
    const name = testName(match[2]);
    if (section.recap || name === "") continue;
    seen += 1;
    bump(names, name);
    bump(byStatus, match[1]);
    if (section.file === null) unattributed += 1;
    else bump(byFile[section.file] ?? (byFile[section.file] = {}), name);
  }
  const fileAttributed = unattributed === 0 && (seen > 0 || (ran ?? 0) === 0);
  return { names, byFile, byStatus, fileAttributed };
}

function filePath(cwd: string | undefined, file: string): string {
  return posix.isAbsolute(file) ? file : posix.join(cwd ?? ".", file);
}

/** `named`, when given, records each key's test name (a name may itself contain ": "). */
function keyedByFile(
  out: Registrations,
  cwd: string | undefined,
  named?: Map<string, string>,
): Counts {
  const counts: Counts = new Map();
  for (const [file, names] of Object.entries(out.byFile)) {
    const path = filePath(cwd, file);
    for (const [name, n] of Object.entries(names)) {
      const key = `${path}: ${name}`;
      counts.set(key, (counts.get(key) ?? 0) + n);
      named?.set(key, name);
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

/** Keys of names registered in two or more shards, given no key repeats across shards. */
function sharedNames(shards: Counts[], nameOf: (key: string) => string): string[] {
  const shardsByName = new Map<string, number>();
  for (const counts of shards) {
    for (const name of new Set([...counts.keys()].map(nameOf))) {
      shardsByName.set(name, (shardsByName.get(name) ?? 0) + 1);
    }
  }
  return shards.flatMap((counts) =>
    [...counts.keys()].filter((key) => (shardsByName.get(nameOf(key)) ?? 0) > 1),
  );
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
 * Without one, a (file, name) repeat across shards is a duplicate; failing that, a name shared by
 * two shards under different files is `inconclusive` (see DuplicateBasis), not clean.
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
  if (!attributed) {
    const shared = sharedNames(
      shards.map((shard) => keyedByName(shard.output)),
      (key) => key,
    );
    return inconclusive(shared);
  }
  const named = new Map<string, string>();
  const keyed = shards.map((shard) => keyedByFile(shard.output, shard.cwd, named));
  const extras = crossShardExtras(keyed);
  if (extras.size > 0) return summarize(extras, "cross_shard");
  const shared = sharedNames(keyed, (key) => named.get(key) ?? key);
  return shared.length > 0 ? inconclusive(shared) : summarize(extras, "cross_shard");
}

function inconclusive(keys: string[]): DuplicateEvidence {
  const samples = [...new Set(keys)].sort().slice(0, MAX_DUPLICATE_SAMPLES);
  return { count: 0, basis: "inconclusive", samples };
}
