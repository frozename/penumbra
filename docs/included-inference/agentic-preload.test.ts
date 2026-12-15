import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const preloadSource = readFileSync(join(import.meta.dir, "agentic-preload.ts"), "utf8");
const BASE = "http://127.0.0.1:7947/included/v1/";

type Step =
  | { method: string; path: string; body?: Record<string, unknown>; sleep_ms?: number }
  | {
      parallel: { method: string; path: string; body?: Record<string, unknown> }[];
    };

const post = (endpoint: string, body?: Record<string, unknown>): Step => ({
  method: "POST",
  path: BASE + endpoint,
  body,
});

function harness() {
  const dir = mkdtempSync(join(tmpdir(), "agentic-preload-test-"));
  const root = join(dir, "repo");
  const worktree = join(dir, "worktree");
  const unrelated = join(dir, "other");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "fixture",
    GIT_COMMITTER_NAME: "fixture",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["/usr/bin/git", "-C", root, ...args], { env });
    expect(result.exitCode).toBe(0);
  };
  mkdirSync(root);
  mkdirSync(unrelated);
  git("init", "--quiet");
  git("commit", "--allow-empty", "-m", "fixture");
  git("worktree", "add", "--detach", worktree);
  writeFileSync(join(dir, "projects.json"), JSON.stringify({ [realpathSync(root)]: "approved" }));
  copyFileSync(join(import.meta.dir, "agentic-preload.ts"), join(dir, "agentic-preload.ts"));
  copyFileSync(join(import.meta.dir, "agentic-fixture.ts"), join(dir, "agentic-fixture.ts"));

  const run = (launchRoot: string, steps: Step[], extraEnv: Record<string, string> = {}) =>
    Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        join(dir, "agentic-fixture.ts"),
        JSON.stringify(steps),
      ],
      { env: { ...env, PENUMBRA_LAUNCH_ROOT: launchRoot, ...extraEnv }, cwd: dir },
    );

  return { dir, root, worktree, unrelated, run };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function okBody(result: { body?: string }): { ok: boolean; project: string | null } {
  return JSON.parse(result.body ?? "{}") as { ok: boolean; project: string | null };
}

describe("agentic preload", () => {
  test("does not depend on the work-session permit layer", () => {
    expect(preloadSource).not.toContain("work-session");
    expect(preloadSource).not.toContain("PENUMBRA_WORK_");
  });

  test("allows sequential POSTs to the pinned relay and injects project into each", () => {
    const h = harness();
    dirs.push(h.dir);
    for (const launchRoot of [h.root, h.worktree]) {
      const result = h.run(launchRoot, [
        post("messages?beta=true", { messages: [] }),
        post("responses", { input: [] }),
        post("messages", { messages: [] }),
      ]);
      expect(result.exitCode).toBe(0);
      const requests = JSON.parse(result.stdout.toString()) as { status: number; body: string }[];
      expect(requests).toHaveLength(3);
      for (const r of requests) {
        expect(r.status).toBe(200);
        expect(okBody(r)).toEqual({ ok: true, project: "approved" });
      }
    }
  });

  test("refuses anything that is not a POST to the pinned included endpoint", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(h.root, [
      post("https://example.invalid/v1/messages"),
      { method: "GET", path: BASE + "messages" },
      post("messages?beta=true&other=1"),
      { method: "POST", path: "http://127.0.0.1:9999/included/v1/messages" },
      { method: "POST", path: "http://127.0.0.1:7947/included/v1/other" },
    ]);
    expect(result.exitCode).toBe(0);
    const requests = JSON.parse(result.stdout.toString()) as { error?: string }[];
    expect(requests).toHaveLength(5);
    for (const r of requests) expect(r.error).toContain("outside scoped dispatch");
  });

  test("hard-stops at the post cap with a clear error", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(
      h.root,
      [post("messages", {}), post("responses", {}), post("messages", {})],
      { PENUMBRA_AGENTIC_POST_CAP: "2" },
    );
    expect(result.exitCode).toBe(0);
    const requests = JSON.parse(result.stdout.toString()) as {
      status?: number;
      error?: string;
    }[];
    expect(requests[0]?.status).toBe(200);
    expect(requests[1]?.status).toBe(200);
    expect(requests[2]?.error).toContain("post cap");
    expect(requests[2]?.error).toContain("2");
  });

  test("refuses concurrent POSTs so the loop stays strictly sequential", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(h.root, [
      { parallel: [post("messages", {}), post("responses", {})] } as Step,
    ]);
    expect(result.exitCode).toBe(0);
    const [entry] = JSON.parse(result.stdout.toString()) as {
      parallel: { status?: number; error?: string }[];
    }[];
    const statuses = entry.parallel.map((r) => (r.status === 200 ? "ok" : "error"));
    expect(statuses).toEqual(["ok", "error"]);
    expect(entry.parallel[1]?.error).toContain("concurrent");
  });

  test("holds the sequential slot until the response body terminates, not at headers", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(h.root, [
      {
        stream: {
          probe: post("messages", { stream: "open" }),
          overlap: post("responses", {}),
          release: "cancel",
          after: post("messages", {}),
        },
      },
      {
        stream: {
          probe: post("messages", { stream: "error" }),
          overlap: post("responses", {}),
          release: "error",
          after: post("messages", {}),
        },
      },
    ]);
    expect(result.exitCode).toBe(0);
    const entries = JSON.parse(result.stdout.toString()) as {
      stream: {
        first_chunk: boolean;
        overlap: { status?: number; error?: string };
        release: string;
        after: { status?: number; error?: string };
      };
    }[];
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      // The streamed response delivered headers + a first chunk and stayed open.
      expect(entry.stream.first_chunk).toBe(true);
      // A second POST while the body is live must be refused.
      expect(entry.stream.overlap.error).toContain("concurrent");
      // After the body cancels or errors, the slot releases.
      expect(entry.stream.after.status).toBe(200);
      expect(okBody(entry.stream.after)).toEqual({ ok: true, project: "approved" });
    }
  });

  test("refuses requests after the post window expires", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(
      h.root,
      [post("messages", {}), { ...post("responses", {}), sleep_ms: 50 }],
      { PENUMBRA_AGENTIC_POST_WINDOW_MS: "30" },
    );
    expect(result.exitCode).toBe(0);
    const requests = JSON.parse(result.stdout.toString()) as {
      status?: number;
      error?: string;
    }[];
    expect(requests[0]?.status).toBe(200);
    expect(requests[1]?.error).toContain("window");
  });

  test("fails closed when cap or window env is not a positive integer", () => {
    const h = harness();
    dirs.push(h.dir);
    for (const extraEnv of [
      { PENUMBRA_AGENTIC_POST_CAP: "abc" },
      { PENUMBRA_AGENTIC_POST_CAP: "0" },
      { PENUMBRA_AGENTIC_POST_WINDOW_MS: "-5" },
      { PENUMBRA_AGENTIC_POST_WINDOW_MS: "1.5" },
    ]) {
      const result = h.run(h.root, [post("messages")], extraEnv);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("PENUMBRA_AGENTIC_POST_");
    }
  });

  test("still refuses retry preambles and caller-supplied project fields", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(h.root, [
      post("responses", { project: "other" }),
      post("responses", { message: "[penumbra] In-worker turn retry:" }),
      post("messages", {
        messages: [{ content: [{ text: "[penumbra] In-worker turn retry: earlier attempt" }] }],
      }),
      post("messages", {
        messages: [
          { content: [{ text: "Review the literal [penumbra] In-worker turn retry: here" }] },
        ],
      }),
      post("messages"),
    ]);
    expect(result.exitCode).toBe(0);
    const requests = JSON.parse(result.stdout.toString()) as {
      status?: number;
      error?: string;
      body?: string;
    }[];
    expect(requests[0]?.error).toContain("conflicting dispatch");
    expect(requests[1]?.error).toContain("conflicting dispatch");
    expect(requests[2]?.error).toContain("conflicting dispatch");
    expect(requests[3]?.status).toBe(200);
    expect(okBody(requests[3]!)).toEqual({ ok: true, project: "approved" });
    expect(requests[4]?.error).toContain("invalid scoped dispatch body");
  });

  test("refuses to boot from an unregistered dispatch root", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(h.unrelated, [post("messages")]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("unregistered dispatch root");
  });
});
