import { afterEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  completeChild,
  corrected,
  correctionHarness,
  type CorrectionHarness,
  submitted,
} from "./support/correction-harness.js";
import { type Admission, cleanupFixtures } from "./support/delivery-fixture.js";

afterEach(() => {
  setSystemTime();
  cleanupFixtures();
});

interface Ready {
  h: CorrectionHarness;
  child: string;
  tree: string;
  failed: string;
}

async function ready(): Promise<Ready> {
  const h = await correctionHarness();
  await submitted(h);
  const child = completeChild(h);
  const failed = (JSON.parse(h.original()) as { commit: string }).commit;
  return { h, child, tree: join(h.f.storage, "scoped-work", "trees", child), failed };
}

function head(r: Ready): string {
  return r.h.f.git("-C", r.tree, "rev-parse", "HEAD");
}

function hook(r: Ready, body: string): string {
  const dir = join(r.h.f.storage, "hooks");
  const log = join(r.h.f.storage, "hook.log");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pre-commit"), "#!/bin/sh\necho ran >> '" + log + "'\n" + body);
  chmodSync(join(dir, "pre-commit"), 0o755);
  r.h.f.git("config", "core.hooksPath", dir);
  writeFileSync(log, "");
  return log;
}

test("gates rerun in trees/<child> and commit exactly one child on the failed head", async () => {
  const r = await ready();
  const { h } = r;
  const seen: { cwd: string; head: string; branch: string }[] = [];
  h.onGates = (cwd): void => {
    seen.push({
      cwd,
      head: h.f.git("-C", cwd, "rev-parse", "HEAD"),
      branch: h.f.git("-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"),
    });
  };
  await h.tick();
  expect(seen).toEqual([{ cwd: r.tree, head: r.failed, branch: "HEAD" }]);
  expect(dirname(r.tree)).toBe(join(h.f.storage, "scoped-work", "trees"));
  const e = h.correction();
  const commit = head(r);
  expect(e).toMatchObject({ state: "committed", commit, verified: e.digest });
  expect(h.f.git("-C", r.tree, "rev-list", "--parents", "-1", commit)).toBe(
    commit + " " + r.failed,
  );
  expect(h.f.git("-C", r.tree, "diff", "--name-only", r.failed, commit)).toBe(h.f.target);
  expect(h.f.git("-C", r.tree, "show", commit + ":" + h.f.target)).toBe(corrected.trim());
  expect(h.f.git("-C", r.tree, "log", "-1", "--format=%s", commit)).toBe(
    "fix: correct scoped change for failing required check",
  );
  expect(e.incrementalDigest).toBe(
    Bun.SHA256.hash(
      h.f.git(
        "-C",
        r.tree,
        "diff",
        "--no-ext-diff",
        "--text",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--full-index",
        r.failed,
        commit,
      ) + "\n",
      "hex",
    ),
  );
  const events = h.query<{ to_state: string }>(
    "SELECT to_state FROM delivery_correction_events ORDER BY seq",
  );
  expect(events.map((x) => x.to_state)).toEqual([
    "executing",
    "staged",
    "reviewing",
    "approved",
    "verified",
    "committed",
  ]);
  await h.tick();
  expect(head(r)).toBe(commit);
  expect(h.calls).toMatchObject({ review: 1, gates: 1 });
}, 60000);

const failures = {
  "a failing gate": {
    state: "rejected",
    gates: 1,
    arrange: (h: CorrectionHarness): void => {
      h.onGates = (): never => {
        throw new Error("bun test failed");
      };
    },
  },
  "regression (c) false at the gates": {
    state: "regression-invalid",
    gates: 0,
    arrange: (h: CorrectionHarness): void => {
      h.review = (_, link): Promise<"approve"> => {
        link("child-review");
        h.outcomes.regressionNew = false;
        return Promise.resolve("approve");
      };
    },
  },
  "a remote move during the gates": {
    state: "stale",
    gates: 1,
    arrange: (h: CorrectionHarness): void => {
      h.onGates = (): void => {
        h.verdict = "stale";
        h.branchHead = "9".repeat(40);
      };
    },
  },
  "regression (b) flipped before commit": {
    state: "regression-invalid",
    gates: 1,
    arrange: (h: CorrectionHarness): void => {
      h.onGates = (): void => {
        h.outcomes.regressionOld = true;
      };
    },
  },
} as const;

for (const [name, { state, gates, arrange }] of Object.entries(failures)) {
  test(`${name} ends ${state} with no commit`, async () => {
    const r = await ready();
    const before = r.h.original();
    arrange(r.h);
    await r.h.tick();
    expect(r.h.correction()).toMatchObject({ state });
    expect(r.h.correction().commit).toBeUndefined();
    expect(r.h.calls.gates).toBe(gates);
    expect(head(r)).toBe(r.failed);
    const observed = r.h.calls.observe;
    await r.h.tick();
    expect(r.h.calls.observe).toBeGreaterThan(observed);
    expect(r.h.original()).toBe(before);
  }, 60000);
}

test("a capacity defer keeps the stage and never replays the reviewer", async () => {
  const r = await ready();
  const { h } = r;
  let capacity = false;
  h.f.rt.acquire = (): Admission =>
    Promise.resolve({ ready: () => capacity, release: () => Promise.resolve() });
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "approved", deferred: "capacity" });
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "approved", deferred: "capacity" });
  expect(h.calls).toMatchObject({ review: 1, gates: 0 });
  capacity = true;
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "committed" });
  expect(h.correction().deferred).toBeUndefined();
  expect(h.calls).toMatchObject({ review: 1, gates: 1 });
}, 60000);

test("a hook that alters another file is invalid and never committed onward", async () => {
  const r = await ready();
  hook(r, "echo 'export const input = 2;' > src/input.ts\ngit add src/input.ts\n");
  await r.h.tick();
  expect(r.h.correction()).toMatchObject({ state: "invalid" });
  expect(r.h.correction().commit).toBeUndefined();
}, 60000);

test("a crash after commit adopts the exact child without re-commit, hooks or review", async () => {
  const r = await ready();
  const { h } = r;
  const log = hook(r, "");
  const conn = h.f.db();
  try {
    conn.run(
      "CREATE TRIGGER lose_commit BEFORE UPDATE ON delivery_corrections WHEN json_extract(old.evidence,'$.state')='verified' BEGIN SELECT RAISE(ABORT,'crash'); END",
    );
  } finally {
    conn.close();
  }
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "verified" });
  const commit = head(r);
  expect(commit).not.toBe(r.failed);
  expect(readFileSync(log, "utf8")).toBe("ran\n");
  h.query("DROP TRIGGER lose_commit");
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "committed", commit });
  expect(head(r)).toBe(commit);
  expect(h.f.git("-C", r.tree, "rev-list", "--count", r.failed + ".." + commit)).toBe("1");
  expect(readFileSync(log, "utf8")).toBe("ran\n");
  expect(h.calls).toMatchObject({ review: 1, gates: 1 });
}, 60000);
