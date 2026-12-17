import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";

import { setPrincipalForTest } from "@src/auth.js";
import { _resetForTest, getMcpEventBus, type McpEvent } from "@src/events/mcp-event-bus.js";
import { mcpEventsPublishRoute } from "@src/routes/mcp-events.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

let services: Services;

function recordRequirement(handoffId: string, requirement: "none" | "t1_required"): void {
  services.dispatchEventLog.record({
    handoff_id: handoffId,
    source: "daemon",
    kind: "dispatch.isolation_requirement",
    ts: "2026-05-21T10:00:00Z",
    meta: { requirement },
  });
}

function publishRequest(headers: Record<string, string> = {}): Request {
  const req = new Request("http://x/mcp-events/publish", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      server: "ha",
      event: "state_changed",
      payload: { entity: "light.kitchen" },
    }),
  });
  setPrincipalForTest(req, { kind: "shared", via: "config" });
  return req;
}

describe("POST /mcp-events/publish", () => {
  beforeEach(() => {
    _resetForTest();
    const db = new Database(":memory:");
    loadSqliteVec(db);
    migrate(db, { embeddingDim: 384 });
    services = buildServices({
      env: {},
      input: {},
      storageRoot: "/tmp/mcp-events-isolation-test",
      db,
      embedder: new TestEmbedder({ dim: 384 }),
      clock: (): Date => new Date("2026-05-21T10:00:00Z"),
    });
  });

  it("publishes a valid event to the bus and returns 202", async () => {
    const bus = getMcpEventBus();
    const received: McpEvent[] = [];
    bus.subscribe({ server: "ha", event: "state_changed" }, (e: McpEvent) => received.push(e));

    const res = await mcpEventsPublishRoute(publishRequest(), services);
    expect(res.status).toBe(202);
    expect(received).toHaveLength(1);
    const event = received[0]!;
    expect(event.payload).toEqual({ entity: "light.kitchen" });
    expect(typeof event.published_at).toBe("number");
  });

  it("rejects malformed bodies with 400", async () => {
    const req = new Request("http://x/mcp-events/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ server: "ha" }),
    });
    const res = await mcpEventsPublishRoute(req, services);
    expect(res.status).toBe(400);
  });

  it("rejects non-JSON body with 400", async () => {
    const req = new Request("http://x/mcp-events/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    const res = await mcpEventsPublishRoute(req, services);
    expect(res.status).toBe(400);
  });

  // #713 r8: an event-subscribed long-lived agent gets a tick whose chain
  // start is unconstrained, so a publishing caller under a t1_required
  // dispatch is refused here too — consistent with tick, inject-goal and
  // approve.
  it("refuses a t1_required ambient caller with 409", async () => {
    recordRequirement("h-ambient", "t1_required");
    const res = await mcpEventsPublishRoute(
      publishRequest({ "x-penumbra-handoff-id": "h-ambient" }),
      services,
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("ambient_isolation_required");
  });

  it("publishes for a none ambient handoff", async () => {
    recordRequirement("h-free", "none");
    const res = await mcpEventsPublishRoute(
      publishRequest({ "x-penumbra-handoff-id": "h-free" }),
      services,
    );
    expect(res.status).toBe(202);
  });

  it("publishes with no ambient handoff", async () => {
    const res = await mcpEventsPublishRoute(publishRequest(), services);
    expect(res.status).toBe(202);
  });
});
