import type { Database } from "bun:sqlite";

import { join } from "node:path";

import type {
  CorrectionPush,
  CorrectionTarget,
  Inspection,
  Publication,
} from "./delivery-correction-github.js";
import type { CorrectionEntry, Original } from "./delivery-correction-policy.js";
import type { Held, observeDraft } from "./delivery-github.js";
import type { Policy } from "./delivery-policy.js";
import type { reviewCandidate } from "./delivery-review.js";

import {
  authorizationDigest,
  correctionRequest,
  originalProof,
  originalRow,
  requestId,
} from "./delivery-correction-policy.js";
import { hookBin, verifyHooks } from "./delivery-policy.js";
import { reviewFiles } from "./delivery-review.js";
import {
  candidate,
  type Candidate,
  commitWithHooks,
  diff,
  git,
  hash,
  intact,
  type Queued,
  recordedReviewer,
  requireProof,
  stageCorrection,
} from "./delivery-tree.js";

export interface CorrectionRuntime {
  load: (storage: string, now: number) => CorrectionEntry[];
  inspect: (input: CorrectionTarget) => Inspection;
  publish: (input: CorrectionPush, stillAuthorized: () => boolean) => Publication;
  now: () => number;
}

interface Lease {
  ready: () => boolean;
  release: () => Promise<void>;
}

export interface CorrectionHost {
  validate: (p: Policy) => void;
  accept: (code: string, suite: string) => boolean;
  submit?: (request: unknown, lane: string) => string;
  review: typeof reviewCandidate;
  idle?: (agent: string) => Promise<boolean>;
  gates: (p: Policy, cwd: string, admit: () => void) => void;
  acquire: () => Promise<Lease | null>;
  observe?: typeof observeDraft;
  correction?: CorrectionRuntime;
}

export type CorrectionEvidence = Record<string, unknown> & {
  state: string;
  updated: number;
  pushAttempt?: true;
  deferred?: string;
  lastError?: string;
  ciFailure?: Held["ciFailure"];
};

export interface Step {
  db: Database;
  storage: string;
  p: Policy;
  q: Queued;
  row: Original;
  host: CorrectionHost;
  rt: CorrectionRuntime;
  now: number;
  authorization: string;
  child: string;
  e: CorrectionEvidence;
}

export interface Bound {
  entry: CorrectionEntry;
  original: Candidate;
  child: Candidate;
  handoff: string;
}

export class CorrectionStop extends Error {
  constructor(readonly code: string) {
    super("Correction " + code);
  }
}

export class Deferred extends Error {
  constructor(readonly reason: "capacity" | "unavailable") {
    super("Correction deferred");
  }
}

export function appendEvent(
  db: Database,
  authorization: string,
  from: string | null,
  to: string,
  reason: string,
): void {
  db.run("INSERT INTO delivery_correction_events VALUES(NULL,?,?,?,?,?)", [
    authorization,
    Date.now(),
    from,
    to,
    reason,
  ]);
}

export function liveDigest(
  rt: CorrectionRuntime,
  storage: string,
  job: string,
  now: number,
): string | undefined {
  return liveEntry(rt, storage, job, now)?.[1];
}

function liveEntry(
  rt: CorrectionRuntime,
  storage: string,
  job: string,
  now: number,
): [CorrectionEntry, string] | undefined {
  try {
    const live = rt.load(storage, now).find((e) => e.job === job);
    return live && [live, authorizationDigest(live)];
  } catch {
    return undefined;
  }
}

export function correctionTarget(
  p: Policy,
  row: Original,
  check: string,
  commit: string,
): CorrectionTarget {
  return {
    cwd: p.root,
    repo: p.repo,
    baseBranch: p.baseBranch,
    branch: row.branch,
    failed: commit,
    login: p.login,
    check,
    requiredChecks: p.requiredChecks ?? [],
    number: row.number ?? 0,
    url: row.url ?? "",
  };
}

export function keep(s: Step): void {
  s.e.updated = Date.now();
  s.db.run("UPDATE delivery_corrections SET evidence=? WHERE authorization=?", [
    JSON.stringify(s.e),
    s.authorization,
  ]);
}

export function persist(s: Step, state: string, reason: string): void {
  const from = s.e.state;
  s.e.state = state;
  s.db
    .transaction(() => {
      keep(s);
      appendEvent(s.db, s.authorization, from, state, reason);
    })
    .immediate();
}

export function bound(s: Step): Bound {
  s.host.validate(s.p);
  const live = liveEntry(s.rt, s.storage, s.q.id, s.now);
  if (live?.[1] !== s.authorization) throw new CorrectionStop("revoked");
  const row = originalRow(s.db, s.q.id);
  requireProof(
    row?.state === "failed" &&
      row.commit === s.e.failedCommit &&
      originalProof(row) === s.e.originalProof,
  );
  const original = candidate(s.storage, s.q, s.p);
  const childQ = s.db
    .query<
      Queued,
      [string]
    >("SELECT j.*,p.rule FROM jobs j LEFT JOIN pickups p ON p.job=j.id WHERE j.id=? AND j.state='completed'")
    .get(s.child);
  requireProof(childQ && original.binding === s.e.originalBinding);
  const child = candidate(s.storage, childQ, s.p);
  requireProof(
    !child.hasCompanion &&
      child.target === original.target &&
      child.job.base === original.job.base &&
      childQ.agent === s.q.agent &&
      recordedReviewer(original.seat, String(s.e.reviewer)) &&
      (s.e.binding === undefined || s.e.binding === child.binding) &&
      requestId(correctionRequest(s.q.request, original.code, live[0])) === s.child,
  );
  return { entry: live[0], original, child, handoff: childQ.handoff_id };
}

export function identity(s: Step): Inspection {
  let inspection: Inspection;
  try {
    inspection = s.rt.inspect(correctionTarget(s.p, s.row, String(s.e.check), s.row.commit ?? ""));
  } catch {
    throw new Deferred("unavailable");
  }
  const { state } = inspection.pr;
  if (state === "CLOSED") throw new CorrectionStop("closed");
  if (state === "MERGED") throw new CorrectionStop("merged");
  if (inspection.verdict === "edited") throw new CorrectionStop("edited");
  return inspection;
}

export function remote(s: Step, strict: boolean): void {
  const { verdict, branchHead } = identity(s);
  if (verdict === "stale" || branchHead !== s.e.failedCommit) throw new CorrectionStop("stale");
  if (strict && verdict !== "eligible" && verdict !== "wait") throw new CorrectionStop(verdict);
}

function fourWay(s: Step, b: Bound): void {
  const { accept } = s.host;
  const old = b.original.code;
  const next = b.child.code;
  const r = {
    digest: hash(b.entry.regression),
    acceptanceOld: accept(old, b.original.acceptance),
    regressionOld: accept(old, b.entry.regression),
    regressionNew: accept(next, b.entry.regression),
    acceptanceNew: accept(next, b.original.acceptance),
    at: Date.now(),
  };
  s.e.regression = r;
  if (!r.acceptanceOld) throw new CorrectionStop("blocked");
  if (r.regressionOld || !r.regressionNew || !r.acceptanceNew)
    throw new CorrectionStop("regression-invalid");
}

export function tree(s: Step): string {
  return join(s.storage, "scoped-work", "trees", s.child);
}

async function review(s: Step, b: Bound): Promise<void> {
  const { e, row } = s;
  const { idle } = s.host;
  const reviewerIdle = async (): Promise<void> => {
    if (idle && !(await idle(String(e.reviewer)).catch(() => false)))
      throw new Deferred("capacity");
  };
  await reviewerIdle();
  const staged = stageCorrection(
    s.storage,
    s.p,
    s.child,
    {
      base: row.base,
      commit: String(e.failedCommit),
      digest: row.digest,
      candidate: row.candidate,
    },
    b.child,
  );
  fourWay(s, b);
  e.digest = staged.digest;
  const input = {
    project_id: s.q.project_id,
    agent: String(e.reviewer),
    base: row.base,
    diff: staged.patch,
    context: staged.context,
    digest: staged.digest,
    instruction: b.child.job.instruction,
  };
  reviewFiles(input);
  await reviewerIdle();
  persist(s, "reviewing", "review:" + staged.digest);
  try {
    const result = await s.host.review(s.storage, input, (handoff) => {
      requireProof(
        !e.review &&
          handoff &&
          handoff !== e.implementation &&
          handoff !== row.review &&
          handoff !== row.implementation,
      );
      e.review = handoff;
      keep(s);
    });
    requireProof(
      e.review &&
        result.handoff_id === e.review &&
        result.agent === e.reviewer &&
        result.digest === staged.digest,
    );
    e.verdict = result.verdict;
  } catch {
    throw new CorrectionStop("uncertain");
  }
  if (e.verdict === "revise") throw new CorrectionStop("revise");
  requireProof(e.verdict === "approve");
  persist(s, "approved", "review:" + e.review);
}

export function admission(lease: Lease | null): () => void {
  return (): void => {
    try {
      if (lease?.ready()) return;
    } catch {
      // A missing sample defers; it never invalidates completed work.
    }
    throw new Deferred("capacity");
  };
}

function verify(s: Step, admit: () => void): void {
  const { e, row } = s;
  const cwd = tree(s);
  const digest = String(e.digest);
  const failed = String(e.failedCommit);
  const check = (): Bound => {
    const b = bound(s);
    intact(cwd, row.base, digest, undefined, failed);
    remote(s, false);
    return b;
  };
  const b = check();
  fourWay(s, b);
  try {
    s.host.gates(s.p, cwd, admit);
  } catch (error) {
    if (error instanceof Deferred) throw error;
    throw new CorrectionStop("rejected");
  }
  check();
  e.verified = digest;
  e.verification = hash(
    JSON.stringify([
      digest,
      row.base,
      failed,
      hash(b.original.acceptance),
      hash(b.entry.regression),
      s.p.commands,
    ]),
  );
  persist(s, "verified", "gates:" + digest);
}

function commit(s: Step, admit: () => void): void {
  const { e, row } = s;
  const cwd = tree(s);
  const digest = String(e.digest);
  const failed = String(e.failedCommit);
  const b = bound(s);
  if (git(cwd, "rev-parse", "HEAD").trim() === failed) {
    intact(cwd, row.base, digest, undefined, failed);
    remote(s, false);
    if (s.host.accept(b.original.code, b.entry.regression))
      throw new CorrectionStop("regression-invalid");
    verifyHooks(cwd);
    admit();
    try {
      commitWithHooks(cwd, hookBin(s.p), "fix: correct scoped change for failing required check");
    } catch {
      throw new CorrectionStop("rejected");
    }
  }
  const head = git(cwd, "rev-parse", "HEAD").trim();
  intact(cwd, row.base, digest, head, failed);
  requireProof(git(cwd, "diff", "--name-only", failed, head).trim() === b.child.target);
  e.incrementalDigest = hash(diff(cwd, failed, head));
  e.commit = head;
  persist(s, "committed", "commit:" + head);
}

async function steps(s: Step): Promise<void> {
  const { e } = s;
  if (e.state === "executing") {
    const b = bound(s);
    remote(s, true);
    e.implementation = b.handoff;
    e.candidate = b.child.sha;
    e.binding = b.child.binding;
    persist(s, "staged", "child:" + s.child);
  }
  if (e.state === "staged") await review(s, bound(s));
  if (e.state !== "approved" && e.state !== "verified") return;
  remote(s, false);
  const lease = await s.host.acquire().catch(() => null);
  try {
    const admit = admission(lease);
    admit();
    if (e.state === "approved") verify(s, admit);
    commit(s, admit);
  } finally {
    await lease?.release();
  }
}

export async function proceed(s: Step): Promise<boolean> {
  delete s.e.deferred;
  try {
    await steps(s);
    return true;
  } catch (error) {
    if (error instanceof Deferred) {
      s.e.deferred = error.reason;
      keep(s);
      return true;
    }
    const code = error instanceof CorrectionStop ? error.code : "invalid";
    persist(s, code, "stop:" + code);
    return false;
  }
}
