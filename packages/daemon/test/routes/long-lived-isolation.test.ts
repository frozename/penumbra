import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { setPrincipalForTest } from "@src/auth.js";
import {
  longLivedApproveActionRoute,
  longLivedInjectGoalRoute,
  longLivedPauseRoute,
  longLivedResumeRoute,
  longLivedStateSetRoute,
  longLivedTickRoute,
} from "@src/routes/long-lived.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

let services: Services;

beforeEach(() => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  services = buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/long-lived-isolation-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: (): Date => new Date("2026-05-21T10:00:00Z"),
  });
});

function recordRequirement(handoffId: string, requirement: "none" | "t1_required"): void {
  services.dispatchEventLog.record({
    handoff_id: handoffId,
    source: "daemon",
    kind: "dispatch.isolation_requirement",
    ts: "2026-05-21T10:00:00Z",
    meta: { requirement },
  });
}

function request(
  url: string,
  init: RequestInit = {},
  headers: Record<string, string> = {},
): Request {
  const req = new Request(`http://x${url}`, {
    ...init,
    headers: { "content-type": "application/json", ...headers },
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return req;
}

async function errorCode(res: Response): Promise<string | undefined> {
  const body = (await res.json()) as { error?: { code?: string } };
  return body.error?.code;
}

// #713: a tick's chain start outlives the request and scheduled ticks have no
// starter, so the ambient requirement is enforced by refusing at the request
// boundary instead of threading it through.
describe("long-lived tick routes refuse an ambient t1_required caller", () => {
  test("POST tick is refused with 409 when the ambient dispatch requires t1", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = longLivedTickRoute(
      request(
        "/long-lived/home/tick",
        { method: "POST" },
        { "x-penumbra-handoff-id": "h-ambient" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("ambient_isolation_required");
  });

  test("POST tick passes the isolation gate without an ambient dispatch", async () => {
    const res = longLivedTickRoute(
      request("/long-lived/home/tick", { method: "POST" }),
      "home",
      services,
    );
    // No long_lived_agents row: the route gets past the isolation gate and
    // reports the agent as missing instead.
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("not_found");
  });

  test("POST tick is not refused for an unknown ambient handoff", () => {
    const res = longLivedTickRoute(
      request(
        "/long-lived/home/tick",
        { method: "POST" },
        { "x-penumbra-handoff-id": "h-unknown" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(404);
  });

  test("POST tick is not refused for a none ambient handoff", () => {
    recordRequirement("h-free", "none");
    const res = longLivedTickRoute(
      request("/long-lived/home/tick", { method: "POST" }, { "x-penumbra-handoff-id": "h-free" }),
      "home",
      services,
    );
    expect(res.status).toBe(404);
  });

  test("POST inject_goal is refused with 409 when the ambient dispatch requires t1", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = await longLivedInjectGoalRoute(
      request(
        "/long-lived/home/inject-goal",
        { method: "POST", body: JSON.stringify({ goal: "do the thing" }) },
        { "x-penumbra-handoff-id": "h-ambient" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("ambient_isolation_required");
  });

  test("POST approve is refused with 409 when the ambient dispatch requires t1", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = await longLivedApproveActionRoute(
      request(
        "/long-lived/actions/act-1/approve",
        { method: "POST", body: JSON.stringify({ decided_by: "tester" }) },
        { "x-penumbra-handoff-id": "h-ambient" },
      ),
      "act-1",
      services,
    );
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("ambient_isolation_required");
  });

  // #713 r8: state_set plants working_memory.pending_goals, which the next
  // scheduled tick renders through stampPrompt and runs unconstrained — the
  // same bypass inject-goal's refusal closed — so a working_memory write is
  // refused under a t1_required ambient dispatch just like a tick.
  const WORKING_MEMORY = {
    version: 1,
    updated_at: 0,
    pending_goals: [{ kind: "user_goal", text: "run the heavy suite on the host" }],
    open_threads: [],
    watches: [],
    recent_decisions: [],
  };

  test("POST state_set is refused with 409 for a working_memory write under t1", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = await longLivedStateSetRoute(
      request(
        "/long-lived/home/state",
        {
          method: "POST",
          body: JSON.stringify({ partial: { working_memory: WORKING_MEMORY } }),
        },
        { "x-penumbra-handoff-id": "h-ambient" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("ambient_isolation_required");
  });

  test("POST state_set passes the gate for an intent_summary-only write under t1", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = await longLivedStateSetRoute(
      request(
        "/long-lived/home/state",
        { method: "POST", body: JSON.stringify({ partial: { intent_summary: "note" } }) },
        { "x-penumbra-handoff-id": "h-ambient" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("agent_not_found");
  });

  test("POST state_set passes the gate for a none ambient handoff", async () => {
    recordRequirement("h-free", "none");
    const res = await longLivedStateSetRoute(
      request(
        "/long-lived/home/state",
        {
          method: "POST",
          body: JSON.stringify({ partial: { working_memory: WORKING_MEMORY } }),
        },
        { "x-penumbra-handoff-id": "h-free" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("agent_not_found");
  });

  test("POST state_set passes the gate with no ambient handoff", async () => {
    const res = await longLivedStateSetRoute(
      request("/long-lived/home/state", {
        method: "POST",
        body: JSON.stringify({ partial: { working_memory: WORKING_MEMORY } }),
      }),
      "home",
      services,
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("agent_not_found");
  });

  // #713 r8: resume re-arms the cron of a paused agent, so it carries the
  // same unconstrained-tick risk as the tick route itself.
  test("POST resume is refused with 409 when the ambient dispatch requires t1", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = longLivedResumeRoute(
      request(
        "/long-lived/home/resume",
        { method: "POST" },
        { "x-penumbra-handoff-id": "h-ambient" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("ambient_isolation_required");
  });

  test("POST resume passes the gate for a none ambient handoff", async () => {
    recordRequirement("h-free", "none");
    const res = longLivedResumeRoute(
      request("/long-lived/home/resume", { method: "POST" }, { "x-penumbra-handoff-id": "h-free" }),
      "home",
      services,
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("agent_not_found");
  });

  test("POST resume passes the gate with no ambient handoff", async () => {
    const res = longLivedResumeRoute(
      request("/long-lived/home/resume", { method: "POST" }),
      "home",
      services,
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("agent_not_found");
  });

  // pause and retire only ever stop work; they cannot start an unconstrained
  // chain, so they stay open to constrained dispatches.
  test("POST pause stays open to an ambient t1_required caller", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = longLivedPauseRoute(
      request(
        "/long-lived/home/pause",
        { method: "POST" },
        { "x-penumbra-handoff-id": "h-ambient" },
      ),
      "home",
      services,
    );
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("agent_not_found");
  });
});
