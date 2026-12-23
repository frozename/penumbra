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
  | { upstream_calls: true }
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

  test("defaults the post cap to 25 with no env override", () => {
    const h = harness();
    dirs.push(h.dir);
    const steps: Step[] = [];
    for (let i = 0; i < 26; i++) steps.push(post("messages", {}));
    const result = h.run(h.root, steps);
    expect(result.exitCode).toBe(0);
    const requests = JSON.parse(result.stdout.toString()) as {
      status?: number;
      error?: string;
    }[];
    expect(requests).toHaveLength(26);
    for (const r of requests.slice(0, 25)) expect(r.status).toBe(200);
    expect(requests[25]?.error).toContain("post cap");
    expect(requests[25]?.error).toContain("25");
  });

  test("the 26th POST under the default cap never reaches the relay", () => {
    const h = harness();
    dirs.push(h.dir);
    const steps: Step[] = [];
    for (let i = 0; i < 26; i++) steps.push(post("messages", {}));
    steps.push({ upstream_calls: true });
    const result = h.run(h.root, steps);
    expect(result.exitCode).toBe(0);
    const requests = JSON.parse(result.stdout.toString()) as {
      status?: number;
      error?: string;
      upstream_calls?: number;
    }[];
    expect(requests[25]?.error).toContain("post cap 25 reached");
    // Refused before the upstream fetch: the relay saw exactly the 25 admitted calls.
    expect(requests[26]?.upstream_calls).toBe(25);
  });

  test("an env override of the cap is honoured above and below the default", () => {
    const h = harness();
    dirs.push(h.dir);
    const steps: Step[] = [];
    for (let i = 0; i < 28; i++) steps.push(post("messages", {}));
    steps.push({ upstream_calls: true });
    const result = h.run(h.root, steps, { PENUMBRA_AGENTIC_POST_CAP: "27" });
    expect(result.exitCode).toBe(0);
    const requests = JSON.parse(result.stdout.toString()) as {
      status?: number;
      error?: string;
      upstream_calls?: number;
    }[];
    for (const r of requests.slice(0, 27)) expect(r.status).toBe(200);
    expect(requests[27]?.error).toContain("post cap 27 reached");
    expect(requests[28]?.upstream_calls).toBe(27);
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

  test("cancellation settles the in-flight call and leaves no second request", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(h.root, [
      {
        abort: {
          probe: post("messages", { stream: "open" }),
          after: post("responses", {}),
        },
      } as Step,
    ]);
    expect(result.exitCode).toBe(0);
    const entries = JSON.parse(result.stdout.toString()) as {
      abort: {
        first_chunk: boolean;
        abort_error: string | null;
        settled_ms: number;
        calls_before_abort: number;
        calls_after_abort: number;
        after: { status?: number; body?: string };
      };
    }[];
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    // The streamed call was live, then aborted: the in-flight read settled
    // with an abort error instead of hanging or retrying.
    expect(entry.abort.first_chunk).toBe(true);
    expect(entry.abort.abort_error).toContain("abort");
    // The in-flight read settled promptly with the abort error. This proves
    // the fixture's abort plumbing only: the worker's own cancel path holds
    // the provider slot for PENUMBRA_AGENTIC_CANCEL_GRACE_MS (production.md).
    expect(entry.abort.settled_ms).toBeLessThan(5000);
    // The fixture yields to the event loop after the abort before snapshotting
    // the relay counter, so a late retry would have been counted; none was,
    // and the aborted call released the sequential slot for the follow-up.
    expect(entry.abort.calls_before_abort).toBe(1);
    expect(entry.abort.calls_after_abort).toBe(1);
    expect(entry.abort.after.status).toBe(200);
    expect(okBody(entry.abort.after)).toEqual({ ok: true, project: "approved" });
  });

  test("dispatch nonce stays off by default and is refused from the caller", () => {
    const h = harness();
    dirs.push(h.dir);
    const echo = { PENUMBRA_TEST_ECHO_NONCE: "1" };
    const off = h.run(h.root, [post("messages", {})], echo);
    expect(off.exitCode).toBe(0);
    const offRequests = JSON.parse(off.stdout.toString()) as { body?: string }[];
    // The echo port is on, so an absent nonce header reads back as null.
    expect(JSON.parse(offRequests[0]!.body ?? "{}").nonce_header).toBeNull();

    const forged = h.run(
      h.root,
      [
        {
          method: "POST",
          path: BASE + "messages",
          body: {},
          headers: { "x-penumbra-dispatch-nonce": "caller-forged" },
        },
      ],
      { ...echo, PENUMBRA_AGENTIC_NONCE: "1" },
    );
    expect(forged.exitCode).toBe(0);
    const forgedRequests = JSON.parse(forged.stdout.toString()) as { error?: string }[];
    expect(forgedRequests[0]?.error).toContain("caller-supplied dispatch nonce");

    const bad = h.run(h.root, [post("messages", {})], { PENUMBRA_AGENTIC_NONCE: "yes" });
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr.toString()).toContain("PENUMBRA_AGENTIC_NONCE");
  });

  test("the enabled nonce is one per process, stable across its POSTs", () => {
    const h = harness();
    dirs.push(h.dir);
    const env = { PENUMBRA_TEST_ECHO_NONCE: "1", PENUMBRA_AGENTIC_NONCE: "1" };
    const readNonce = (result: ReturnType<typeof h.run>): string => {
      expect(result.exitCode).toBe(0);
      const requests = JSON.parse(result.stdout.toString()) as { body?: string }[];
      const nonces = requests.map(
        (r) => (JSON.parse(r.body ?? "{}") as { nonce_header?: string }).nonce_header,
      );
      for (const nonce of nonces) expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
      return new Set(nonces).size === 1 ? (nonces[0] as string) : "";
    };
    const first = readNonce(h.run(h.root, [post("messages", {}), post("responses", {})], env));
    const second = readNonce(h.run(h.root, [post("messages", {})], env));
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    // Per-process nonce: stable within one dispatch process, distinct across
    // processes (so a restarted process cannot replay the old handoff's calls).
    expect(first).not.toBe(second);
  });

  test("refuses to boot from an unregistered dispatch root", () => {
    const h = harness();
    dirs.push(h.dir);
    const result = h.run(h.unrelated, [post("messages")]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("unregistered dispatch root");
  });
});
