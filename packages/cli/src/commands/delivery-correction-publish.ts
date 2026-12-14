import type { CorrectionPush, Publication } from "./delivery-correction-github.js";

import { CorrectionRefusal } from "./delivery-correction-github.js";
import {
  admission,
  bound,
  CorrectionStop,
  correctionTarget,
  Deferred,
  identity,
  keep,
  liveDigest,
  persist,
  remote,
  type Step,
  tree,
} from "./delivery-correction-steps.js";
import { type HeldObservation, observeHeld } from "./delivery-github.js";
import { hookBin, verifyHooks } from "./delivery-policy.js";
import { intact } from "./delivery-tree.js";

const ceiling = 30 * 60_000;

function input(s: Step): CorrectionPush {
  const { e, p, row } = s;
  return {
    ...correctionTarget(p, row, String(e.check), String(e.failedCommit)),
    base: row.base,
    child: String(e.commit),
    hookBin: hookBin(p),
  };
}

function stillAuthorized(s: Step): boolean {
  try {
    s.host.validate(s.p);
    return liveDigest(s.rt, s.storage, s.q.id, s.rt.now()) === s.authorization;
  } catch {
    return false;
  }
}

function settle(s: Step, result: Publication): void {
  const { e } = s;
  if (result.status === "syncing") {
    e.syncAt ??= s.now;
    if (e.state === "syncing") keep(s);
    else persist(s, "syncing", "sync:" + String(e.commit));
    return;
  }
  e.ci = result.status;
  if (result.status === "failed") e.ciFailure = { at: s.now, latest: "failed" };
  persist(s, result.status, "ci:" + result.status);
}

async function push(s: Step): Promise<void> {
  const { e, row } = s;
  const commit = String(e.commit);
  const failed = String(e.failedCommit);
  const { branchHead, verdict } = identity(s);
  // A push whose response was lost already landed: recognizing it mutates nothing,
  // so it needs no live authorization, only a truthful record of it.
  if (e.state === "pushing" && branchHead === commit) {
    if (!stillAuthorized(s)) e.authorizationAtRecognition = "revoked";
    settle(
      s,
      s.rt.publish(input(s), () => false),
    );
    return;
  }
  if (branchHead !== failed) throw new CorrectionStop("changed");
  if (verdict === "stale") throw new CorrectionStop("stale");
  const lease = await s.host.acquire().catch(() => null);
  try {
    const admit = admission(lease);
    admit();
    bound(s);
    const cwd = tree(s);
    intact(cwd, row.base, String(e.digest), commit, failed);
    verifyHooks(cwd);
    admit();
    if (e.state === "committed") {
      e.pushAttempt = true;
      persist(s, "pushing", "push:" + commit);
    }
    settle(
      s,
      s.rt.publish(input(s), () => stillAuthorized(s)),
    );
  } finally {
    await lease?.release();
  }
}

function sync(s: Step): void {
  const { e } = s;
  if (s.now - Number(e.syncAt) > ceiling) {
    persist(s, "triage", "sync:ceiling");
    return;
  }
  if (identity(s).branchHead !== e.commit) throw new CorrectionStop("changed");
  settle(
    s,
    s.rt.publish(input(s), () => false),
  );
}

function observe(s: Step): void {
  const { e, p, row, host } = s;
  if (!host.observe) return;
  let state: HeldObservation;
  try {
    host.validate(p);
    state = host.observe({
      cwd: p.root,
      repo: p.repo,
      baseBranch: p.baseBranch,
      branch: row.branch,
      commit: String(e.commit),
      login: p.login,
      number: Number(e.number),
      url: String(e.url),
      requiredChecks: p.requiredChecks,
    });
  } catch {
    state = "unavailable";
  }
  if (e.state === "failed")
    observeHeld(e, state, (_, to) => {
      persist(s, to, "observe:" + state);
    });
  else if (state !== e.state) {
    if (state === "failed") e.ciFailure ??= { at: s.now, latest: "failed" };
    persist(s, state, "observe:" + state);
  }
}

export function watch(s: Step): boolean {
  try {
    remote(s, false);
    return true;
  } catch (error) {
    if (!(error instanceof CorrectionStop)) return true;
    persist(s, error.code, "stop:" + error.code);
    return false;
  }
}

export const published = new Set(["pending", "passed", "failed", "unavailable"]);

function stop(s: Step, error: unknown): void {
  const { e } = s;
  if (error instanceof CorrectionStop || error instanceof CorrectionRefusal) {
    persist(s, error.code, "stop:" + error.code);
    return;
  }
  if (error instanceof Deferred) e.deferred = error.reason;
  else if (e.state === "committed") {
    persist(s, "invalid", "stop:invalid");
    return;
  } else {
    e.lastError = "error";
    e.deferred = "unavailable";
  }
  keep(s);
}

export async function publication(s: Step): Promise<void> {
  const { e } = s;
  delete e.deferred;
  try {
    if (e.state === "committed" || e.state === "pushing") await push(s);
    else if (e.state === "syncing") sync(s);
    else if (published.has(e.state)) observe(s);
  } catch (error) {
    stop(s, error);
  }
}
