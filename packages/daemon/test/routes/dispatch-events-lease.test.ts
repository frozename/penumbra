import { applySchema, buildServices, loadSqliteVec, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { setPrincipalForTest } from "@src/auth.js";
import { dispatchEventsPostRoute } from "@src/routes/dispatch-events.js";

let db: Database;
let services: Services;

beforeEach(() => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  applySchema(db);
  services = buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/dispatch-events-lease-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
  });
});

function seedHandoff(workerId: string): string {
  const handoff_id = "h-lease";
  services.handoffWriter.createApproved({
    handoff_id,
    ts: "2026-05-21T10:00:00Z",
    project_id: null,
    conversation_id: "c-lease",
    from: "user",
    to: "codex",
    to_role: null,
    message: "go",
    triggered_by_event_id: "e-lease",
    resolved_by: "test",
    resolved_at: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
    branch_base: null,
  });
  db.query("UPDATE handoffs SET worker_id = ? WHERE handoff_id = ?").run(workerId, handoff_id);
  return handoff_id;
}

const acquired = {
  lease_id: "lease-1",
  node: "node-a",
  class: "test",
  flavour: "linux-container",
  expires_at: 1_700_000_123,
};
const released = { lease_id: "lease-1", outcome: "released", rc: 0 };

function leaseRequest(
  handoffId: string,
  events: { kind: string; meta: Record<string, unknown> }[],
  workerId?: string,
): Request {
  const req = new Request("http://x/dispatch/events", {
    method: "POST",
    body: JSON.stringify({
      events: events.map((event) => ({
        handoff_id: handoffId,
        ...(workerId === undefined ? {} : { worker_id: workerId }),
        source: "worker",
        ts: "2026-05-21T10:00:01Z",
        ...event,
      })),
    }),
  });
  if (workerId !== undefined) {
    setPrincipalForTest(req, { kind: "worker", worker_id: workerId, token_hash: "h" });
  }
  return req;
}

const leasePair = [
  { kind: "sandbox.lease_acquired", meta: acquired },
  { kind: "sandbox.lease_released", meta: released },
];

describe("sandbox lease events on POST /dispatch/events", () => {
  test("the worker holding the handoff records an acquired then a released event", async () => {
    const handoffId = seedHandoff("w-owner");
    const res = await dispatchEventsPostRoute(
      leaseRequest(handoffId, leasePair, "w-owner"),
      services,
    );
    expect(res.status).toBe(200);
    const rows = services.dispatchEventLog.listByHandoff(handoffId);
    expect(rows.map((row) => [row.kind, JSON.parse(row.meta_json ?? "null") as unknown])).toEqual([
      ["sandbox.lease_acquired", acquired],
      ["sandbox.lease_released", released],
    ]);
  });

  test("a lease event without a worker credential is refused", async () => {
    const handoffId = seedHandoff("w-owner");
    const res = await dispatchEventsPostRoute(leaseRequest(handoffId, leasePair), services);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe(
      "isolation_event_forbidden",
    );
    expect(services.dispatchEventLog.listByHandoff(handoffId)).toEqual([]);
  });

  test("a worker cannot post lease events for a handoff another worker holds", async () => {
    const handoffId = seedHandoff("w-owner");
    for (const event of leasePair) {
      const res = await dispatchEventsPostRoute(
        leaseRequest(handoffId, [event], "w-intruder"),
        services,
      );
      expect(res.status).toBe(403);
    }
    expect(services.dispatchEventLog.listByHandoff(handoffId)).toEqual([]);
  });

  test.each([
    ["an unknown key", "sandbox.lease_acquired", { ...acquired, stderr: "LEASE x" }],
    ["a missing field", "sandbox.lease_acquired", { lease_id: "lease-1" }],
    ["an overlong lease id", "sandbox.lease_acquired", { ...acquired, lease_id: "x".repeat(129) }],
    ["an unknown outcome", "sandbox.lease_released", { lease_id: "lease-1", outcome: "active" }],
    ["a fractional rc", "sandbox.lease_released", { ...released, rc: 0.5 }],
    ["no meta", "sandbox.lease_released", undefined],
  ])("a lease event with %s is refused whole", async (_label, kind, meta) => {
    const handoffId = seedHandoff("w-owner");
    const res = await dispatchEventsPostRoute(
      leaseRequest(
        handoffId,
        [
          { kind: "dispatch.start", meta: {} },
          meta === undefined
            ? ({ kind } as { kind: string; meta: Record<string, unknown> })
            : { kind, meta },
        ],
        "w-owner",
      ),
      services,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toBe("invalid_payload");
    expect(services.dispatchEventLog.listByHandoff(handoffId)).toEqual([]);
  });
});
