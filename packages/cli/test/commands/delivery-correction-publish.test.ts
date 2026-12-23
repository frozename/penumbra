import { afterEach, expect, setSystemTime, test } from "bun:test";

import { CorrectionRefusal, type Publication } from "@src/commands/delivery-correction-github.js";

import {
  completeChild,
  correctionHarness,
  type CorrectionHarness,
  submitted,
} from "./support/correction-harness.js";
import { type Admission, cleanupFixtures } from "./support/delivery-fixture.js";

afterEach(() => {
  setSystemTime();
  cleanupFixtures();
});

interface Remote {
  pushes: string[];
  lose: boolean;
  lag: boolean;
  ci: Exclude<Publication["status"], "syncing">;
}

interface Committed {
  h: CorrectionHarness;
  failed: string;
  commit: string;
  before: string;
  observedAt: number;
  remote: Remote;
}

function simulate(h: CorrectionHarness): Remote {
  const remote: Remote = { pushes: [], lose: false, lag: false, ci: "pending" };
  h.publish = (input, stillAuthorized): Publication => {
    const head = h.branchHead ?? input.failed;
    let pushed = false;
    if (head === input.failed) {
      if (!stillAuthorized()) throw new CorrectionRefusal("revoked");
      remote.pushes.push(input.child);
      h.branchHead = input.child;
      pushed = true;
      if (remote.lose) throw new Error("connection reset");
    } else if (head !== input.child) throw new CorrectionRefusal("changed");
    return { status: remote.lag ? "syncing" : remote.ci, pushed };
  };
  return remote;
}

async function committed(): Promise<Committed> {
  const h = await correctionHarness();
  const before = h.original();
  const observedAt = h.observed.length;
  await submitted(h);
  completeChild(h);
  await h.tick();
  const e = h.correction();
  expect(e).toMatchObject({ state: "committed" });
  const failed = (JSON.parse(before) as { commit: string }).commit;
  return { h, failed, commit: String(e.commit), before, observedAt, remote: simulate(h) };
}

test("revoked at publication: an entry removed after committed is never pushed", async () => {
  const c = await committed();
  c.h.write();
  await c.h.tick();
  expect(c.h.correction()).toMatchObject({ state: "revoked" });
  expect(c.h.correction().pushAttempt).toBeUndefined();
  expect(c.h.calls.publish).toBe(0);
  expect(c.remote.pushes).toEqual([]);
  const observed = c.h.observed.length;
  await c.h.tick();
  expect(c.h.observed.slice(observed)).toEqual([c.failed]);
}, 60000);

test("a deferred push keeps pushing and pushes exactly once later", async () => {
  const c = await committed();
  const { h } = c;
  h.publish = (): never => {
    throw new Error("connection reset");
  };
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "pushing", pushAttempt: true, lastError: "error" });
  expect(h.branchHead).toBeUndefined();
  const remote = simulate(h);
  let capacity = false;
  h.f.rt.acquire = (): Admission =>
    Promise.resolve({ ready: () => capacity, release: () => Promise.resolve() });
  const publishes = h.calls.publish;
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "pushing", deferred: "capacity" });
  expect(h.calls.publish).toBe(publishes);
  capacity = true;
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "pending", ci: "pending" });
  expect(h.correction().deferred).toBeUndefined();
  expect(remote.pushes).toEqual([c.commit]);
  await h.tick();
  expect(remote.pushes).toEqual([c.commit]);
}, 60000);

test("a lost push response is recognized without a second push, even after revocation", async () => {
  const c = await committed();
  const { h, remote } = c;
  remote.lose = true;
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "pushing", pushAttempt: true });
  expect(h.branchHead).toBe(c.commit);
  remote.lose = false;
  h.write();
  await h.tick();
  expect(h.correction()).toMatchObject({
    state: "pending",
    authorizationAtRecognition: "revoked",
  });
  expect(remote.pushes).toEqual([c.commit]);
}, 60000);

test("a lost push that never landed is re-pushed only after the full recheck", async () => {
  const c = await committed();
  const { h } = c;
  h.publish = (): never => {
    throw new Error("connection reset");
  };
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "pushing" });
  const remote = simulate(h);
  h.write();
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "revoked", pushAttempt: true });
  expect(remote.pushes).toEqual([]);
  const observed = h.observed.length;
  await h.tick();
  expect(h.observed.length).toBe(observed);
  expect(h.original()).toBe(c.before);
}, 60000);

test("a raced remote before the push is changed and never pushed", async () => {
  const c = await committed();
  c.h.branchHead = "9".repeat(40);
  await c.h.tick();
  expect(c.h.correction()).toMatchObject({ state: "changed" });
  expect(c.h.calls.publish).toBe(0);
}, 60000);

test("frozen original never flips to changed, even on throw", async () => {
  const c = await committed();
  const { h, remote } = c;
  remote.lose = true;
  await h.tick();
  remote.lose = false;
  h.inspectError = new Error("gh unavailable");
  await h.tick();
  expect(h.correction()).toMatchObject({
    state: "pushing",
    deferred: "unavailable",
    lastError: "error",
  });
  h.inspectError = undefined;
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "pending" });
  h.observation = "failed";
  await h.tick();
  h.observation = new Error("lost read");
  await h.tick();
  h.observation = "changed";
  await h.tick();
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "changed" });
  expect(h.original()).toBe(c.before);
  const after = h.observed.slice(c.observedAt);
  expect(after.length).toBeGreaterThan(0);
  expect(new Set(after)).toEqual(new Set([c.commit]));
}, 60000);

for (const [name, arrange, state] of [
  ["closed", (h: CorrectionHarness): void => void (h.prState = "CLOSED"), "closed"],
  ["merged", (h: CorrectionHarness): void => void (h.prState = "MERGED"), "merged"],
  ["edited", (h: CorrectionHarness): void => void (h.verdict = "edited"), "edited"],
] as const) {
  test(`PR ${name} mid-correction ends ${state} and the original resumes`, async () => {
    const h = await correctionHarness();
    await submitted(h);
    arrange(h);
    h.observation = name === "edited" ? "changed" : name;
    const status = await h.tick();
    expect(h.correction()).toMatchObject({ state });
    expect(status).toMatchObject({ state: name === "edited" ? "changed" : name });
    expect(h.calls.review).toBe(0);
  }, 60000);
}

test("sync ceiling: a PR head that lags past 30 minutes goes to triage", async () => {
  const c = await committed();
  const { h, remote } = c;
  remote.lag = true;
  await h.tick();
  const e = h.correction();
  expect(e).toMatchObject({ state: "syncing", pushAttempt: true });
  const syncAt = Number(e.syncAt);
  setSystemTime(new Date(syncAt + 29 * 60_000));
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "syncing", syncAt });
  setSystemTime(new Date(syncAt + 31 * 60_000));
  const publishes = h.calls.publish;
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "triage" });
  expect(h.calls.publish).toBe(publishes);
  remote.lag = false;
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "triage" });
  expect(remote.pushes).toEqual([c.commit]);
  expect(h.original()).toBe(c.before);
}, 60000);

test("a syncing PR that catches up resolves to the observed CI", async () => {
  const c = await committed();
  const { h, remote } = c;
  remote.lag = true;
  await h.tick();
  remote.lag = false;
  remote.ci = "passed";
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "passed", ci: "passed" });
  expect(remote.pushes).toEqual([c.commit]);
}, 60000);

test("corrected CI fails again: a terminal hold that cannot be corrected twice", async () => {
  const c = await committed();
  const { h, remote } = c;
  remote.ci = "failed";
  await h.tick();
  expect(h.correction()).toMatchObject({
    state: "failed",
    ciFailure: { latest: "failed" },
  });
  h.observation = "failed";
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "failed" });
  h.write(h.entry({ nonce: "2".repeat(32), failedCommit: c.commit }));
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "refused", refusal: "mismatch" });
  await h.tick();
  expect(h.calls.submit).toBe(1);
  expect(
    h.query<{ n: number }>(
      "SELECT count(*) AS n FROM delivery_corrections WHERE child IS NOT NULL",
    ),
  ).toEqual([{ n: 1 }]);
  expect(h.original()).toBe(c.before);
  expect(remote.pushes).toEqual([c.commit]);
}, 60000);

test("two concurrent deliveries submit once; the second returns on the delivery lock", async () => {
  const h = await correctionHarness();
  h.write(h.entry());
  await Promise.all([h.tick(), h.tick()]);
  expect(h.calls.submit).toBe(1);
  expect(h.correction()).toMatchObject({ state: "executing" });
}, 60000);

test("a busy heavy lock defers the approved stage without replaying the reviewer", async () => {
  const h = await correctionHarness();
  await submitted(h);
  completeChild(h);
  h.f.rt.acquire = (): Admission => Promise.resolve(null);
  await h.tick();
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "approved", deferred: "capacity" });
  expect(h.calls).toMatchObject({ review: 1, gates: 0, publish: 0 });
}, 60000);

test("a busy heavy lock still checks the PR, so a closed draft ends the approved stage", async () => {
  const h = await correctionHarness();
  await submitted(h);
  completeChild(h);
  h.f.rt.acquire = (): Admission => Promise.resolve(null);
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "approved", deferred: "capacity" });
  h.prState = "CLOSED";
  h.observation = "closed";
  const status = await h.tick();
  expect(h.correction()).toMatchObject({ state: "closed" });
  expect(status).toMatchObject({ state: "closed" });
  expect(h.calls).toMatchObject({ review: 1, gates: 0, publish: 0 });
}, 60000);

test("a later entry never hides the pushed correction in status", async () => {
  const c = await committed();
  const { h } = c;
  h.observation = "pending";
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "pending" });
  h.write(h.entry({ nonce: "2".repeat(32) }));
  const status = await h.tick();
  expect(h.correction()).toMatchObject({ state: "refused" });
  expect(status).toMatchObject({
    state: "failed",
    correction: { state: "pending", child: h.child(), commit: c.commit },
  });
  expect(h.original()).toBe(c.before);
}, 60000);
