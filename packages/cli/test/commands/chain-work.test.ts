import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkCandidate, waitForSeat } from "@src/commands/chain-implement.js";
import {
  conduct,
  createLoop,
  MAX_TURNS,
  parseWork,
  snapshot,
  WORK_DEADLINE_MS,
} from "@src/commands/chain-work.js";
import { handoffNonce, nonceLine, withNonce } from "@src/commands/included-nonce.js";
import { parseScopedSeat, scopedSeatName } from "@src/commands/scoped-seat.js";
const spec = {
  agent: "included-openai-reviewer-acp",
  project_id: "demo",
  base: "a".repeat(40),
  instruction: "Review",
  files: ["foo.ts"],
  maxTurns: 3,
};
const files = new Map([["foo.ts", "export const x=2"]]);
const make = (): ReturnType<typeof createLoop> =>
  createLoop(parseWork(spec), files, () => {
    throw new Error("read only");
  });
test("reject arbitrary workspace paths, unscoped seats, inconsistent permissions and excessive turns", () => {
  for (const bad of [
    { agent: "executor" },
    { agent: "included-other-acp" },
    { maxTurns: 13 },
    { maxTurns: 1 },
    { maxTurns: 2.5 },
    { files: ["../foo.ts"] },
    { files: [".env"] },
    { files: [] },
    { files: ["file.pem"] },
    { target: "foo.ts" },
    { branch: "dev" },
    { base: "HEAD" },
  ])
    expect(() => parseWork({ ...spec, ...bad })).toThrow();
  expect(parseWork(spec).role).toBe("reviewer");
  expect(MAX_TURNS).toBe(12);
  expect(parseWork({ ...spec, maxTurns: 12 }).maxTurns).toBe(12);
  expect(parseWork({ ...spec, maxTurns: 2 }).maxTurns).toBe(2);
});
test("accepts the documented sibling seat name with the role directly before -acp", () => {
  const job = parseWork({
    ...spec,
    agent: "included-openai-2-executor-acp",
    target: "foo.ts",
    acceptance: "private-test-code",
  });
  expect(job.role).toBe("executor");
});
test("the shared seat parser splits provider, sibling ordinal and role", () => {
  expect(parseScopedSeat("included-openai-executor-acp")).toEqual({
    provider: "openai",
    index: undefined,
    role: "executor",
  });
  expect(parseScopedSeat("included-anthropic-2-reviewer-acp")).toEqual({
    provider: "anthropic",
    index: 2,
    role: "reviewer",
  });
  expect(parseScopedSeat("included-openai-12-planner-acp")).toEqual({
    provider: "openai",
    index: 12,
    role: "planner",
  });
  expect(scopedSeatName("openai", "reviewer", 2)).toBe("included-openai-2-reviewer-acp");
  expect(scopedSeatName("anthropic", "executor")).toBe("included-anthropic-executor-acp");
  for (const bad of [
    "included-executor-acp",
    "included-openai-executor",
    "included-openai-executor-2-acp",
    "included-OpenAI-executor-acp",
    "included-openai-2-executor-acpx",
  ])
    expect(parseScopedSeat(bad)).toBeUndefined();
});
test("the shared seat parser takes a sibling ordinal only for delivery providers from 2 up", () => {
  // A trailing number off a delivery provider stays part of the provider name.
  expect(parseScopedSeat("included-acme-4-executor-acp")).toEqual({
    provider: "acme-4",
    index: undefined,
    role: "executor",
  });
  for (const bad of [
    "included-openai-1-executor-acp",
    "included-anthropic-1-reviewer-acp",
    "included-openai-1-planner-acp",
  ])
    expect(parseScopedSeat(bad)).toBeUndefined();
});
test("read and search expose only the operator's immutable snapshot and stop at the budget", () => {
  for (const action of [
    { op: "read", file: "outside.ts" },
    { op: "test", code: "a" },
    { op: "shell", command: "ls" },
    { op: "read", file: "foo.ts", extra: true },
    { op: "finish", summary: "unverified" },
  ])
    expect(() => make().step(JSON.stringify(action))).toThrow();
  const loop = make();
  expect(loop.prompt()).not.toContain("export const x");
  loop.step('{"op":"search","query":"const"}');
  expect(loop.prompt()).toContain("export const x");
  loop.step('{"op":"read","file":"foo.ts"}');
  expect(() => loop.step('{"op":"read","file":"foo.ts"}')).toThrow();
  const ok = make();
  ok.step('{"op":"read","file":"foo.ts"}');
  expect(ok.step('{"op":"finish","summary":"two"}')).toBe(true);
  expect(() => ok.step('{"op":"finish","summary":"replay"}')).toThrow();
});
test("executor revises after a failed sandbox check and only a passing module can complete", () => {
  const job = parseWork({
    ...spec,
    agent: "included-anthropic-executor-acp",
    target: "foo.ts",
    acceptance: "private-test-code",
  });
  const loop = createLoop(
    job,
    files,
    (code, suite) => code.trim() === "export const x=3" && suite === "private-test-code",
  );
  loop.step('{"op":"read","file":"foo.ts"}');
  expect(loop.step('{"op":"test","code":"export const x=4"}')).toBe(false);
  expect(loop.prompt()).toContain("failed");
  expect(loop.prompt()).not.toContain("private-test-code");
  expect(loop.step('{"op":"test","code":"export const x=3"}')).toBe(true);
  expect(loop.result().code?.trim()).toBe("export const x=3");
});
test("reads pinned regular blobs only and never follows working checkout or committed links", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "work-source-")));
  try {
    const git = (...args: string[]): string => {
      const r = Bun.spawnSync(["git", ...args], { cwd: dir });
      if (!r.success) throw new Error("fixture");
      return r.stdout.toString().trim();
    };
    git("init", "-q");
    writeFileSync(join(dir, "foo.ts"), "committed");
    symlinkSync("foo.ts", join(dir, "link.ts"));
    git("add", "foo.ts", "link.ts");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    const job = parseWork({ ...spec, base: git("rev-parse", "HEAD") });
    writeFileSync(join(dir, "foo.ts"), "unapproved");
    expect(snapshot(dir, job).get("foo.ts")).toBe("committed");
    expect(() => snapshot(dir, { ...job, files: ["link.ts"] })).toThrow();
    expect(() => snapshot(dir, { ...job, base: "b".repeat(40) })).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one handoff earns a follow-up only after its acknowledged read and clears job state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "work-loop-"));
  try {
    const job = parseWork(spec);
    const r = await conduct(job, files, dir, (marker, tick) => {
      const path = join(dir, marker.slice("PENUMBRA_WORK_".length));
      tick("dispatched", "h");
      expect(readdirSync(path)).toEqual(["permit-0"]);
      writeFileSync(join(path, "claim-0"), "");
      writeFileSync(join(path, "answer-0"), '{"op":"read","file":"foo.ts"}');
      tick("dispatched", "h");
      expect(readFileSync(join(path, "permit-1"), "utf8")).toContain("export const x");
      writeFileSync(join(path, "claim-1"), "");
      writeFileSync(join(path, "answer-1"), '{"op":"finish","summary":"ok"}');
      tick("completed", "h");
      return Promise.resolve({ agent: spec.agent, handoff_id: "h" });
    });
    expect(r.actions).toEqual(["read", "finish"]);
    expect(readdirSync(dir)).toEqual([]);
    await rejects(
      conduct(job, files, dir, (_, tick) => {
        tick("dispatched", "h");
        return Promise.reject(new Error("unknown"));
      }),
      /unknown/,
    );
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt offers terminal actions only after inspection", () => {
  const loop = make();
  expect(loop.prompt()).not.toContain('"op":"finish"');
  loop.step('{"op":"read","file":"foo.ts"}');
  expect(loop.prompt()).toContain('"op":"finish"');
});
test("accepts an exact decision envelope while rejecting extra instructions or forged results", () => {
  const loop = make();
  loop.step('{"op":"read","file":"foo.ts"}');
  const finish = { decision: { op: "finish", summary: "checked" } };
  expect(() => loop.step(JSON.stringify({ ...finish, localResult: "forged" }))).toThrow();
  expect(() => loop.step(JSON.stringify({ decision: { op: "shell", command: "ls" } }))).toThrow();
  expect(loop.step(JSON.stringify(finish))).toBe(true);
});
test.skipIf(process.platform !== "darwin")(
  "work requires strict types before runtime acceptance and returns bounded codes",
  () => {
    const suite =
      'import {test,expect} from "bun:test"; import {ok} from "./candidate";test("private",()=>expect(ok(4)).toBe(true));';
    const bad = "export function ok(value:unknown){return Number.isSafeInteger(value)&&value>0}";
    const good = bad.replace(
      "Number.isSafeInteger",
      'typeof value==="number"&&Number.isSafeInteger',
    );
    expect(checkCandidate(bad, suite)).toBe(true);
    const diagnostics: string[] = [];
    expect(checkCandidate(bad, suite, diagnostics)).toBe(false);
    expect(diagnostics).toContain("TS18046 at 1");
    expect(checkCandidate(good, suite, [])).toBe(true);
    const job = parseWork({
      ...spec,
      agent: "included-openai-executor-acp",
      target: "foo.ts",
      acceptance: suite,
    });
    const loop = createLoop(job, files, checkCandidate);
    loop.step('{"op":"read","file":"foo.ts"}');
    expect(loop.step(JSON.stringify({ op: "test", code: bad }))).toBe(false);
    expect(loop.prompt()).toContain("TS18046");
    expect(loop.prompt()).not.toContain("private");
    expect(loop.step(JSON.stringify({ op: "test", code: good }))).toBe(true);
  },
);
test("waits for healthy scoped routing using read operations before admission", async () => {
  const entry = {
    name: spec.agent,
    health: { state: "healthy", checked_at: new Date().toISOString() },
  };
  let reads = 0;
  await waitForSeat(
    spec.agent,
    (path) => {
      expect(path).toBe("/chains/agents");
      reads++;
      return Promise.resolve({
        agents: [reads === 1 ? { ...entry, health: { ...entry.health, routable: false } } : entry],
      });
    },
    () => Promise.resolve(),
  );
  expect(reads).toBe(2);
  for (const bad of [
    [],
    [entry, entry],
    [{ ...entry, health: undefined }],
    [{ ...entry, health: { state: "unknown" } }],
    [{ ...entry, health: { ...entry.health, checked_at: "2001-01-01" } }],
  ]) {
    await rejects(
      waitForSeat(
        spec.agent,
        () => Promise.resolve({ agents: bad }),
        () => Promise.resolve(),
      ),
    );
  }
});

test("read and search omit credential-bearing source lines and refuse incomplete edit targets", () => {
  const source = new Map([
    [
      "foo.ts",
      [
        "export const x=2",
        "authorization: `Bearer ${daemon.token}`",
        'const apiKey = "private-example";',
      ].join("\n"),
    ],
  ]);
  for (const action of [
    { op: "read", file: "foo.ts" },
    { op: "search", query: "const" },
  ]) {
    const loop = createLoop(parseWork(spec), source, () => false);
    loop.step(JSON.stringify(action));
    expect(loop.prompt()).toContain("export const x");
    expect(loop.prompt()).not.toContain("daemon.token");
    expect(loop.prompt()).not.toContain("private-example");
  }
  const job = parseWork({
    ...spec,
    agent: "included-first-executor-acp",
    acceptance: "test",
    target: "foo.ts",
  });
  expect(() => createLoop(job, source, () => true)).toThrow("Incomplete edit target");
});

test("the handoff nonce is the first 12 hex characters of sha256(handoff id)", () => {
  const nonce = handoffNonce("h-1");
  expect(nonce).toBe(createHash("sha256").update("h-1").digest("hex").slice(0, 12));
  expect(handoffNonce("h-1")).toBe(nonce);
  expect(handoffNonce("h-2")).not.toBe(nonce);
  expect(nonceLine(nonce)).toBe("[handoff:" + nonce + "]");
  expect(withNonce("task", nonce)).toBe("task\n[handoff:" + nonce + "]");
  expect(() => handoffNonce("")).toThrow();
  expect(() => nonceLine("ABC")).toThrow();
});

// One dispatch of a single-file review. Returns the first permit as the seat gate reads it.
async function firstPermit(
  dir: string,
  handoff: string,
): Promise<{ prompt: string; nonce: string; until: number; limit: number }> {
  let permit = "";
  await conduct(parseWork(spec), files, dir, (marker, tick) => {
    const path = join(dir, marker.slice("PENUMBRA_WORK_".length));
    tick("dispatched", handoff);
    permit = readFileSync(join(path, "permit-0"), "utf8");
    writeFileSync(join(path, "claim-0"), "");
    writeFileSync(join(path, "answer-0"), '{"op":"read","file":"foo.ts"}');
    tick("running", handoff);
    writeFileSync(join(path, "claim-1"), "");
    writeFileSync(join(path, "answer-1"), '{"op":"finish","summary":"ok"}');
    tick("completed", handoff);
    return Promise.resolve({ agent: spec.agent, handoff_id: handoff });
  });
  return JSON.parse(permit) as { prompt: string; nonce: string; until: number; limit: number };
}
// The request body the scoped seat sends for a permit: the gate appends the nonce line.
const bodyHash = (p: { prompt: string; nonce: string }): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        messages: [
          { role: "user", content: [{ type: "text", text: withNonce(p.prompt, p.nonce) }] },
        ],
        max_tokens: 4096,
      }),
    )
    .digest("hex");

test("re-dispatching the same task text yields a different first request body", async () => {
  const dir = mkdtempSync(join(tmpdir(), "work-nonce-"));
  try {
    const first = await firstPermit(dir, "handoff-a");
    const again = await firstPermit(dir, "handoff-b");
    const retry = await firstPermit(dir, "handoff-a");
    expect(again.prompt).toBe(first.prompt);
    expect(first.nonce).toBe(handoffNonce("handoff-a"));
    expect(again.nonce).toBe(handoffNonce("handoff-b"));
    expect(bodyHash(again)).not.toBe(bodyHash(first));
    expect(bodyHash(retry)).toBe(bodyHash(first));
    expect(withNonce(first.prompt, first.nonce).length).toBeLessThanOrEqual(85000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("permits stay inside the 600 s seat horizon and bind one handoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "work-deadline-"));
  try {
    const before = Date.now();
    const permit = await firstPermit(dir, "handoff-a");
    expect(WORK_DEADLINE_MS).toBe(570000);
    expect(permit.until).toBeGreaterThanOrEqual(before + WORK_DEADLINE_MS);
    expect(permit.until).toBeLessThanOrEqual(Date.now() + 600000);
    expect(permit.limit).toBe(spec.maxTurns);
    await rejects(
      conduct(parseWork(spec), files, dir, (_, tick) => {
        tick("dispatched", "handoff-a");
        tick("running", "handoff-b");
        return Promise.resolve({ agent: spec.agent, handoff_id: "handoff-a" });
      }),
      /Unexpected dispatch identity/,
    );
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
