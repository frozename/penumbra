import { afterEach, expect, test } from "bun:test";

import { DaemonClient } from "@src/daemon-client.js";
import { laneCloseHandler } from "@src/tools/lane-close.js";
import { laneLedgerRecentHandler } from "@src/tools/lane-ledger-recent.js";
import { laneOpenHandler } from "@src/tools/lane-open.js";

import { asGlobalFetch, bodyAsString, requestUrl } from "./helpers.js";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(handler: (input: FetchInput, init?: FetchInit) => Promise<Response>): void {
  globalThis.fetch = asGlobalFetch(handler);
}

async function withAmbientHandoffEnv(
  value: string | undefined,
  run: () => Promise<void>,
): Promise<void> {
  const previous = process.env["PENUMBRA_HANDOFF_ID"];
  if (value === undefined) {
    delete process.env["PENUMBRA_HANDOFF_ID"];
  } else {
    process.env["PENUMBRA_HANDOFF_ID"] = value;
  }
  try {
    await run();
  } finally {
    if (previous === undefined) {
      delete process.env["PENUMBRA_HANDOFF_ID"];
    } else {
      process.env["PENUMBRA_HANDOFF_ID"] = previous;
    }
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

test("dispatchLand, its poll, and the formerly raw client paths declare the ambient handoff", async () => {
  const seen: { method: string; path: string; ambient: string | null }[] = [];
  mockFetch((input: FetchInput, init?: FetchInit) => {
    const url = new URL(requestUrl(input));
    seen.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      ambient: new Headers(init?.headers).get("x-penumbra-handoff-id"),
    });
    if (url.pathname === "/dispatch/land") {
      return Promise.resolve(jsonResponse({ task_id: "land-task-1" }, 202));
    }
    if (url.pathname === "/dispatch/land/land-task-1") {
      return Promise.resolve(jsonResponse({ status: "done", result: { ok: true } }));
    }
    if (url.pathname === "/handoffs/h-status/status") {
      return Promise.resolve(
        jsonResponse({
          handoff_id: "h-status",
          status: "completed",
          error_summary: null,
          branch_name: null,
          worker_id: null,
          started_at: null,
          resolved_at: null,
          latency_seconds: null,
          reliability: {
            status: "complete",
            trustworthy: true,
            recommended_action: "accept",
            summary: "done",
          },
        }),
      );
    }
    if (url.pathname === "/tasks/lease") {
      return Promise.resolve(
        jsonResponse({
          task_id: "task-1",
          prompt: "inspect the queue",
          acceptance_criteria: null,
          expected_artifacts: null,
          lease_id: "lease-1",
          expires_at: 1,
        }),
      );
    }
    return Promise.resolve(jsonResponse({ error: "unexpected path" }, 404));
  });

  await withAmbientHandoffEnv("h-ambient-raw", async (): Promise<void> => {
    const client = new DaemonClient({ baseUrl: "http://daemon", token: "tk" });
    await client.dispatchLand({
      handoff_id: "h-ambient-raw",
      commit_message: "fixture commit",
      timeout_ms: 10,
    });
    await client.getHandoffStatus("h-status");
    await client.taskNext({ agent_id: "fixture-agent" });
  });

  expect(seen).toEqual([
    { method: "POST", path: "/dispatch/land", ambient: "h-ambient-raw" },
    { method: "GET", path: "/dispatch/land/land-task-1", ambient: "h-ambient-raw" },
    { method: "GET", path: "/handoffs/h-status/status", ambient: "h-ambient-raw" },
    { method: "POST", path: "/tasks/lease", ambient: "h-ambient-raw" },
  ]);
});

test("the lane tools' daemon requests declare the ambient handoff", async () => {
  const seen: { method: string; path: string; ambient: string | null }[] = [];
  mockFetch((input: FetchInput, init?: FetchInit) => {
    const url = new URL(requestUrl(input));
    seen.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      ambient: new Headers(init?.headers).get("x-penumbra-handoff-id"),
    });
    if (url.pathname === "/lanes/open") {
      const body = JSON.parse(bodyAsString(init?.body)) as { lane_id: string };
      return Promise.resolve(
        jsonResponse({
          lane_id: body.lane_id,
          ts_opened: "2026-05-12T00:00:00Z",
          ts_closed: null,
          task_class: "STANDARD",
          implementer_handoff: "h-impl",
          reviewer_handoff: null,
          gate_status: "open",
          recalled_memory_ids: [],
          recalled_query: null,
          override_reason: null,
          metadata_json: "{}",
        }),
      );
    }
    if (url.pathname === "/lanes/close") {
      return Promise.resolve(
        jsonResponse({
          lane_id: "lane-1",
          ts_opened: "2026-05-12T00:00:00Z",
          ts_closed: "2026-05-12T00:01:00Z",
          task_class: "STANDARD",
          implementer_handoff: "h-impl",
          reviewer_handoff: null,
          gate_status: "skipped",
          recalled_memory_ids: [],
          recalled_query: null,
          override_reason: "fixture skip",
          metadata_json: "{}",
        }),
      );
    }
    if (url.pathname === "/lanes/recent") {
      return Promise.resolve(jsonResponse({ lanes: [] }));
    }
    return Promise.resolve(jsonResponse({ error: "unexpected path" }, 404));
  });

  await withAmbientHandoffEnv("h-ambient-lane", async (): Promise<void> => {
    const daemon = new DaemonClient({ baseUrl: "http://daemon", token: "tk" });
    await laneOpenHandler(daemon)({ implementer_handoff_id: "h-impl", task_class: "STANDARD" });
    await laneCloseHandler(daemon)({ lane_id: "lane-1", gate_status: "skipped" });
    await laneLedgerRecentHandler(daemon)({ limit: 1 });
  });

  expect(seen).toEqual([
    { method: "POST", path: "/lanes/open", ambient: "h-ambient-lane" },
    { method: "POST", path: "/lanes/close", ambient: "h-ambient-lane" },
    { method: "GET", path: "/lanes/recent", ambient: "h-ambient-lane" },
  ]);
});

// #713 r16: dispatch_land lost the ambient header because it built its own
// fetch. Every daemon request must go through DaemonClient.fetchDaemon, so a
// hand-written fetch anywhere in the MCP sources fails this test.
test("no MCP source calls fetch directly outside DaemonClient.fetchDaemon", async () => {
  const srcRoot = new URL("../src/", import.meta.url).pathname;
  const offenders: string[] = [];
  for await (const rel of new Bun.Glob("**/*.ts").scan({ cwd: srcRoot })) {
    const text = await Bun.file(`${srcRoot}${rel}`).text();
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      if (!/(?:^|[^\w.])fetch\(/.test(line) && !line.includes("globalThis.fetch(")) continue;
      const allowed =
        rel === "daemon-client.ts" && line.includes("return await fetch(`${baseUrl}${path}`");
      if (!allowed) offenders.push(`${rel}:${String(index + 1)}: ${line.trim()}`);
    }
  }
  expect(offenders).toEqual([]);
});
