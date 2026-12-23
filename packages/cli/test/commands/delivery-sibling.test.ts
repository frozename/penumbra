import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reviewFiles } from "@src/commands/delivery-review.js";
import {
  candidate,
  type Queued,
  recordedReviewer,
  reviewSeat,
} from "@src/commands/delivery-tree.js";
import { parseScopedSeat } from "@src/commands/scoped-seat.js";

import { type Admission, cleanupFixtures, fixture } from "./support/delivery-fixture.js";

afterEach(() => {
  cleanupFixtures();
  for (const dir of configDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

const configDirs: string[] = [];
function seatConfig(...names: string[]): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "seat-config-")));
  configDirs.push(dir);
  const agents = names
    .map((name) => "  - name: " + name + "\n    adapter: mock\n    roles: [executor]")
    .join("\n");
  writeFileSync(join(dir, "agents.yaml"), "agents:\n" + agents + "\n");
  writeFileSync(join(dir, "routing.yaml"), "default_roles: {}\n");
  writeFileSync(join(dir, "quotas.yaml"), "providers: []\n");
  return dir;
}

async function withConfig(names: string[], run: () => Promise<void>): Promise<void> {
  const previous = process.env.PENUMBRA_CONFIG_DIR;
  process.env.PENUMBRA_CONFIG_DIR = seatConfig(...names);
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.PENUMBRA_CONFIG_DIR;
    else process.env.PENUMBRA_CONFIG_DIR = previous;
  }
}

test("a sibling executor delivers through the primary reviewer when no sibling reviewer is registered", async () => {
  await withConfig(["included-openai-2-executor-acp"], async () => {
    const f = await fixture(
      undefined,
      undefined,
      "one",
      undefined,
      "included-openai-2-executor-acp",
    );
    const row = await f.tick();
    expect(row).toMatchObject({
      state: "passed",
      number: 21,
      reviewer: "included-anthropic-reviewer-acp",
    });
    expect(f.counts).toMatchObject({ review: 1, push: 1 });
  });
}, 60000);

test("a registered opposite-provider sibling reviewer reviews its sibling executor", async () => {
  await withConfig(
    ["included-openai-2-executor-acp", "included-anthropic-2-reviewer-acp"],
    async () => {
      const f = await fixture(
        undefined,
        undefined,
        "one",
        undefined,
        "included-openai-2-executor-acp",
        "included-anthropic-2-reviewer-acp",
      );
      const row = await f.tick();
      expect(row).toMatchObject({
        state: "passed",
        number: 21,
        reviewer: "included-anthropic-2-reviewer-acp",
      });
      expect(f.counts).toMatchObject({ review: 1, push: 1 });
    },
  );
}, 60000);

test("a registered same-provider sibling reviewer never pulls the review off the opposite provider", async () => {
  await withConfig(
    ["included-openai-2-executor-acp", "included-openai-2-reviewer-acp"],
    async () => {
      const f = await fixture(
        undefined,
        undefined,
        "one",
        undefined,
        "included-openai-2-executor-acp",
      );
      const row = await f.tick();
      expect(row).toMatchObject({
        state: "passed",
        number: 21,
        reviewer: "included-anthropic-reviewer-acp",
      });
      expect(f.counts).toMatchObject({ review: 1, push: 1 });
    },
  );
}, 60000);

test("a sibling executor keeps its provider lane and is rejected off it", async () => {
  await withConfig(["included-openai-2-executor-acp"], async () => {
    const f = await fixture(
      undefined,
      undefined,
      "one",
      undefined,
      "included-openai-2-executor-acp",
    );
    const db = f.db();
    let q: Queued;
    try {
      q = db.query<Queued, [string]>("SELECT *, NULL AS rule FROM jobs WHERE id=?").get(f.id)!;
    } finally {
      db.close();
    }
    expect(() => candidate(f.storage, { ...q, lane: "included-openai-2" }, f.p)).toThrow(
      "Invalid delivery evidence",
    );
    expect(candidate(f.storage, q, f.p).seat).toEqual({
      provider: "openai",
      index: 2,
      role: "executor",
    });
    expect(reviewSeat(parseScopedSeat(q.agent)!)).toBe("included-anthropic-reviewer-acp");
  });
}, 60000);

test("an unreadable config blocks sibling reviewer selection instead of falling back", () => {
  const broken = realpathSync(mkdtempSync(join(tmpdir(), "seat-config-")));
  configDirs.push(broken);
  const previous = process.env.PENUMBRA_CONFIG_DIR;
  process.env.PENUMBRA_CONFIG_DIR = broken;
  try {
    expect(() => reviewSeat(parseScopedSeat("included-openai-2-executor-acp")!)).toThrow();
    // The primary executor consults no config, so it stays selectable.
    expect(reviewSeat(parseScopedSeat("included-openai-executor-acp")!)).toBe(
      "included-anthropic-reviewer-acp",
    );
    expect(
      recordedReviewer(
        parseScopedSeat("included-openai-2-executor-acp")!,
        "included-openai-executor-acp",
      ),
    ).toBe(false);
    expect(
      recordedReviewer(
        parseScopedSeat("included-openai-2-executor-acp")!,
        "included-anthropic-2-reviewer-acp",
      ),
    ).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.PENUMBRA_CONFIG_DIR;
    else process.env.PENUMBRA_CONFIG_DIR = previous;
  }
});

test("recordedReviewer takes the primary reviewer or the seat's own sibling ordinal only", () => {
  const sibling = parseScopedSeat("included-openai-2-executor-acp")!;
  expect(recordedReviewer(sibling, "included-anthropic-reviewer-acp")).toBe(true);
  expect(recordedReviewer(sibling, "included-anthropic-2-reviewer-acp")).toBe(true);
  expect(recordedReviewer(sibling, "included-anthropic-3-reviewer-acp")).toBe(false);
  expect(recordedReviewer(sibling, "included-openai-reviewer-acp")).toBe(false);
  expect(recordedReviewer(sibling, "included-anthropic-2-executor-acp")).toBe(false);
  const primary = parseScopedSeat("included-openai-executor-acp")!;
  expect(recordedReviewer(primary, "included-anthropic-reviewer-acp")).toBe(true);
  expect(recordedReviewer(primary, "included-anthropic-2-reviewer-acp")).toBe(false);
  const anthropic = parseScopedSeat("included-anthropic-2-executor-acp")!;
  expect(recordedReviewer(anthropic, "included-openai-2-reviewer-acp")).toBe(true);
  expect(recordedReviewer(anthropic, "included-openai-3-reviewer-acp")).toBe(false);
});

test("a sibling delivery waits restartably while the config is unreadable", async () => {
  const broken = realpathSync(mkdtempSync(join(tmpdir(), "seat-config-")));
  configDirs.push(broken);
  const previous = process.env.PENUMBRA_CONFIG_DIR;
  process.env.PENUMBRA_CONFIG_DIR = broken;
  try {
    const f = await fixture(
      undefined,
      undefined,
      "one",
      undefined,
      "included-openai-2-executor-acp",
    );
    const row = await f.tick();
    expect(row).toMatchObject({ state: "awaiting-review" });
    expect(f.counts.review).toBe(0);
    expect(f.counts.push).toBe(0);
    process.env.PENUMBRA_CONFIG_DIR = seatConfig("included-openai-2-executor-acp");
    const next = await f.tick();
    expect(next).toMatchObject({ state: "passed", number: 21 });
    expect(f.counts).toMatchObject({ review: 1, push: 1 });
  } finally {
    if (previous === undefined) delete process.env.PENUMBRA_CONFIG_DIR;
    else process.env.PENUMBRA_CONFIG_DIR = previous;
  }
}, 60000);

test("an approved delivery keeps its recorded reviewer across late registration and config failure", async () => {
  await withConfig(["included-openai-2-executor-acp"], async () => {
    const f = await fixture(
      undefined,
      undefined,
      "one",
      undefined,
      "included-openai-2-executor-acp",
    );
    const acquire = f.rt.acquire;
    f.rt.acquire = (): Admission => Promise.resolve(null);
    expect(await f.tick()).toMatchObject({
      state: "approved",
      deferred: "capacity",
      reviewer: "included-anthropic-reviewer-acp",
    });
    const broken = realpathSync(mkdtempSync(join(tmpdir(), "seat-config-")));
    configDirs.push(broken);
    process.env.PENUMBRA_CONFIG_DIR = broken;
    expect(await f.tick()).toMatchObject({ state: "approved", deferred: "capacity" });
    process.env.PENUMBRA_CONFIG_DIR = seatConfig(
      "included-openai-2-executor-acp",
      "included-anthropic-2-reviewer-acp",
    );
    f.rt.acquire = acquire;
    const row = await f.tick();
    expect(row).toMatchObject({
      state: "passed",
      number: 21,
      reviewer: "included-anthropic-reviewer-acp",
    });
    expect(f.counts).toMatchObject({ review: 1, gates: 1, push: 1 });
  });
}, 60000);

test("a seat outside the delivery providers stays blocked", async () => {
  const f = await fixture(undefined, undefined, "one", undefined, "included-acme-executor-acp");
  await f.tick();
  expect(f.counts.review).toBe(0);
  expect(f.counts.push).toBe(0);
}, 60000);

test("review input accepts sibling reviewers only for delivery providers", () => {
  const diff = "+export const value = 2;";
  const base = {
    project_id: "one",
    base: "a".repeat(40),
    diff,
    digest: Bun.SHA256.hash(diff, "hex"),
    context: "export const value = 1;",
    instruction: "return a value",
  };
  expect(() => reviewFiles({ ...base, agent: "included-openai-2-reviewer-acp" })).not.toThrow();
  expect(() => reviewFiles({ ...base, agent: "included-anthropic-reviewer-acp" })).not.toThrow();
  for (const agent of [
    "included-openai-executor-acp",
    "included-openai-2-executor-acp",
    "included-acme-reviewer-acp",
    "included-reviewer-acp",
  ])
    expect(() => reviewFiles({ ...base, agent })).toThrow("Invalid or excluded review input");
});
