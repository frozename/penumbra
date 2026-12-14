import { afterEach, expect, setSystemTime, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  completeChild,
  corrected,
  correctionHarness,
  type CorrectionHarness,
  submitted,
} from "./support/correction-harness.js";
import { cleanupFixtures } from "./support/delivery-fixture.js";

afterEach(() => {
  setSystemTime();
  cleanupFixtures();
});

function failedCommit(h: CorrectionHarness): string {
  return (JSON.parse(h.original()) as { commit: string }).commit;
}

async function terminalResumes(h: CorrectionHarness, before: string): Promise<void> {
  const observed = h.calls.observe;
  await h.tick();
  expect(h.calls.observe).toBeGreaterThan(observed);
  expect(h.observed.at(-1)).toBe(failedCommit(h));
  expect(h.original()).toBe(before);
}

test("an unconfirmed child is fenced as uncertain", async () => {
  const h = await correctionHarness();
  await submitted(h);
  h.query("UPDATE jobs SET state='unconfirmed' WHERE id=?", h.child());
  await h.tick();
  expect(h.correction().state).toBe("uncertain");
  expect(h.calls.review).toBe(0);
}, 60000);

for (const when of ["before", "after"] as const) {
  test(`a review that throws ${when} link is never replayed`, async () => {
    const h = await correctionHarness();
    await submitted(h);
    const before = h.original();
    completeChild(h);
    h.review = (_, link): Promise<"approve"> => {
      if (when === "after") link("child-review");
      return Promise.reject(new Error("reviewer crashed"));
    };
    await h.tick();
    await h.tick();
    expect(h.correction()).toMatchObject({ state: "uncertain" });
    expect(h.calls.review).toBe(1);
    await terminalResumes(h, before);
    expect(h.calls.review).toBe(1);
  }, 60000);
}

test("a tick that starts in reviewing moves to uncertain without dispatch", async () => {
  const h = await correctionHarness();
  await submitted(h);
  completeChild(h);
  const conn = h.f.db();
  try {
    conn.run(
      "UPDATE delivery_corrections SET evidence=json_set(evidence,'$.state','reviewing') WHERE child IS NOT NULL",
    );
  } finally {
    conn.close();
  }
  await h.tick();
  expect(h.correction().state).toBe("uncertain");
  expect(h.calls.review).toBe(0);
  const events = h.query<{ from_state: string; to_state: string }>(
    "SELECT from_state,to_state FROM delivery_correction_events ORDER BY seq",
  );
  expect(events.at(-1)).toEqual({ from_state: "reviewing", to_state: "uncertain" });
}, 60000);

test("the reviewing fence is persisted before the reviewer is dispatched", async () => {
  const h = await correctionHarness();
  await submitted(h);
  completeChild(h);
  let seen = "";
  h.review = (_, link): Promise<"approve"> => {
    seen = h.correction().state;
    link("child-review");
    return Promise.resolve("approve");
  };
  await h.tick();
  expect(seen).toBe("reviewing");
  expect(h.correction().review).toBe("child-review");
}, 60000);

test("a revise verdict is terminal and submits no further child", async () => {
  const h = await correctionHarness();
  await submitted(h);
  const before = h.original();
  completeChild(h);
  h.review = (_, link): Promise<"revise"> => {
    link("child-review");
    return Promise.resolve("revise");
  };
  await h.tick();
  expect(h.correction()).toMatchObject({ state: "revise", verdict: "revise" });
  expect(h.calls.submit).toBe(1);
  expect(h.calls.gates).toBe(0);
  expect(h.query("SELECT 1 FROM delivery_revisions")).toEqual([]);
  await terminalResumes(h, before);
  expect(h.calls.review).toBe(1);
}, 60000);

const scopes = {
  target: { receipt: { target: "src/other.ts" } },
  base: { receipt: { base: "f".repeat(40) } },
  agent: { receipt: { agent: "included-anthropic-executor-acp" } },
  companion: { companion: true },
} as const;

for (const [name, options] of Object.entries(scopes)) {
  test(`malicious child scope (${name}) is invalid before review`, async () => {
    const h = await correctionHarness();
    await submitted(h);
    completeChild(h, options);
    await h.tick();
    expect(h.correction().state).toBe("invalid");
    expect(h.calls).toMatchObject({ review: 0, gates: 0 });
    expect(
      h.query("SELECT 1 FROM delivery_corrections WHERE evidence LIKE '%pushAttempt%'"),
    ).toEqual([]);
  }, 60000);
}

test("a fresh opposite-provider review covers the whole aggregate diff", async () => {
  const companion = "export const extra = 1;\n";
  const h = await correctionHarness(undefined, (f) => {
    writeFileSync(
      join(f.storage, "scoped-work", f.id + ".json"),
      JSON.stringify({
        title: "feat: add value and extra",
        files: [{ path: "src/extra.ts", content: companion, original: null }],
      }),
      { mode: 0o600 },
    );
  });
  await submitted(h);
  const child = completeChild(h);
  const refused: string[] = [];
  h.review = (_, link): Promise<"approve"> => {
    for (const handoff of ["review", "exec", "exec-child"]) {
      try {
        link(handoff);
      } catch {
        refused.push(handoff);
      }
    }
    link("child-review");
    return Promise.resolve("approve");
  };
  await h.tick();
  expect(refused).toEqual(["review", "exec", "exec-child"]);
  expect(h.reviews).toHaveLength(1);
  const input = h.reviews[0]!;
  const tree = join(h.f.storage, "scoped-work", "trees", child);
  const base = (JSON.parse(h.original()) as { base: string }).base;
  const git = Bun.spawnSync(
    [
      "git",
      "diff",
      "--no-ext-diff",
      "--text",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--full-index",
      "--cached",
      base,
    ],
    { cwd: tree },
  );
  expect(input.diff).toBe(git.stdout.toString());
  expect(input.diff).toContain("+" + corrected.trim());
  expect(input.diff).toContain("+" + companion.trim());
  expect(input.diff).not.toContain("+export const value = 1;");
  expect(input.base).toBe(base);
  expect(input.agent).toBe("included-anthropic-reviewer-acp");
  expect(input.context).toContain("export const input");
  expect(input.instruction).toContain('"ticket":"' + "1".repeat(32) + '"');
  expect(input.digest).toBe(Bun.SHA256.hash(input.diff, "hex"));
  expect(h.correction()).toMatchObject({
    review: "child-review",
    implementation: "exec-child",
    digest: input.digest,
    verdict: "approve",
  });
}, 60000);
