import type { Database } from "bun:sqlite";

import type { CorrectionEntry, Original } from "./delivery-correction-policy.js";
import type { Policy } from "./delivery-policy.js";

import { CorrectionRefusal } from "./delivery-correction-github.js";
import {
  authorizationDigest,
  correctionRequest,
  correctionsTable,
  originalProof,
  originalRow,
  requestId,
  validEntry,
} from "./delivery-correction-policy.js";
import { publication, published, watch } from "./delivery-correction-publish.js";
import {
  appendEvent,
  type CorrectionEvidence,
  type CorrectionHost,
  type CorrectionRuntime,
  correctionTarget,
  liveDigest,
  proceed,
} from "./delivery-correction-steps.js";
import { candidate, git, hash, type Queued, requireProof } from "./delivery-tree.js";

export type { CorrectionEvidence, CorrectionHost, CorrectionRuntime };

interface CorrectionRow {
  authorization: string;
  child: string | null;
  evidence: string;
}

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
function holds(r: CorrectionRow): boolean {
  const e = JSON.parse(r.evidence) as CorrectionEvidence;
  return e.pushAttempt === true || (r.child !== null && active.has(e.state));
}

function frozen(db: Database, job: string): CorrectionRow | undefined {
  return corrections(db, job).find(holds);
}

function recordError(db: Database, hold: CorrectionRow, error: unknown): void {
  const current = db
    .query<
      { evidence: string },
      [string]
    >("SELECT evidence FROM delivery_corrections WHERE authorization=?")
    .get(hold.authorization);
  const e = JSON.parse(current?.evidence ?? hold.evidence) as CorrectionEvidence;
  e.lastError = error instanceof CorrectionRefusal ? error.code : "error";
  e.deferred = "unavailable";
  e.updated = Date.now();
  db.run("UPDATE delivery_corrections SET evidence=? WHERE authorization=?", [
    JSON.stringify(e),
    hold.authorization,
  ]);
}

interface Intake {
  p: Policy;
  q: Queued;
  row: Original;
  entry: CorrectionEntry;
  host: CorrectionHost;
  rt: CorrectionRuntime;
  now: number;
}

function insert(db: Database, e: CorrectionEvidence, child: string | null, reason: string): void {
  initCorrections(db);
  db.run("INSERT INTO delivery_corrections VALUES(?,?,?,?)", [
    String(e.authorization),
    String(e.job),
    child,
    JSON.stringify(e),
  ]);
  appendEvent(db, String(e.authorization), null, e.state, reason);
}

function transition(db: Database, hold: CorrectionRow, state: string, reason: string): void {
  const e = JSON.parse(hold.evidence) as CorrectionEvidence;
  const from = e.state;
  e.state = state;
  e.updated = Date.now();
  db.transaction(() => {
    db.run("UPDATE delivery_corrections SET evidence=? WHERE authorization=?", [
      JSON.stringify(e),
      hold.authorization,
    ]);
    appendEvent(db, hold.authorization, from, state, reason);
  }).immediate();
}

function count(db: Database, sql: string, project: string, since: number): number {
  return db.query<{ n: number }, [string, number]>(sql).get(project, since)?.n ?? 0;
}

function limited(db: Database, project: string, now: number): boolean {
  const since = now - 86_400_000;
  const picked = count(
    db,
    "SELECT count(*) AS n FROM jobs JOIN pickups ON jobs.id=pickups.job WHERE jobs.project_id=? AND jobs.created>=?",
    project,
    since,
  );
  const corrected = correctionsTable(db)
    ? count(
        db,
        "SELECT count(*) AS n FROM delivery_corrections c JOIN jobs ON jobs.id=c.child WHERE jobs.project_id=? AND jobs.created>=?",
        project,
        since,
      )
    : 0;
  return picked + corrected >= 3;
}

function referenced(db: Database, id: string): boolean {
  const revisions = !!db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_revisions'")
    .get();
  return (
    !!db.query("SELECT 1 FROM deliveries WHERE job=?").get(id) ||
    (revisions &&
      !!db.query("SELECT 1 FROM delivery_revisions WHERE parent=?1 OR child=?1").get(id)) ||
    !!db.query("SELECT 1 FROM delivery_corrections WHERE child=?").get(id)
  );
}

function inspectHeld(x: Intake, commit: string): string {
  try {
    return x.rt.inspect(correctionTarget(x.p, x.row, x.entry.check, commit)).verdict;
  } catch {
    return "wait";
  }
}

function intake(db: Database, storage: string, x: Intake): boolean {
  const { p, q, row, entry, host } = x;
  const authorization = authorizationDigest(entry);
  if (
    correctionsTable(db) &&
    db.query("SELECT 1 FROM delivery_corrections WHERE authorization=?").get(authorization)
  )
    return false;
  host.validate(p);
  const c = candidate(storage, q, p);
  const e: CorrectionEvidence = {
    authorization,
    nonce: entry.nonce,
    job: q.id,
    project_id: p.project_id,
    repo: p.repo,
    number: row.number,
    url: row.url,
    branch: row.branch,
    base: row.base,
    failedCommit: entry.failedCommit,
    check: entry.check,
    originalProof: originalProof(row),
    originalBinding: row.binding,
    reviewer: row.reviewer,
    state: "refused",
    updated: Date.now(),
  };
  const refuse = (code: string): false => {
    e.refusal = code;
    db.transaction(() => {
      insert(db, e, null, "refused:" + code);
    }).immediate();
    return false;
  };
  if (
    !row.commit ||
    !row.number ||
    !row.url ||
    row.verdict !== "approve" ||
    row.verified !== row.digest ||
    row.binding !== c.binding ||
    !validEntry(db, entry, { policy: p, row, acceptance: c.acceptance })
  )
    return refuse("mismatch");
  if (row.ciFailure?.latest === "passed") return refuse("flaky");
  if (
    row.ciFailure?.latest !== "failed" ||
    git(p.root, "rev-parse", "HEAD").trim() !== c.job.base ||
    limited(db, p.project_id, x.now)
  )
    return false;
  const verdict = inspectHeld(x, row.commit);
  if (verdict === "wait") return false;
  if (verdict !== "eligible") return refuse(verdict);
  const old = git(p.root, "cat-file", "blob", row.commit + ":" + c.target);
  if (hash(old) !== row.candidate || old !== c.code) return refuse("mismatch");
  const request = correctionRequest(q.request, c.code, entry);
  if (Buffer.byteLength(String(request.instruction)) > 3000) return refuse("oversize");
  const acceptanceOld = host.accept(old, c.acceptance);
  if (!acceptanceOld) return refuse("environment");
  const regressionOld = host.accept(old, entry.regression);
  if (regressionOld) return refuse("regression-invalid");
  e.regression = { digest: hash(entry.regression), acceptanceOld, regressionOld, at: Date.now() };
  return submitCorrection(db, storage, x, e, request);
}

function submitCorrection(
  db: Database,
  storage: string,
  x: Intake,
  e: CorrectionEvidence,
  request: Record<string, unknown>,
): boolean {
  const submit = x.host.submit;
  if (!submit) return false;
  return db
    .transaction(() => {
      const current = originalRow(db, x.q.id);
      if (
        liveDigest(x.rt, storage, x.q.id, x.now) !== e.authorization ||
        current?.state !== "failed" ||
        current.commit !== e.failedCommit ||
        originalProof(current) !== e.originalProof ||
        limited(db, x.p.project_id, x.now)
      )
        return false;
      const expected = requestId(request);
      const taken =
        correctionsTable(db) &&
        db
          .query("SELECT 1 FROM delivery_corrections WHERE job=? AND child IS NOT NULL")
          .get(x.q.id);
      if (taken || db.query("SELECT 1 FROM jobs WHERE id=?").get(expected)) {
        e.refusal = "duplicate";
        insert(db, e, null, "refused:duplicate");
        return false;
      }
      const child = submit(request, x.q.lane);
      const job = db
        .query<
          { state: string; receipt: string | null; handoff_id: string | null },
          [string]
        >("SELECT state,receipt,handoff_id FROM jobs WHERE id=?")
        .get(child);
      initCorrections(db);
      requireProof(
        child === expected &&
          job?.state === "pending" &&
          job.receipt === null &&
          job.handoff_id === null &&
          !referenced(db, child),
      );
      e.state = "executing";
      e.child = child;
      insert(db, e, child, "submitted:" + child);
      return true;
    })
    .immediate();
}

type Held = Omit<Intake, "entry">;

function childOutcome(
  db: Database,
  storage: string,
  hold: CorrectionRow,
  x: Held,
  job: string,
): "running" | "completed" | "ended" {
  const child = db
    .query<{ state: string }, [string]>("SELECT state FROM jobs WHERE id=?")
    .get(String(hold.child))?.state;
  if (child === "pending" || child === "running") return "running";
  if (child === "completed") return child;
  if (child === "unconfirmed") transition(db, hold, "uncertain", "child:unconfirmed");
  else {
    const live = liveDigest(x.rt, storage, job, x.now) === hold.authorization;
    transition(db, hold, live ? "blocked" : "revoked", "child:" + (child ?? "missing"));
  }
  return "ended";
}

const posted = new Set(["committed", "pushing", "syncing", ...published]);

async function held(db: Database, storage: string, hold: CorrectionRow, x: Held): Promise<boolean> {
  const e = JSON.parse(hold.evidence) as CorrectionEvidence;
  if (!hold.child) return true;
  const s = { ...x, db, storage, authorization: hold.authorization, child: hold.child, e };
  if (e.state === "reviewing") {
    transition(db, hold, "uncertain", "review:replay");
    return false;
  }
  if (e.state === "executing") {
    const outcome = childOutcome(db, storage, hold, x, String(e.job));
    if (outcome === "running") return watch(s);
    if (outcome === "ended") return false;
  }
  if (posted.has(e.state)) {
    await publication(s);
    return e.pushAttempt === true || active.has(e.state);
  }
  if (!["executing", "staged", "approved", "verified"].includes(e.state)) return true;
  return await proceed(s);
}

function consider(db: Database, storage: string, x: Held): boolean {
  const entry = x.rt.load(storage, x.now).find((e) => e.job === x.q.id);
  return entry !== undefined && intake(db, storage, { ...x, entry });
}

async function settled(
  db: Database,
  storage: string,
  hold: CorrectionRow,
  x: Held,
): Promise<boolean> {
  const pushed = (JSON.parse(hold.evidence) as CorrectionEvidence).pushAttempt === true;
  const frozen = await held(db, storage, hold, x);
  // A pushed correction can never be followed by another child, but a new entry
  // still earns its truthful refusal rather than silence.
  if (frozen && pushed && x.row.state === "failed") consider(db, storage, x);
  return frozen;
}

export async function correct(
  db: Database,
  storage: string,
  p: Policy,
  q: Queued,
  row: Original | undefined,
  host: CorrectionHost,
): Promise<boolean> {
  const rt = host.correction;
  let hold: CorrectionRow | undefined;
  let known = false;
  try {
    hold = correctionsTable(db) ? frozen(db, q.id) : undefined;
    known = true;
    if (hold)
      return (
        !rt || !row || (await settled(db, storage, hold, { p, q, row, host, rt, now: rt.now() }))
      );
    if (!rt || row?.state !== "failed") return false;
    return consider(db, storage, { p, q, row, host, rt, now: rt.now() });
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
    const all = corrections(db, row.id);
    const latest = all.find(holds) ?? all.at(-1);
    if (!latest) return row;
    const {
      finding: _f,
      regression: _r,
      ...correction
    } = JSON.parse(latest.evidence) as CorrectionEvidence;
    return { ...row, correction };
  });
}
