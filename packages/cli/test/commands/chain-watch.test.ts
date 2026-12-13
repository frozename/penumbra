import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { observe, policies } from "@src/commands/chain-watch.js";
import { createLoop, parseWork, snapshot } from "@src/commands/chain-work.js";
test("only committed approved files on the registered branch can trigger work", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "watch-")));
  const git = (...args: string[]): void => {
    const r = Bun.spawnSync([
      "git",
      "-C",
      dir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ]);
    if (r.exitCode !== 0) throw new Error("fixture git");
  };
  const work = {
    agent: "included-first-reviewer-acp",
    instruction: "read",
    project_id: "demo",
    files: ["hello.ts"],
    maxTurns: 3,
  };
  const rule = { name: "test", root: dir, branch: "main", work };
  try {
    git("init", "-q", "-b", "main");
    const put = (v: string): void => {
      writeFileSync(join(dir, "hello.ts"), v);
    };
    put("export const a=1");
    git("add", ".");
    git("commit", "-qm", "first");
    const entry = observe(rule, dir);
    const prompt = (): string => {
      const job = parseWork(observe(rule, dir).value);
      return createLoop(job, snapshot(dir, job), () => false).prompt();
    };
    const first = prompt();
    expect(first).not.toContain("export const a");
    expect(entry.value.base).toHaveLength(40);
    put("uncommitted");
    expect(observe(rule, dir)).toEqual(entry);
    git("commit", "--allow-empty", "-qm", "unrelated");
    expect(observe(rule, dir).fingerprint).toBe(entry.fingerprint);
    expect(prompt()).toBe(first);
    git("commit", "-qam", "changed");
    expect(prompt()).not.toBe(first);
    expect(prompt()).not.toContain("uncommitted");
    expect(observe(rule, dir).fingerprint).not.toBe(entry.fingerprint);
    expect(() => observe({ ...rule, branch: "other" }, dir)).toThrow();
    expect(() => observe(rule, dir + "/else")).toThrow();
    expect(() => observe({ ...rule, work: { ...work, files: ["../hello.ts"] } }, dir)).toThrow();
    const newer = observe(rule, dir);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("switch", "-qc", "demo");
    git("branch", "-f", "main", "HEAD~1");
    git("switch", "-q", "main");
    const tracked = { ...rule, trackMain: true };
    expect(observe(tracked, dir).value.base).toBe(newer.value.base);
    expect(observe(rule, dir).fingerprint).toBe(entry.fingerprint);
    expect(() =>
      observe(
        {
          ...tracked,
          work: { ...work, agent: "included-first-executor-acp", target: "x.ts", acceptance: "ok" },
        },
        dir,
      ),
    ).toThrow();
    git("commit", "--allow-empty", "-qm", "diverged");
    expect(() => observe(tracked, dir)).toThrow();
    put('const password = "fixture";');
    git("commit", "-qam", "sensitive");
    expect(() => observe(rule, dir)).toThrow();
    const file = join(dir, "rules.json");
    writeFileSync(file, JSON.stringify([rule]), { mode: 0o600 });
    expect(policies(file)).toHaveLength(1);
    symlinkSync(file, file + ".link");
    expect(() => policies(file + ".link")).toThrow();
    chmodSync(file, 0o644);
    expect(() => policies(file)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("watched jobs reserve their last turn for a result, even with long read history", () => {
  const base = {
    project_id: "demo",
    base: "a".repeat(40),
    files: ["a.ts"],
    instruction: "inspect a",
    maxTurns: 2,
  };
  const source = new Map([["a.ts", "export const a=1;"]]);
  for (const role of ["planner", "reviewer", "executor"]) {
    const job = parseWork({
      ...base,
      agent: "included-first-" + role + "-acp",
      ...(role === "executor" ? { target: "b.ts", acceptance: "check" } : {}),
    });
    const loop = createLoop(job, source, () => true);
    expect(loop.prompt()).toContain("Choose");
    loop.step('{"op":"read","file":"a.ts"}');
    const last = loop.prompt();
    expect(last).not.toContain('Choose {"op":"read"');
    expect(last.split("\n").at(-1)).toContain(
      role === "executor" ? '"op":"test"' : '"op":"finish"',
    );
    expect(last).toContain("export const a=1;");
    expect(
      loop.step(
        role === "executor"
          ? '{"op":"test","code":"export const x=1;"}'
          : '{"op":"finish","summary":"one export"}',
      ),
    ).toBe(true);
  }
  const missed = createLoop(
    parseWork({ ...base, agent: "included-first-planner-acp" }),
    source,
    () => false,
  );
  missed.step('{"op":"search","query":"absent"}');
  expect(() => missed.prompt()).toThrow("Turn budget exhausted");
});

test("segmented prompts keep earlier source records byte-identical through the final turn", () => {
  const job = parseWork({
    project_id: "demo",
    agent: "included-first-reviewer-acp",
    base: "a".repeat(40),
    instruction: "review",
    files: ["a.ts", "b.ts"],
    maxTurns: 3,
  });
  const source = new Map([
    ["a.ts", "export const a=1;"],
    ["b.ts", "export const b=2;"],
  ]);
  const loop = createLoop(job, source, () => false, true);
  const first = loop.prompt();
  expect(first.startsWith("Scoped context v1\n")).toBe(true);
  expect(first).not.toContain("export const");
  expect(createLoop(job, source, () => false).prompt()).not.toContain("Scoped context v1");
  loop.step('{"op":"read","file":"a.ts"}');
  const second = loop.prompt();
  const shared = second.split("\n[Current instructions]\n")[0] ?? "";
  expect(shared).toContain("export const a=1;");
  expect(shared).not.toContain("Turn 2");
  expect(shared).not.toContain("export const b=2;");
  loop.step('{"op":"read","file":"b.ts"}');
  const third = loop.prompt();
  expect(third.startsWith(shared + "\n[Context record]\n")).toBe(true);
  expect(third).toContain("export const b=2;");
  expect(third).toContain("\n[Final instructions]\n");
  expect(third.split("\n").at(-1)).toContain('"op":"finish"');
});

test("complete read-only context avoids a write even when turns remain", () => {
  const spec = {
    project_id: "demo",
    base: "b".repeat(40),
    instruction: "review",
    files: ["a.ts"],
    maxTurns: 5,
  };
  const afterRead = (
    content: string,
    start = 1,
    role = "reviewer",
    segmented = true,
  ): ReturnType<typeof createLoop> => {
    const job = parseWork({
      ...spec,
      agent: "included-first-" + role + "-acp",
      ...(role === "executor" ? { target: "out.ts", acceptance: "check" } : {}),
    });
    const loop = createLoop(job, new Map([["a.ts", content]]), () => false, segmented);
    loop.step(JSON.stringify({ op: "read", file: "a.ts", start }));
    return loop;
  };
  const review = afterRead("short");
  expect(review.prompt()).toContain("\n[All files read]\n");
  expect(review.prompt()).toContain("Turn 2 of 5");
  expect(review.step('{"op":"search","query":"short"}')).toBe(false);
  expect(afterRead("one", 1, "planner").prompt()).toContain("\n[All files read]\n");
  for (const loop of [
    afterRead("short", 1, "executor"),
    afterRead("a\nb", 2),
    afterRead("x".repeat(12001)),
    afterRead("x\n".repeat(180)),
    afterRead("short", 1, "reviewer", false),
  ]) {
    expect(loop.prompt()).not.toContain("\n[All files read]\n");
  }
});
