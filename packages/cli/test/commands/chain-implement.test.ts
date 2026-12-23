import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkCandidate,
  daemonCaller,
  executeImplementation,
  HANDOFF_HORIZON_MS,
  parseImplementation,
  submitHandoff,
} from "@src/commands/chain-implement.js";

const example = {
  project_id: "demo",
  agent: "included-executor",
  base: "a".repeat(40),
  target: "sum.ts",
  source: null,
  instruction: "Implement sum",
  acceptance:
    'import {test,expect} from "bun:test"; import {sum} from "./candidate";test("adds",()=>expect(sum(2,3)).toBe(5));',
};
const code = "export function sum(a:number,b:number){return a+b}";
test("operator must select a pinned file and scoped implementation lane", () => {
  expect(parseImplementation(example)).toEqual(example);
  for (const target of [
    "../a.ts",
    "a/../b.ts",
    "/tmp/a.ts",
    "a.sh",
    ".git/a.ts",
    "a/.env.ts",
    "a/b.test.ts",
    "a\n.ts",
  ])
    expect(() => parseImplementation({ ...example, target })).toThrow();
  for (const agent of [
    "devin",
    "included-reviewer",
    "agent:x",
    "executor",
    "included-openai-2-reviewer-acp",
  ])
    expect(() => parseImplementation({ ...example, agent })).toThrow();
  expect(parseImplementation({ ...example, agent: "included-openai-2-executor-acp" }).agent).toBe(
    "included-openai-2-executor-acp",
  );
  expect(() => parseImplementation({ ...example, base: "HEAD" })).toThrow();
});
test("verified edits stay detached and do not expose private acceptance code", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chain-edit-")));
  const git = (args: string[]): string => {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir });
    if (r.exitCode) throw new Error("fixture git");
    return r.stdout.toString().trim();
  };
  try {
    git(["init", "-q"]);
    writeFileSync(join(dir, "sum.ts"), "// stub");
    git(["add", "sum.ts"]);
    git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    ]);
    const job = { ...example, base: git(["rev-parse", "HEAD"]), source: "// stub" };
    let calls = 0;
    const propose = (
      message: string,
    ): Promise<{ text: string; agent: string; handoff_id: string }> => {
      calls++;
      expect(message).not.toContain("adds");
      return Promise.resolve({
        text: code,
        agent: "included-openai-executor-acp",
        handoff_id: "demo",
      });
    };
    expect(
      await executeImplementation(
        { ...job, source: "stale" },
        dir,
        dir + "-out",
        propose,
        () => true,
      ).then(
        () => false,
        () => true,
      ),
    ).toBe(true);
    expect(calls).toBe(0);
    expect(
      await executeImplementation(job, dir, dir + "-out", propose, () => false).then(
        () => false,
        () => true,
      ),
    ).toBe(true);
    expect(git(["worktree", "list", "--porcelain"]).match(/^worktree /gm)).toHaveLength(1);
    const pending = executeImplementation(job, dir, dir + "-out", propose, () => true);
    const beforeYield = calls;
    const result = await pending;
    expect(beforeYield).toBe(1);
    expect(readFileSync(join(result.worktree, job.target), "utf8").trim()).toBe(code);
    expect(readFileSync(join(dir, "sum.ts"), "utf8")).toBe("// stub");
    expect(git(["status", "--porcelain"])).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir + "-out", { recursive: true, force: true });
  }
});
test.skipIf(process.platform !== "darwin")(
  "Seatbelt runs real checks and refuses incorrect output or a local write",
  () => {
    expect(checkCandidate(code, example.acceptance)).toBe(true);
    expect(checkCandidate(code.replace("a+b", "a-b"), example.acceptance)).toBe(false);
    expect(checkCandidate("process.exit(0)", example.acceptance)).toBe(false);
    expect(checkCandidate(code + ';await Bun.write("bad.txt","bad")', example.acceptance)).toBe(
      false,
    );
  },
);

test("bounded revisions accept only small explicit limits and trusted check descriptions", () => {
  for (const revisions of [0, -1, 3, 1.5, "2", true, null]) {
    expect(() => parseImplementation({ ...example, revisions })).toThrow();
  }
  expect(() =>
    parseImplementation({
      ...example,
      revisions: 1,
      checks: [{ requirement: "", acceptance: "a" }],
    }),
  ).toThrow();
  expect(() => parseImplementation({ ...example, revisions: 1, paid: true })).toThrow();
  expect(parseImplementation({ ...example, revisions: 2 }).revisions).toBe(2);
});

test("local check failures guide bounded edits on the original seat only", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chain-revise-")));
  const agent = "included-openai-executor-acp";
  const bad = code.replace("a+b", "a-b");
  const job = {
    ...example,
    revisions: 2 as const,
    checks: [{ requirement: "positive inputs must add", acceptance: "private-check" }],
  };
  try {
    const git = (...args: string[]): string => {
      const r = Bun.spawnSync(["git", ...args], { cwd: dir });
      if (r.exitCode) throw new Error("fixture");
      return r.stdout.toString().trim();
    };
    git("init", "-q");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    );
    job.base = git("rev-parse", "HEAD");
    const turns: string[] = [];
    const run = (
      propose: Parameters<typeof executeImplementation>[3],
    ): ReturnType<typeof executeImplementation> =>
      executeImplementation(
        job,
        dir,
        dir + "-out",
        propose,
        (source, suite) => suite !== "private-check" || source.trim() === code,
      );
    const r = await run((message, pin) => {
      turns.push(message);
      expect(message).not.toContain("private-check");
      expect(message).not.toContain("bun:test");
      if (turns.length === 2) {
        expect(pin).toBe(agent);
        expect(message).toContain(bad);
        expect(message).toContain("positive inputs must add");
      }
      return Promise.resolve({
        agent,
        handoff_id: String(turns.length),
        text: turns.length === 1 ? bad : code,
      });
    });
    expect(turns).toHaveLength(2);
    expect(r.handoff_ids).toEqual(["1", "2"]);
    expect(r.handoff_id).toBe("2");
    expect(readFileSync(join(r.worktree, job.target), "utf8").trim()).toBe(code);
    let n = 0;
    await rejects(
      run(() =>
        Promise.resolve({ agent, handoff_id: String(++n), text: bad + " // " + String(n) }),
      ),
      /isolated acceptance/,
    );
    expect(n).toBe(3);
    n = 0;
    await rejects(
      run(() =>
        Promise.resolve({
          agent: n++ === 0 ? agent : "included-anthropic-executor-acp",
          handoff_id: String(n),
          text: bad,
        }),
      ),
      /Unexpected/,
    );
    expect(n).toBe(2);
    n = 0;
    await rejects(
      run(() => {
        n++;
        return Promise.reject(new Error("unknown outcome"));
      }),
      /unknown outcome/,
    );
    expect(n).toBe(1);
    n = 0;
    await rejects(
      run(() => Promise.resolve({ agent, handoff_id: "duplicate", text: ++n === 1 ? bad : code })),
      /Unexpected/,
    );
    expect(n).toBe(2);
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir + "-out", { recursive: true, force: true });
  }
});
test.skipIf(process.platform !== "darwin")(
  "strict scoped candidates must guard indexed access",
  () => {
    const diagnostics: string[] = [];
    expect(
      checkCandidate(
        "export function sum(a:number,b:number):number{return [a+b][0]}",
        example.acceptance,
        diagnostics,
      ),
    ).toBe(false);
    expect(diagnostics.join(" ")).toContain("TS2322");
    expect(
      checkCandidate(
        "export function sum(a:number,b:number):number{return [a+b][0] ?? 0}",
        example.acceptance,
        [],
      ),
    ).toBe(true);
  },
);

// A fixture daemon: one handoff whose status the test controls. Counts chain starts.
function fixtureDaemon(handoff: Record<string, unknown>): {
  url: string;
  starts: () => number;
  paths: string[];
  stop: () => void;
} {
  let starts = 0;
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      paths.push(req.method + " " + url.pathname);
      if (req.headers.get("authorization") !== "Bearer fixture-token")
        return new Response("", { status: 401 });
      if (url.pathname === "/chains/start" && req.method === "POST") {
        starts++;
        return Response.json({ handoff_id: "h-1", conversation_id: "c-1" });
      }
      if (url.pathname === "/handoffs/h-1") return Response.json({ handoff });
      if (url.pathname === "/chains/responses")
        return Response.json({
          responses: [{ handoff_id: "h-1", agent: "included-openai-executor-acp", text: "done" }],
        });
      return new Response("", { status: 404 });
    },
  });
  return {
    url: "http://127.0.0.1:" + String(server.port),
    starts: () => starts,
    paths,
    stop: () => void server.stop(true),
  };
}
const identity = (h: Record<string, unknown>): string => String(h["to_agent"]);

test("a 409 admission_refused on a resend is surfaced and never retried", async () => {
  const daemon = fixtureDaemon({
    handoff_id: "h-1",
    to_agent: "included-openai-executor-acp",
    status: "failed",
    error_message: "gateway HTTP 409 admission_refused: identical request body",
  });
  try {
    const ticks: string[] = [];
    await rejects(
      submitHandoff({
        call: daemonCaller(daemon.url, "fixture-token"),
        start: { message: "PENUMBRA_WORK_x" },
        recipient: identity,
        tick: (status, id) => ticks.push(status + ":" + id),
        clock: { now: () => 0, sleep: () => Promise.resolve() },
      }),
      (e: Error) =>
        e.message.includes("409 admission_refused") &&
        e.message.includes("h-1") &&
        e.message.includes("Not retried"),
    );
    expect(daemon.starts()).toBe(1);
    expect(daemon.paths).toEqual(["POST /chains/start", "GET /handoffs/h-1"]);
    expect(ticks).toEqual([]);
  } finally {
    daemon.stop();
  }
});

test("other failed handoffs keep the generic unsuccessful outcome without a retry", async () => {
  const daemon = fixtureDaemon({
    handoff_id: "h-1",
    to_agent: "included-openai-executor-acp",
    status: "failed",
    error_message: "provider error",
  });
  try {
    await rejects(
      submitHandoff({
        call: daemonCaller(daemon.url, "fixture-token"),
        start: { message: "m" },
        recipient: identity,
        clock: { now: () => 0, sleep: () => Promise.resolve() },
      }),
      /Unsuccessful handoff h-1/,
    );
    expect(daemon.starts()).toBe(1);
  } finally {
    daemon.stop();
  }
});

test("the handoff polling horizon is 600 s: just under completes, just over is unknown", async () => {
  expect(HANDOFF_HORIZON_MS).toBe(600000);
  for (const [finishAt, ok] of [
    [HANDOFF_HORIZON_MS - 1, true],
    [HANDOFF_HORIZON_MS + 1, false],
  ] as const) {
    const handoff: Record<string, unknown> = {
      handoff_id: "h-1",
      to_agent: "included-openai-executor-acp",
      status: "running",
    };
    const daemon = fixtureDaemon(handoff);
    let t = 1000;
    const clock = {
      now: (): number => t,
      // Jump to one millisecond before the finish, then past it.
      sleep: (): Promise<void> => {
        if (t < 1000 + finishAt - 1) t = 1000 + finishAt - 1;
        else {
          t = 1000 + finishAt;
          handoff["status"] = "completed";
        }
        return Promise.resolve();
      },
    };
    try {
      const run = submitHandoff({
        call: daemonCaller(daemon.url, "fixture-token"),
        start: { message: "m" },
        recipient: identity,
        clock,
      });
      if (ok) expect((await run).text).toBe("done");
      else await rejects(run, /Outcome unknown for h-1\. No retry issued/);
      expect(daemon.starts()).toBe(1);
    } finally {
      daemon.stop();
    }
  }
});
