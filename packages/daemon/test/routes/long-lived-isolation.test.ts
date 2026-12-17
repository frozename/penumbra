import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { setPrincipalForTest } from "@src/auth.js";
import {
  longLivedApproveActionRoute,
  longLivedInjectGoalRoute,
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
});
