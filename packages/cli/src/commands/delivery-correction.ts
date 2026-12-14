import type { Database } from "bun:sqlite";

import type {
  CorrectionPush,
  CorrectionTarget,
  Inspection,
  Publication,
} from "./delivery-correction-github.js";
import type { CorrectionEntry } from "./delivery-correction-policy.js";

import { CorrectionRefusal } from "./delivery-correction-github.js";
import { correctionsTable } from "./delivery-correction-policy.js";

export interface CorrectionRuntime {
  load: (storage: string, now: number) => CorrectionEntry[];
  inspect: (input: CorrectionTarget) => Inspection;
  publish: (input: CorrectionPush, stillAuthorized: () => boolean) => Publication;
  now: () => number;
}

interface CorrectionRow {
  authorization: string;
  child: string | null;
  evidence: string;
}

export type CorrectionEvidence = Record<string, unknown> & {
  state: string;
  updated: number;
  pushAttempt?: true;
  deferred?: string;
  lastError?: string;
};

const active = new Set([
  "executing",
  "staged",
  "reviewing",
  "approved",
  "verified",
  "committed",
  "pushing",
  "syncing",
]);

export function initCorrections(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS delivery_corrections(
    authorization TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES deliveries(job),
    child TEXT UNIQUE, evidence TEXT NOT NULL);
  CREATE UNIQUE INDEX IF NOT EXISTS one_correction ON delivery_corrections(job) WHERE child IS NOT NULL;
  CREATE TABLE IF NOT EXISTS delivery_correction_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, authorization TEXT NOT NULL, at INTEGER NOT NULL,
    from_state TEXT, to_state TEXT NOT NULL, reason TEXT NOT NULL)`);
}

function corrections(db: Database, job: string): CorrectionRow[] {
  return db
    .query<
      CorrectionRow,
      [string]
    >("SELECT authorization,child,evidence FROM delivery_corrections WHERE job=? ORDER BY rowid")
    .all(job);
}

// The original stays frozen while its draft head may move: a live child, or any push attempt.
function frozen(db: Database, job: string): CorrectionRow | undefined {
  return corrections(db, job).find((r) => {
    const e = JSON.parse(r.evidence) as CorrectionEvidence;
    return e.pushAttempt === true || (r.child !== null && active.has(e.state));
  });
}

function recordError(db: Database, hold: CorrectionRow, error: unknown): void {
  const e = JSON.parse(hold.evidence) as CorrectionEvidence;
  e.lastError = error instanceof CorrectionRefusal ? error.code : "error";
  e.deferred = "unavailable";
  e.updated = Date.now();
  db.run("UPDATE delivery_corrections SET evidence=? WHERE authorization=?", [
    JSON.stringify(e),
    hold.authorization,
  ]);
}

function intake(_entry: CorrectionEntry): boolean {
  return false;
}

function held(_hold: CorrectionRow, _now: number): boolean {
  return true;
}

export function correct(
  db: Database,
  storage: string,
  q: { id: string },
  row: { state: string } | undefined,
  rt: CorrectionRuntime | undefined,
): boolean {
  let hold: CorrectionRow | undefined;
  let known = false;
  try {
    hold = correctionsTable(db) ? frozen(db, q.id) : undefined;
    known = true;
    if (hold) return !rt || held(hold, rt.now());
    if (!rt || row?.state !== "failed") return false;
    const now = rt.now();
    const entry = rt.load(storage, now).find((e) => e.job === q.id);
    return entry !== undefined && intake(entry);
  } catch (error) {
    if (known && !hold) return false;
    // Unknown or frozen: observing the original could see a moved head and record it as changed.
    try {
      if (hold) recordError(db, hold, error);
    } catch {
      // The error is already being contained; the next tick retries the record.
    }
    return true;
  }
}

export type WithCorrection<T> = T & { correction?: CorrectionEvidence };

export function correctionStatus<T extends { id: string }>(
  db: Database,
  rows: T[],
): WithCorrection<T>[] {
  if (!correctionsTable(db)) return rows;
  return rows.map((row) => {
    const latest = corrections(db, row.id).at(-1);
    if (!latest) return row;
    const {
      finding: _f,
      regression: _r,
      ...correction
    } = JSON.parse(latest.evidence) as CorrectionEvidence;
    return { ...row, correction };
  });
}
