import { afterEach, expect, setSystemTime, test } from "bun:test";

import { completeChild, correctionHarness, submitted } from "./support/correction-harness.js";
import { cleanupFixtures, fixture } from "./support/delivery-fixture.js";

afterEach(() => {
  setSystemTime();
  cleanupFixtures();
});

const reviewer = "included-anthropic-reviewer-acp";

test("a busy reviewer pool defers before any review handoff and resumes once idle", async () => {
  const f = await fixture();
  const probes: string[] = [];
  let idle = false;
  f.rt.idle = (agent): Promise<boolean> => {
    probes.push(agent);
    return Promise.resolve(idle);
  };
  expect(await f.tick()).toMatchObject({ state: "awaiting-review", deferred: "capacity" });
  expect(f.counts).toMatchObject({ review: 0, accept: 0, push: 0 });
  expect(probes).toEqual([reviewer]);
  idle = true;
  const done = await f.tick();
  expect(done).toMatchObject({ state: "passed", review: "review" });
  expect(done?.deferred).toBeUndefined();
  expect(f.counts.review).toBe(1);
});

test("an unreadable reviewer pool fails closed by deferring", async () => {
  const f = await fixture();
  f.rt.idle = (): Promise<boolean> => Promise.reject(new Error("unreadable"));
  expect(await f.tick()).toMatchObject({ state: "awaiting-review", deferred: "capacity" });
  expect(f.counts.review).toBe(0);
});

test("an uncertain review is never probed or retried", async () => {
  const f = await fixture();
  const review = f.rt.review;
  f.rt.review = (storage, input, link): ReturnType<typeof review> => {
    f.counts.review++;
    link("lost");
    return Promise.reject(new Error("timeout"));
  };
  expect(await f.tick()).toMatchObject({ state: "uncertain", review: "lost" });
  let probes = 0;
  f.rt.idle = (): Promise<boolean> => {
    probes++;
    return Promise.resolve(true);
  };
  f.rt.review = review;
  expect(await f.tick()).toMatchObject({ state: "uncertain" });
  expect(probes).toBe(0);
  expect(f.counts.review).toBe(1);
});

test("a correction review waits in staged while the reviewer pool is busy", async () => {
  const h = await correctionHarness();
  await submitted(h);
  completeChild(h);
  let idle = false;
  h.f.rt.idle = (): Promise<boolean> => Promise.resolve(idle);
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "staged", deferred: "capacity" });
  expect(h.calls.review).toBe(0);
  idle = true;
  await h.tick();
  expect(h.calls.review).toBe(1);
  expect(h.correction().deferred).toBeUndefined();
}, 60000);

test("a pool that turns busy while the review is prepared defers before reviewing", async () => {
  const f = await fixture();
  const answers = [true, false];
  f.rt.idle = (): Promise<boolean> => Promise.resolve(answers.shift() ?? true);
  expect(await f.tick()).toMatchObject({ state: "awaiting-review", deferred: "capacity" });
  expect(f.counts.review).toBe(0);
  expect(answers).toEqual([]);
  expect(await f.tick()).toMatchObject({ state: "passed", review: "review" });
  expect(f.counts.review).toBe(1);
});

test("a correction pool that turns busy during staging defers before reviewing", async () => {
  const h = await correctionHarness();
  await submitted(h);
  completeChild(h);
  const answers = [true, false];
  h.f.rt.idle = (): Promise<boolean> => Promise.resolve(answers.shift() ?? true);
  await h.tick();
  expect(answers).toEqual([]);
  expect(h.correction()).toMatchObject({ state: "staged", deferred: "capacity" });
  expect(h.calls.review).toBe(0);
  await h.tick();
  expect(h.calls.review).toBe(1);
  expect(h.correction().deferred).toBeUndefined();
}, 60000);
