import type { Database } from "bun:sqlite";

import { getJobResourceEnv } from "@penumbra/config";
import { HeavyJobLock } from "@penumbra/core";
import { Database as Lock } from "bun:sqlite";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import type { Policy } from "./delivery-policy.js";
import type { reviewCandidate } from "./delivery-review.js";

import { checkCandidate } from "./chain-implement.js";
import { inspectCorrection, publishCorrection } from "./delivery-correction-github.js";
import { correctionChild, loadCorrections } from "./delivery-correction-policy.js";
import {
  correct,
  type CorrectionRuntime,
  correctionStatus,
  type WithCorrection,
} from "./delivery-correction.js";
import {
  commands,
  type DraftInput,
  type HeldObservation as Observation,
  observeDraft,
  observeHeld,
  preflight,
  publishDraft as publish,
  type publishDraft,
} from "./delivery-github.js";
import {
  deliveryPolicies,
  hookBin,
  runGates,
  validatePolicy,
  verifyHooks,
} from "./delivery-policy.js";
import { reviewCandidate as review } from "./delivery-review.js";
import { revise, revisionParent } from "./delivery-revision.js";
import {
  candidate,
  type Candidate,
  commitWithHooks,
  git,
  hash,
  intact,
  prepare,
  type Queued,
  recordedReviewer,
  requireProof,
  reviewSeat,
  StaleCompanion,
} from "./delivery-tree.js";
import { poolIdle } from "./pool-busy.js";

interface Capacity {
  ready: () => boolean;
  release: () => Promise<void>;
}

class Deferred extends Error {}

async function acquireCapacity(): Promise<Capacity | null> {
  const lock = new HeavyJobLock({ path: getJobResourceEnv().heavyLockPath });
  const lease = await lock.acquire({ timeoutMs: 1000, requireCrossProcess: true });
  if (!lease) return null;
  return {
    release: () => lease.release(),
    ready: (): boolean => {
      if (!lease.crossProcessHeld?.() || process.platform !== "darwin") return false;
      const result = Bun.spawnSync(
        ["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"],
        {
          env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
          stdin: "ignore",
          timeout: 2000,
        },
      );
      return result.success && result.stdout.toString().trim() === "1";
    },
  };
}

export interface Runtime {
  acquire: () => Promise<Capacity | null>;
  submit?: (request: unknown, lane: string) => string;
  validate: (p: Policy) => void;
  head: (p: Policy) => string;
  accept: (code: string, suite: string) => boolean;
  gates: (p: Policy, cwd: string, admit: () => void) => void;
  review: typeof reviewCandidate;
  idle?: (agent: string) => Promise<boolean>;
  observe?: typeof observeDraft;
  publish: (input: DraftInput) => ReturnType<typeof publishDraft>;
  correction?: CorrectionRuntime;
}

interface RecordState {
  id: string;
  project_id: string;
  repo: string;
  base: string;
  branch: string;
  state: string;
  updated: number;
  implementation: string;
  executor?: string;
  sourceBase?: string;
  verification?: string;
  candidate: string;
  binding: string;
  digest: string;
  reviewer: string;
  revision?: string;
  review?: string;
  verdict?: string;
  verified?: string;
  commit?: string;
  number?: number;
  url?: string;
  deferred?: "capacity";
  ciFailure?: { at: number; latest: "pending" | "passed" | "failed" | "unavailable" };
}
function init(db: Database): void {
  db.run(
    "CREATE TABLE IF NOT EXISTS deliveries(job TEXT PRIMARY KEY REFERENCES jobs(id), identity TEXT UNIQUE NOT NULL, evidence TEXT NOT NULL)",
  );
}
export function deliveryStatus(db: Database): WithCorrection<RecordState>[] {
  init(db);
  const rows = db
    .query<{ evidence: string }, []>("SELECT evidence FROM deliveries ORDER BY rowid DESC")
    .all()
    .map((row) => JSON.parse(row.evidence) as RecordState);
  return correctionStatus(db, rows);
}
const terminal = new Set([
  "duplicate",
  "pending",
  "passed",
  "closed",
  "merged",
  "changed",
  "unavailable",
  "failed",
  "revise",
  "rejected",
  "invalid",
  "reviewing",
  "uncertain",
  "blocked",
]);
function observeOrSkip(
  row: RecordState | undefined,
  p: Policy,
  rt: Runtime,
  save: (row: RecordState, state: string) => void,
): boolean {
  if (
    row?.number &&
    row.url &&
    row.commit &&
    rt.observe &&
    ["passed", "pending", "unavailable", "failed"].includes(row.state)
  ) {
    let state: Observation;
    try {
      rt.validate(p);
      requireProof(
        row.repo === p.repo &&
          row.project_id === p.project_id &&
          row.verified === row.digest &&
          row.verdict === "approve",
      );
      state = rt.observe({
        cwd: p.root,
        repo: p.repo,
        baseBranch: p.baseBranch,
        branch: row.branch,
        commit: row.commit,
        login: p.login,
        number: row.number,
        url: row.url,
        requiredChecks: p.requiredChecks,
      });
    } catch {
      state = "unavailable";
    }
    if (row.state === "failed") observeHeld(row, state, save);
    else if (state !== row.state) save(row, state);
    return true;
  }
  return row !== undefined && terminal.has(row.state);
}

function saveDelivery(db: Database, id: string, r: RecordState, state: string): void {
  r.state = state;
  r.updated = Date.now();
  if (state === "failed") r.ciFailure ??= { at: r.updated, latest: "failed" };
  const key = state === "duplicate" ? "duplicate:" + id : hash(JSON.stringify([r.repo, r.digest]));
  db.run(
    "INSERT INTO deliveries VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET evidence=excluded.evidence,identity=excluded.identity",
    [id, key, JSON.stringify(r)],
  );
}

function guardCapacity(lease: Capacity | null): () => void {
  return (): void => {
    try {
      if (lease?.ready()) return;
    } catch {
      // A missing sample must not invalidate a completed review.
    }
    throw new Deferred();
  };
}

function saveFailure(
  row: RecordState,
  error: unknown,
  failure: string,
  save: (row: RecordState, state: string) => void,
  fresh = false,
): void {
  if (error instanceof Deferred) {
    row.deferred = "capacity";
    save(row, row.state);
  } else save(row, fresh && error instanceof StaleCompanion ? "companion-stale" : failure);
}

const restarts = new Set(["awaiting-access", "awaiting-review", "companion-stale"]);
function restartable(row: RecordState | undefined): RecordState | undefined {
  return row && restarts.has(row.state) ? undefined : row;
}

// Checked before any record of a review exists, so deferral never fences the job.
async function reviewerIdle(rt: Runtime, agent: string): Promise<void> {
  if (rt.idle && !(await rt.idle(agent).catch(() => false))) throw new Deferred();
}

async function advance(
  db: Database,
  storage: string,
  p: Policy,
  q: Queued,
  rt: Runtime,
): Promise<void> {
  const old = db
    .query<{ evidence: string }, [string]>("SELECT evidence FROM deliveries WHERE job=?")
    .get(q.id);
  let row = old ? (JSON.parse(old.evidence) as RecordState) : undefined;
  const save = (r: RecordState, state: string): void => {
    saveDelivery(db, q.id, r, state);
  };
  if ((await correct(db, storage, p, q, row, rt)) || observeOrSkip(row, p, rt, save)) return;
  delete row?.deferred;
  row = restartable(row);
  let failure = "blocked";
  let lease: Capacity | null = null;
  try {
    rt.validate(p);
    const c = candidate(storage, q, p);
    const stillBound = (): void => {
      rt.validate(p);
      const current = db
        .query<
          Queued,
          [string]
        >("SELECT j.*,p.rule FROM jobs j LEFT JOIN pickups p ON j.id=p.job WHERE j.id=? AND j.state='completed'")
        .get(q.id);
      requireProof(current && candidate(storage, current, p).binding === c.binding);
    };
    if (!row) {
      // A config-read failure while selecting the reviewer must stay restartable,
      // so it never fences the delivery in the terminal "blocked" state.
      failure = "awaiting-review";
      // The selected reviewer is recorded with the review evidence here; later
      // ticks never recompute it from live config.
      const reviewer = reviewSeat(c.seat);
      await reviewerIdle(rt, reviewer);
      failure = "awaiting-access";
      const base = rt.head(p);
      failure = "blocked";
      requireProof(rt.accept(c.code, c.acceptance));
      const { patch, context } = prepare(storage, p, q.id, c, base);
      const digest = hash(patch);
      const identity = hash(JSON.stringify([p.repo, digest]));
      const r = start(q, p, c, base, identity, digest, reviewer);
      if (db.query("SELECT 1 FROM deliveries WHERE identity=?").get(identity)) {
        save(r, "duplicate");
        return;
      }
      failure = "awaiting-review";
      await reviewerIdle(rt, r.reviewer);
      row = r;
      failure = "uncertain";
      save(r, "reviewing");
      await obtainReview(r, c, q, storage, patch, context, rt, save, db, p);
      if (r.verdict !== "approve") return;
    }
    failure = "invalid";
    requireProof(
      row.binding === c.binding &&
        row.verdict === "approve" &&
        recordedReviewer(c.seat, row.reviewer) &&
        row.review &&
        row.review !== row.implementation,
    );
    lease = await rt.acquire().catch(() => null);
    const admit = guardCapacity(lease);
    admit();
    const cwd = join(storage, "scoped-work", "trees", q.id);
    const { base, digest } = row;
    if (row.state === "approved") {
      stillBound();
      intact(cwd, base, digest);
      failure = "approved";
      const remote = rt.head(p);
      failure = "invalid";
      requireProof(remote === base);
      failure = "rejected";
      requireProof(rt.accept(c.code, c.acceptance));
      rt.gates(p, cwd, admit);
      failure = "invalid";
      stillBound();
      intact(cwd, base, digest);
      rt.validate(p);
      failure = "approved";
      const final = rt.head(p);
      failure = "invalid";
      requireProof(final === base);
      row.verified = digest;
      row.verification = hash(JSON.stringify([digest, base, c.acceptance, p.commands]));
      save(row, "verified");
    }
    requireProof(row.verified === digest);
    commitVerified(
      row,
      cwd,
      stillBound,
      () => rt.head(p),
      (state) => {
        failure = state;
      },
      save,
      c.b.title,
      hookBin(p),
      admit,
    );
    requireProof(row.commit);
    intact(cwd, base, digest, row.commit);
    stillBound();
    rt.validate(p);
    failure = row.state;
    admit();
    publishVerified(row, p, c, rt, cwd, save);
  } catch (error) {
    saveFailure(row ?? unstarted(q, p, failure), error, failure, save, !row);
  } finally {
    await lease?.release();
  }
}
export async function deliver(
  db: Database,
  storage: string,
  policies: Policy[],
  rt: Runtime,
): Promise<void> {
  init(db);
  // The separate SQLite lock spans external operations without stalling queue writers.
  const lock = new Lock(join(storage, "scoped-work/delivery-lock.sqlite"), { create: true });
  try {
    try {
      lock.run("BEGIN IMMEDIATE");
    } catch {
      return;
    }
    const jobs = db
      .query<
        Queued,
        []
      >("SELECT j.*,p.rule FROM jobs j LEFT JOIN pickups p ON p.job=j.id WHERE j.state='completed' AND j.agent LIKE '%-executor-acp' ORDER BY j.rowid")
      .all();
    for (const p of policies) {
      for (const q of jobs) {
        if (!authorized(db, p, q, jobs)) continue;
        await advance(db, storage, p, q, rt);
      }
    }
  } finally {
    lock.close();
  }
}
export { observeHeld };
export function scheduledRuntime(storage: string, submit: NonNullable<Runtime["submit"]>): Runtime {
  const idle = poolIdle(storage);
  return {
    ...(idle ? { idle } : {}),
    submit,
    validate: (p): void => {
      validatePolicy(p);
      requireProof(
        deliveryPolicies(storage).some((current) => JSON.stringify(current) === JSON.stringify(p)),
      );
    },
    head: (p) => preflight({ ...p, cwd: p.root }),
    accept: (code, suite) => checkCandidate(code, suite, []),
    gates: runGates,
    acquire: acquireCapacity,
    review,
    publish,
    observe: observeDraft,
    correction: {
      load: loadCorrections,
      now: () => Date.now(),
      inspect: (input) => inspectCorrection(input),
      publish: (input, still) =>
        publishCorrection(input, commands(input.cwd, input.hookBin), still),
    },
  };
}
export async function schedule(
  db: Database,
  root: string,
  submit: NonNullable<Runtime["submit"]>,
): Promise<ReturnType<typeof deliveryStatus>> {
  const storage = realpathSync(root);
  await deliver(db, storage, deliveryPolicies(storage), scheduledRuntime(storage, submit));
  return deliveryStatus(db);
}

async function obtainReview(
  r: RecordState,
  c: Candidate,
  q: Queued,
  storage: string,
  patch: string,
  context: string,
  rt: Runtime,
  save: (r: RecordState, state: string) => void,
  db: Database,
  p: Policy,
): Promise<void> {
  const { base, digest } = r;
  const result = await rt.review(
    storage,
    {
      project_id: q.project_id,
      agent: r.reviewer,
      base,
      diff: patch,
      context,
      digest,
      instruction: c.job.instruction,
    },
    (handoff) => {
      requireProof(!r.review && handoff && handoff !== r.implementation);
      r.review = handoff;
      save(r, "reviewing");
    },
  );
  requireProof(
    r.review &&
      result.handoff_id === r.review &&
      result.agent === r.reviewer &&
      result.digest === digest,
  );
  r.verdict = result.verdict;
  if (result.verdict === "revise") {
    rt.validate(p);
    db.transaction(() => {
      const submit = rt.submit;
      if (
        submit &&
        !c.hasCompanion &&
        git(p.root, "rev-parse", "HEAD").trim() === c.job.base &&
        candidate(storage, q, p).binding === c.binding
      ) {
        r.revision = revise(db, q.id, JSON.parse(q.request), c.code, result.reason, (next) =>
          submit(next, q.lane),
        );
      }
      save(r, "revise");
    }).immediate();
    return;
  }
  requireProof(r.verdict === "approve");
  save(r, "approved");
}

function publishVerified(
  row: RecordState,
  p: Policy,
  c: Candidate,
  rt: Runtime,
  cwd: string,
  save: (r: RecordState, state: string) => void,
): void {
  const { base, digest, branch } = row;
  requireProof(row.commit);
  verifyHooks(cwd);
  const draft = rt.publish({
    requiredChecks: p.requiredChecks,
    hookBin: hookBin(p),
    expected: row.number && row.url ? { number: row.number, url: row.url } : undefined,
    cwd,
    repo: p.repo,
    baseBranch: p.baseBranch,
    base,
    branch,
    commit: row.commit,
    title: c.b.title,
    login: p.login,
    body: [
      ...(c.b.prBody ? [c.b.prBody] : []),
      "Implements the scoped change in `" + c.target + "`.",
      "Verified commit `" + row.commit + "` against `" + base + "`.",
      "Isolated acceptance, independent diff review and repository checks passed.",
      "Reviewed diff SHA-256 `" + digest + "`.",
      "Pending human review. No automatic merge.",
    ].join("\n\n"),
  });
  requireProof(!row.number || (row.number === draft.number && row.url === draft.url));
  row.number = draft.number;
  row.url = draft.url;
  save(row, draft.ci);
}

function unstarted(q: Queued, p: Policy, failure: string): RecordState {
  const blocked: RecordState = {
    id: q.id,
    project_id: q.project_id,
    repo: p.repo,
    base: "",
    branch: "",
    state: failure,
    updated: Date.now(),
    implementation: q.handoff_id,
    candidate: "",
    binding: "",
    digest: q.id,
    reviewer: "",
  };
  return blocked;
}

function authorized(db: Database, p: Policy, q: Queued, jobs: Queued[]): boolean {
  if (q.project_id !== p.project_id || correctionChild(db, q.id)) return false;
  const parent = revisionParent(db, q.id);
  if (
    parent &&
    !db
      .query(
        "SELECT 1 FROM deliveries WHERE job=? AND json_extract(evidence,'$.state')='revise' AND json_extract(evidence,'$.verdict')='revise' AND json_extract(evidence,'$.revision')=?",
      )
      .get(parent, q.id)
  )
    return false;
  const source = parent ? jobs.find((j) => j.id === parent && j.project_id === q.project_id) : q;
  return (
    !!source && (p.jobs.includes(source.id) || !!(source.rule && p.rules.includes(source.rule)))
  );
}

function start(
  q: Queued,
  p: Policy,
  c: Candidate,
  base: string,
  identity: string,
  digest: string,
  reviewer: string,
): RecordState {
  const r: RecordState = {
    id: q.id,
    project_id: q.project_id,
    repo: p.repo,
    base,
    branch: "feat/scoped-" + identity.slice(0, 32),
    state: "reviewing",
    updated: Date.now(),
    implementation: q.handoff_id,
    executor: q.agent,
    sourceBase: c.job.base,
    candidate: c.sha,
    binding: c.binding,
    digest,
    reviewer,
  };
  return r;
}

function commitVerified(
  row: RecordState,
  cwd: string,
  stillBound: () => void,
  head: () => string,
  failure: (state: string) => void,
  save: (row: RecordState, state: string) => void,
  title: string,
  bin: string,
  admit: () => void,
): void {
  const { base, digest } = row;
  if (row.state === "verified") {
    stillBound();
    if (git(cwd, "rev-parse", "HEAD").trim() === base) {
      intact(cwd, base, digest);
      failure("verified");
      const current = head();
      failure("invalid");
      requireProof(current === base);
      failure("rejected");
      verifyHooks(cwd);
      admit();
      commitWithHooks(cwd, bin, title);
    }
    failure("invalid");
    const commit = git(cwd, "rev-parse", "HEAD").trim();
    intact(cwd, base, digest, commit);
    row.commit = commit;
    save(row, "committed");
  }
}
