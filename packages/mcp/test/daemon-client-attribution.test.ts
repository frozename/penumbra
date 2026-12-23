import type { Attribution } from "@penumbra/api-contract";

import { afterEach, expect, mock, test } from "bun:test";

import { DaemonClient } from "@src/daemon-client.js";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const ATTRIBUTION: Attribution = { v: 1, workspace: "wsp_1", session: "ses_1", run: "run_1" };

function captureBodies(): { path: string; body: unknown }[] {
  const seen: { path: string; body: unknown }[] = [];
  const handler = mock((input: FetchInput, init?: FetchInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push({
      path: new URL(url).pathname,
      body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null,
    });
    return Promise.resolve(Response.json({ handoff_id: "h", conversation_id: "c" }));
  });
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
  return seen;
}

function newClient(): DaemonClient {
  return new DaemonClient({ baseUrl: "http://localhost:1234", token: "tk" });
}

test("startChain, taskFile and maestroSessionStartAdhoc pass attribution through untouched", async () => {
  const seen = captureBodies();
  const client = newClient();
  await client.startChain({ initial_agent: "planner", message: "hi", attribution: ATTRIBUTION });
  await client.taskFile({
    prompt: "p",
    created_by_kind: "human",
    created_by_id: "op",
    attribution: ATTRIBUTION,
  });
  await client.maestroSessionStartAdhoc({
    message: "m",
    agent_id: "planner",
    wall_clock_budget_ms: 1,
    cost_budget_cents: 1,
    sub_dispatch_budget: 1,
    attribution: ATTRIBUTION,
  });
  expect(seen.map((call) => call.path)).toEqual([
    "/chains/start",
    "/tasks",
    "/maestro/sessions/adhoc",
  ]);
  for (const call of seen) {
    expect((call.body as { attribution?: unknown }).attribution).toEqual(ATTRIBUTION);
  }
});

test("startChain sends no attribution key when the caller supplies none", async () => {
  const seen = captureBodies();
  await newClient().startChain({ initial_agent: "planner", message: "hi" });
  expect(seen[0]?.body).not.toHaveProperty("attribution");
});
