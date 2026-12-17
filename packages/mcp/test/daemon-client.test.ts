import { afterEach, expect, mock, test } from "bun:test";

import {
  DaemonClient,
  DaemonHttpError,
  DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
} from "../src/daemon-client.js";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];
type FetchHandler = (input: FetchInput, init?: FetchInit) => Promise<Response>;

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(handler: FetchHandler): void {
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
}

function readUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function readBody(init?: FetchInit): string {
  const body = init?.body;
  if (typeof body !== "string") {
    throw new Error("expected string body in test fetch mock");
  }
  return body;
}

function readJsonBody(init?: FetchInit): unknown {
  return JSON.parse(readBody(init));
}

test("observe POSTs to /observations with bearer token", async () => {
  const received: { url: string; headers: Headers; body: unknown }[] = [];
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      received.push({
        url: readUrl(input),
        headers: new Headers(init?.headers),
        body: readJsonBody(init),
      });
      return Promise.resolve(Response.json({ event_id: "x" }));
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const r = await c.observe({
    source: "mcp",
    event_type: "agent-prompt",
    ts: "2026-04-23T12:00:00Z",
    lane: "local",
    payload_json: {},
    user_id: "u1",
    machine_id: "m1",
  });
  expect(r.event_id).toBe("x");
  expect(received).toHaveLength(1);
  expect(received[0]?.url).toBe("http://localhost:1234/observations");
  expect(received[0]?.headers.get("authorization")).toBe("Bearer tk");
});

test("recall POSTs to /recall and returns results", async () => {
  mockFetch(
    mock(() =>
      Promise.resolve(
        Response.json({
          results: [
            {
              id: "a",
              tier: "t1",
              score: 0.9,
              body: "x",
              title: null,
              project_id: null,
              source_session_ids: [],
              created_at: "now",
            },
          ],
        }),
      ),
    ),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const r = await c.recall({ query: "q", project_id: null });
  expect(r.results[0]?.id).toBe("a");
});

test("recall throws on non-2xx", async () => {
  mockFetch(mock(() => Promise.resolve(new Response("boom", { status: 500 }))));
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  let thrown: unknown = null;
  try {
    await c.recall({ query: "q", project_id: null });
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toMatch(/HTTP 500/);
});

test("resolves baseUrl/token lazily so daemon restarts at a new port stay reachable", async () => {
  const seen: string[] = [];
  mockFetch(
    mock((input: FetchInput) => {
      seen.push(readUrl(input));
      return Promise.resolve(Response.json({ ok: true }));
    }),
  );
  let current = { baseUrl: "http://localhost:1234", token: "tk1" };
  const c = new DaemonClient({ resolve: (): { baseUrl: string; token: string } => current });
  await c.endSession("s1");
  current = { baseUrl: "http://localhost:4321", token: "tk2" };
  const r = await c.endSession("s2");
  expect(seen).toEqual([
    "http://localhost:1234/sessions/end",
    "http://localhost:4321/sessions/end",
  ]);
  expect(r.ok).toBe(true);
});

test("endSession POSTs to /sessions/end with session_id body", async () => {
  const received: { url: string; body: unknown }[] = [];
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      received.push({
        url: new URL(readUrl(input)).pathname,
        body: readJsonBody(init),
      });
      return Promise.resolve(Response.json({ ok: true }));
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const r = await c.endSession("sess-123");
  expect(received).toHaveLength(1);
  expect(received[0]?.url).toBe("/sessions/end");
  expect(received[0]?.body).toEqual({ session_id: "sess-123" });
  expect(r.ok).toBe(true);
});

test("listChainAgents GETs /chains/agents and returns ordered names", async () => {
  const receivedPaths: string[] = [];
  mockFetch(
    mock((input: FetchInput) => {
      receivedPaths.push(new URL(readUrl(input)).pathname);
      return Promise.resolve(
        Response.json({ agents: [{ name: "planner" }, { name: "executor" }] }),
      );
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const r = await c.listChainAgents();
  expect(receivedPaths).toEqual(["/chains/agents"]);
  expect(r).toEqual({ agents: [{ name: "planner" }, { name: "executor" }] });
});

test("workflowReport GETs /workflows/report with encoded filters", async () => {
  const received: { path: string; search: string }[] = [];
  mockFetch((input: FetchInput) => {
    const url = new URL(readUrl(input));
    received.push({ path: url.pathname, search: url.search });
    return Promise.resolve(Response.json({ window: {}, rows: [] }));
  });
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const result = await c.workflowReport({ window_hours: 24, project_id: "proj/a b" });

  expect(received).toEqual([
    { path: "/workflows/report", search: "?window_hours=24&project_id=proj%2Fa+b" },
  ]);
  expect(result).toEqual({ window: {}, rows: [] });
});

test("workflowReport applies the default daemon deadline to filtered and unfiltered GETs", async () => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const originalFetchForTest = globalThis.fetch;
  const controller = new AbortController();
  const timeoutCalls: number[] = [];
  const requests: { path: string; search: string; signal: AbortSignal | undefined }[] = [];
  AbortSignal.timeout = (ms: number): AbortSignal => {
    timeoutCalls.push(ms);
    return controller.signal;
  };

  try {
    globalThis.fetch = ((input: FetchInput, init?: FetchInit) => {
      const url = new URL(readUrl(input));
      requests.push({
        path: url.pathname,
        search: url.search,
        signal: init?.signal ?? undefined,
      });
      return Promise.resolve(Response.json({ window: {}, rows: [] }));
    }) as typeof fetch;
    const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });

    await c.workflowReport({ window_hours: 24, project_id: "proj/a b" });
    await c.workflowReport({});

    expect(timeoutCalls).toEqual([
      DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
      DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
    ]);
    expect(requests).toEqual([
      {
        path: "/workflows/report",
        search: "?window_hours=24&project_id=proj%2Fa+b",
        signal: controller.signal,
      },
      { path: "/workflows/report", search: "", signal: controller.signal },
    ]);
  } finally {
    AbortSignal.timeout = originalTimeout;
    globalThis.fetch = originalFetchForTest;
  }
});

test("workflowReport propagates the exact TimeoutError from an aborted request", async () => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const originalFetchForTest = globalThis.fetch;
  const controller = new AbortController();
  const timeoutError = new DOMException("workflow report request timed out", "TimeoutError");
  let timeoutMs: number | undefined;
  let seenSignal: AbortSignal | undefined;
  AbortSignal.timeout = (ms: number): AbortSignal => {
    timeoutMs = ms;
    return controller.signal;
  };

  try {
    globalThis.fetch = ((_input: FetchInput, init?: FetchInit) => {
      const signal = init?.signal ?? undefined;
      seenSignal = signal;
      if (signal === undefined) {
        return Promise.reject(new Error("workflowReport fetch received no AbortSignal"));
      }
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(signal.reason as Error);
          },
          { once: true },
        );
      });
    }) as typeof fetch;
    const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
    const outcome = c.workflowReport({}).then(
      () => undefined,
      (error: unknown) => error,
    );

    controller.abort(timeoutError);
    const thrown = await outcome;

    expect(timeoutMs).toBe(DEFAULT_DAEMON_REQUEST_TIMEOUT_MS);
    expect(seenSignal).toBe(controller.signal);
    expect(thrown).toBe(timeoutError);
    expect((thrown as Error).name).toBe("TimeoutError");
  } finally {
    AbortSignal.timeout = originalTimeout;
    globalThis.fetch = originalFetchForTest;
  }
});

test("reconcilerSweepOrphanPrs POSTs to /reconciler/sweep-orphan-prs", async () => {
  const received: { path: string; body: unknown }[] = [];
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      received.push({ path: new URL(readUrl(input)).pathname, body: readJsonBody(init) });
      return Promise.resolve(
        Response.json({ scanned: 3, superseded: 1, stale: 1, errored: 0, actions: [] }),
      );
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const result = await c.reconcilerSweepOrphanPrs({ dry_run: true, max_close: 5 });
  expect(received[0]?.path).toBe("/reconciler/sweep-orphan-prs");
  expect(received[0]?.body).toEqual({ dry_run: true, max_close: 5 });
  expect(result).toEqual({ scanned: 3, superseded: 1, stale: 1, errored: 0, actions: [] });
});

test("reconcilerVerdicts GETs /reconciler/verdicts with filters", async () => {
  const received: { path: string; search: string }[] = [];
  mockFetch(
    mock((input: FetchInput) => {
      const url = new URL(readUrl(input));
      received.push({ path: url.pathname, search: url.search });
      return Promise.resolve(Response.json({ verdicts: [] }));
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const result = await c.reconcilerVerdicts({
    since: "2026-05-07T00:00:00.000Z",
    limit: 5,
    only_unverified: true,
  });
  expect(received[0]?.path).toBe("/reconciler/verdicts");
  expect(received[0]?.search).toContain("since=2026-05-07T00%3A00%3A00.000Z");
  expect(received[0]?.search).toContain("limit=5");
  expect(received[0]?.search).toContain("only_unverified=true");
  expect(result).toEqual({ verdicts: [] });
});

test("getFederationTools GETs the agent federation tools route with bearer auth", async () => {
  const received: { path: string; headers: Headers }[] = [];
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      received.push({
        path: new URL(readUrl(input)).pathname,
        headers: new Headers(init?.headers),
      });
      return Promise.resolve(
        Response.json({ tools: [{ name: "ha:state_get", description: "x" }] }),
      );
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const result = await c.getFederationTools("agent-1");
  expect(received).toHaveLength(1);
  expect(received[0]?.path).toBe("/long-lived/agents/agent-1/federation-tools");
  expect(received[0]?.headers.get("authorization")).toBe("Bearer tk");
  expect(result).toEqual({ tools: [{ name: "ha:state_get", description: "x" }] });
});

test("longLivedStateSet POSTs to /long-lived/<id>/state with body wrapped under partial", async () => {
  const received: { path: string; body: unknown }[] = [];
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      received.push({ path: new URL(readUrl(input)).pathname, body: readJsonBody(init) });
      return Promise.resolve(Response.json({ ok: true }));
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  await c.longLivedStateSet("home-mgmt", { intent_summary: "probe" });
  expect(received[0]?.path).toBe("/long-lived/home-mgmt/state");
  expect(received[0]?.body).toEqual({ partial: { intent_summary: "probe" } });
});

test("dispatchLand throws DaemonHttpError when the async task reports status=failed", async () => {
  let postCount = 0;
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      const url = new URL(readUrl(input));
      if (init?.method === "POST" && url.pathname === "/dispatch/land") {
        postCount += 1;
        return Promise.resolve(Response.json({ task_id: "task-async-1" }, { status: 202 }));
      }
      if (url.pathname === "/dispatch/land/task-async-1") {
        return Promise.resolve(
          Response.json({
            status: "failed",
            error: { code: "lifecycle_busy", message: "another land in flight" },
          }),
        );
      }
      throw new Error(`unexpected fetch: ${url.pathname}`);
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  let thrown: unknown = null;
  try {
    await c.dispatchLand({ handoff_id: "h-1", commit_message: "feat: msg" });
  } catch (err) {
    thrown = err;
  }
  expect(postCount).toBe(1);
  expect(thrown).toBeInstanceOf(DaemonHttpError);
  const httpErr = thrown as DaemonHttpError;
  expect(httpErr.status).toBe(500);
  expect(httpErr.message).toContain("task-async-1");
  expect(httpErr.message).toContain("lifecycle_busy");
  expect(httpErr.body).toEqual({ code: "lifecycle_busy", message: "another land in flight" });
});

test("dispatchLand returns the completed async task result", async () => {
  const expected = { commit_sha: "abc123", branch_deleted: true, pr_closed: false };
  mockFetch((input: FetchInput, init?: FetchInit) => {
    const url = new URL(readUrl(input));
    if (init?.method === "POST" && url.pathname === "/dispatch/land") {
      return Promise.resolve(Response.json({ task_id: "task-complete-1" }, { status: 202 }));
    }
    if (url.pathname === "/dispatch/land/task-complete-1") {
      return Promise.resolve(Response.json({ status: "done", result: expected }));
    }
    throw new Error(`unexpected fetch: ${url.pathname}`);
  });
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  expect(
    await c.dispatchLand({ handoff_id: "h-complete", commit_message: "feat: complete" }),
  ).toEqual(expected);
});

test("dispatchLand surfaces the failing verdict check and compared head SHAs on HTTP 409", async () => {
  mockFetch(
    mock(() =>
      Promise.resolve(
        Response.json(
          {
            error: {
              code: "verdict_unverified",
              check: "typecheck",
              verdict_head_sha: "verified-head",
              branch_head_sha: "current-head",
            },
          },
          { status: 409 },
        ),
      ),
    ),
  );
  const client = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });

  let thrown: unknown = null;
  try {
    await client.dispatchLand({ handoff_id: "h-stale", commit_message: "fix: stale verdict" });
  } catch (err) {
    thrown = err;
  }

  expect(thrown).toBeInstanceOf(DaemonHttpError);
  const httpErr = thrown as DaemonHttpError;
  expect(httpErr.status).toBe(409);
  expect(httpErr.message).toContain("verdict_unverified");
  expect(httpErr.message).toContain("check=typecheck");
  expect(httpErr.message).toContain("verdict_head_sha=verified-head");
  expect(httpErr.message).toContain("branch_head_sha=current-head");
});

test("dispatchLand resolves { status: 'still_running', task_id } instead of throwing on client-side poll timeout", async () => {
  let pollCount = 0;
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      const url = new URL(readUrl(input));
      if (init?.method === "POST" && url.pathname === "/dispatch/land") {
        return Promise.resolve(Response.json({ task_id: "task-slow-1" }, { status: 202 }));
      }
      if (url.pathname === "/dispatch/land/task-slow-1") {
        pollCount += 1;
        return Promise.resolve(Response.json({ status: "running" }));
      }
      throw new Error(`unexpected fetch: ${url.pathname}`);
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const started = Date.now();
  const out = await c.dispatchLand({
    handoff_id: "h-slow",
    commit_message: "feat: slow",
    timeout_ms: 400,
  });
  const elapsed = Date.now() - started;
  expect(out).toEqual({
    status: "still_running",
    task_id: "task-slow-1",
    resume_url: "/dispatch/land/task-slow-1",
  });
  expect(pollCount).toBeGreaterThanOrEqual(2);
  expect(elapsed).toBeLessThan(5_000);
});

test("dispatchLand bounds slow polling by the elapsed timeout", async () => {
  mockFetch(async (input: FetchInput, init?: FetchInit) => {
    const url = new URL(readUrl(input));
    if (init?.method === "POST" && url.pathname === "/dispatch/land") {
      return Response.json({ task_id: "task-slow-polls" }, { status: 202 });
    }
    if (url.pathname === "/dispatch/land/task-slow-polls") {
      await Bun.sleep(400);
      return Response.json({ status: "running" });
    }
    throw new Error(`unexpected fetch: ${url.pathname}`);
  });
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const started = Date.now();
  const out = await c.dispatchLand({
    handoff_id: "h-slow-polls",
    commit_message: "feat: slow polls",
    timeout_ms: 1_000,
  });
  const elapsed = Date.now() - started;
  expect(out).toEqual({
    status: "still_running",
    task_id: "task-slow-polls",
    resume_url: "/dispatch/land/task-slow-polls",
  });
  expect(elapsed).toBeLessThan(1_800);
});

test("dispatchLand resolves still_running when a poll reaches its request deadline", async () => {
  mockFetch((input: FetchInput, init?: FetchInit) => {
    const url = new URL(readUrl(input));
    if (init?.method === "POST" && url.pathname === "/dispatch/land") {
      return Promise.resolve(Response.json({ task_id: "task-poll-timeout" }, { status: 202 }));
    }
    if (url.pathname === "/dispatch/land/task-poll-timeout") {
      const error = new Error("poll timed out");
      error.name = "TimeoutError";
      return Promise.reject(error);
    }
    throw new Error(`unexpected fetch: ${url.pathname}`);
  });
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const out = await c.dispatchLand({
    handoff_id: "h-poll-timeout",
    commit_message: "feat: poll timeout",
    timeout_ms: 1_000,
  });
  expect(out).toEqual({
    status: "still_running",
    task_id: "task-poll-timeout",
    resume_url: "/dispatch/land/task-poll-timeout",
  });
});

test("dispatchLand propagates non-timeout poll transport errors", async () => {
  const expected = new TypeError("connection reset");
  mockFetch((input: FetchInput, init?: FetchInit) => {
    const url = new URL(readUrl(input));
    if (init?.method === "POST" && url.pathname === "/dispatch/land") {
      return Promise.resolve(Response.json({ task_id: "task-network-error" }, { status: 202 }));
    }
    if (url.pathname === "/dispatch/land/task-network-error") {
      return Promise.reject(expected);
    }
    throw new Error(`unexpected fetch: ${url.pathname}`);
  });
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  let thrown: unknown = null;
  try {
    await c.dispatchLand({ handoff_id: "h-network-error", commit_message: "feat: network error" });
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBe(expected);
});

test("dispatchLand does not forward timeout_ms in the daemon POST body", async () => {
  let receivedBody: unknown = null;
  mockFetch(
    mock((input: FetchInput, init?: FetchInit) => {
      const url = new URL(readUrl(input));
      if (init?.method === "POST" && url.pathname === "/dispatch/land") {
        receivedBody = readJsonBody(init);
        return Promise.resolve(
          Response.json({ ok: true, commit_sha: "abc", branch_deleted: true, pr_closed: false }),
        );
      }
      throw new Error(`unexpected fetch: ${url.pathname}`);
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  await c.dispatchLand({
    handoff_id: "h-fast",
    commit_message: "feat: fast",
    timeout_ms: 10_000,
  });
  expect(receivedBody).toEqual({
    handoff_id: "h-fast",
    commit_message: "feat: fast",
  });
});

test("mcpCall POSTs to /long-lived/mcp/call with the request body", async () => {
  let received: unknown = null;
  mockFetch(
    mock((_input: FetchInput, init?: FetchInit) => {
      received = readJsonBody(init);
      return Promise.resolve(Response.json({ action_status: "executed", result: { ok: true } }));
    }),
  );
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  const result = await c.mcpCall({
    agent_id: "agent-1",
    tick_id: "tick-1",
    tool: "ha:state_get",
    args: { x: 1 },
  });
  expect(received).toEqual({
    agent_id: "agent-1",
    tick_id: "tick-1",
    tool: "ha:state_get",
    args: { x: 1 },
  });
  expect(result).toEqual({ action_status: "executed", result: { ok: true } });
});

test("getLatestHandoff attaches an AbortSignal deadline when the caller passes timeoutMs", async () => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const controller = new AbortController();
  const timeoutCalls: number[] = [];
  AbortSignal.timeout = (ms: number): AbortSignal => {
    timeoutCalls.push(ms);
    return controller.signal;
  };
  let seenSignal: AbortSignal | undefined;
  try {
    mockFetch((_input: FetchInput, init?: FetchInit) => {
      seenSignal = init?.signal ?? undefined;
      return Promise.resolve(
        Response.json({
          handoff: { handoff_id: "h1", status: "running", conversation_id: "c1" },
        }),
      );
    });
    const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
    await c.getLatestHandoff("conv-1", { timeoutMs: 5000 });
    expect(seenSignal).toBe(controller.signal);
    expect(timeoutCalls).toEqual([5000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

// Fail-closed tripwire: this one is GREEN before and after the change. POST
// /workflows/wait long-polls for up to 1_800_000 ms and owns its own budget;
// an unconditional default deadline on the shared `post()` would sever it.
test("workflowWait sends no AbortSignal so long-poll routes keep owning their own budget", async () => {
  let called = false;
  let seenSignal: AbortSignal | undefined;
  mockFetch((_input: FetchInput, init?: FetchInit) => {
    called = true;
    seenSignal = init?.signal ?? undefined;
    return Promise.resolve(Response.json({ status: "completed" }));
  });
  const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
  await c.workflowWait({ workflow_run_id: "r1", timeout_ms: 1_800_000 });
  expect(called).toBe(true);
  expect(seenSignal).toBeUndefined();
});

// #713: the daemon authenticates the penumbra MCP server with the shared
// config token, so the only identity it can inherit an isolation requirement
// from is the dispatch the MCP declares via PENUMBRA_HANDOFF_ID. The header
// must ride every central request, not just chain starts, so the daemon can
// enforce the raise server-side on every on-behalf start path.
function withAmbientHandoffEnv(value: string | undefined, run: () => Promise<void>): Promise<void> {
  const previous = process.env["PENUMBRA_HANDOFF_ID"];
  if (value === undefined) {
    delete process.env["PENUMBRA_HANDOFF_ID"];
  } else {
    process.env["PENUMBRA_HANDOFF_ID"] = value;
  }
  return run().finally((): void => {
    if (previous === undefined) {
      delete process.env["PENUMBRA_HANDOFF_ID"];
    } else {
      process.env["PENUMBRA_HANDOFF_ID"] = previous;
    }
  });
}

test("every central daemon request declares the ambient handoff header", async () => {
  const headers: (string | null)[] = [];
  mockFetch((_input: FetchInput, init?: FetchInit) => {
    headers.push(new Headers(init?.headers).get("x-penumbra-handoff-id"));
    return Promise.resolve(Response.json({ handoff: { handoff_id: "h1", status: "running" } }));
  });
  await withAmbientHandoffEnv("h-ambient-1", async (): Promise<void> => {
    const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
    await c.getHandoff("h1");
    await c.taskSyncGhNow();
  });
  expect(headers).toEqual(["h-ambient-1", "h-ambient-1"]);
});

test("no ambient handoff header is sent when the dispatch env is unset", async () => {
  const headers: (string | null)[] = [];
  mockFetch((_input: FetchInput, init?: FetchInit) => {
    headers.push(new Headers(init?.headers).get("x-penumbra-handoff-id"));
    return Promise.resolve(Response.json({ handoff: { handoff_id: "h1", status: "running" } }));
  });
  await withAmbientHandoffEnv(undefined, async (): Promise<void> => {
    const c = new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
    await c.getHandoff("h1");
  });
  expect(headers).toEqual([null]);
});
