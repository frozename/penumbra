import { afterEach, expect, mock, test } from "bun:test";

import { DaemonClient } from "@src/daemon-client.js";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

const originalFetch = globalThis.fetch;
const KEY = "run-7b1f0c2e94a34d68b5c3";

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function captureHeaders(): { path: string; headers: Headers }[] {
  const seen: { path: string; headers: Headers }[] = [];
  const handler = mock((input: FetchInput, init?: FetchInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push({ path: new URL(url).pathname, headers: new Headers(init?.headers) });
    return Promise.resolve(Response.json({ handoff_id: "h", conversation_id: "c", task_id: "t" }));
  });
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
  return seen;
}

function newClient(): DaemonClient {
  return new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
}

test("startChain, taskFile and maestroSessionStartAdhoc send the Idempotency-Key header", async () => {
  const seen = captureHeaders();
  const client = newClient();
  await client.startChain({ initial_agent: "planner", message: "hi" }, { idempotencyKey: KEY });
  await client.taskFile(
    { prompt: "p", created_by_kind: "human", created_by_id: "op" },
    { idempotencyKey: KEY, origin: "draft:x" },
  );
  await client.maestroSessionStartAdhoc(
    {
      message: "m",
      agent_id: "planner",
      wall_clock_budget_ms: 1,
      cost_budget_cents: 1,
      sub_dispatch_budget: 1,
    },
    { idempotencyKey: KEY },
  );
  expect(seen.map((call) => call.path)).toEqual([
    "/chains/start",
    "/tasks",
    "/maestro/sessions/adhoc",
  ]);
  for (const call of seen) expect(call.headers.get("Idempotency-Key")).toBe(KEY);
  expect(seen[1]?.headers.get("x-penumbra-origin")).toBe("draft:x");
});

test("no Idempotency-Key header is sent when the caller supplies none", async () => {
  const seen = captureHeaders();
  const client = newClient();
  await client.startChain({ initial_agent: "planner", message: "hi" });
  await client.taskFile({ prompt: "p", created_by_kind: "human", created_by_id: "op" });
  for (const call of seen) expect(call.headers.has("Idempotency-Key")).toBe(false);
});
