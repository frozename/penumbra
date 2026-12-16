import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { registerWorkerForTest } from "@penumbra/daemon/test-utils";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createDaemonFetchHandler } from "@src/serve.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

const SHARED_TOKEN = "shared-sec";
const AGENTIC_META = { agentic_enforcement: true };

interface ClaimBody {
  handoff_id: string;
  status: string;
  seat_read_policy?: string;
  error?: { code?: string; message?: string };
}

function tempServices(): Services {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/claim-read-policy-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-05-21T10:00:00Z"),
    uuid: (() => {
      let n = 0;
      return () => `e-${String(++n)}`;
    })(),
  });
}

function makeFetcher(handler: (req: Request) => Promise<Response>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    handler(new Request(input as string, init))) as typeof fetch;
}

function seedApprovedHandoff(services: Services, handoff_id: string, to: string): void {
  services.handoffWriter.createApproved({
    handoff_id,
    ts: "2026-05-21T10:00:00.000Z",
    project_id: null,
    conversation_id: `conv-${handoff_id}`,
    from: "planner",
    to,
    to_role: null,
    message: "go",
    triggered_by_event_id: null,
    resolved_by: "machine-test",
    resolved_at: "2026-05-21T10:00:00.000Z",
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    parent_handoff_id: null,
    dispatch_kind: null,
    workflow_run_id: null,
    permission_profile: null,
  });
}

async function claimAs(
  services: Services,
  handoff_id: string,
  worker: { worker_id: string; metadata: Record<string, unknown> },
): Promise<{ status: number; body: ClaimBody }> {
  const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });
  const { worker_token } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: worker.worker_id,
    metadata: worker.metadata,
    fetcher: makeFetcher(fetchHandler),
  });
  const res = await fetchHandler(
    new Request(`http://x/handoffs/${handoff_id}/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id: worker.worker_id }),
    }),
  );
  return { status: res.status, body: (await res.json()) as ClaimBody };
}

function claimAsEnforcingWorker(
  services: Services,
  handoff_id: string,
): Promise<{ status: number; body: ClaimBody }> {
  return claimAs(services, handoff_id, { worker_id: "W-A", metadata: AGENTIC_META });
}

test("claim of a read_policy seat reports seat_read_policy deny_sensitive", async () => {
  const services = tempServices();
  services.agentchatConfig = {
    agents: [{ name: "sensitive-seat", roles: [], read_policy: "deny_sensitive" }],
  };
  seedApprovedHandoff(services, "h-rp-1", "sensitive-seat");

  const { status, body } = await claimAsEnforcingWorker(services, "h-rp-1");
  expect(status).toBe(200);
  expect(body.status).toBe("dispatched");
  expect(body.seat_read_policy).toBe("deny_sensitive");
});

test("claim of a redirected read_policy seat reports seat_read_policy from the redirect target", async () => {
  const services = tempServices();
  services.agentchatConfig = {
    agents: [
      { name: "plain-seat", roles: [] },
      { name: "sensitive-seat", roles: [], read_policy: "deny_sensitive" },
    ],
  };
  seedApprovedHandoff(services, "h-rp-2", "plain-seat");
  services.db.run("UPDATE handoffs SET redirected_to = ? WHERE handoff_id = ?", [
    "sensitive-seat",
    "h-rp-2",
  ]);

  const { status, body } = await claimAsEnforcingWorker(services, "h-rp-2");
  expect(status).toBe(200);
  expect(body.status).toBe("dispatched");
  expect(body.seat_read_policy).toBe("deny_sensitive");
});

test("claim of a handoff redirected off a read_policy seat still reports seat_read_policy deny_sensitive", async () => {
  const services = tempServices();
  services.agentchatConfig = {
    agents: [
      { name: "sensitive-seat", roles: [], read_policy: "deny_sensitive" },
      { name: "plain-seat", roles: [] },
    ],
  };
  seedApprovedHandoff(services, "h-rp-5", "sensitive-seat");
  services.db.run("UPDATE handoffs SET redirected_to = ? WHERE handoff_id = ?", [
    "plain-seat",
    "h-rp-5",
  ]);

  const { status, body } = await claimAsEnforcingWorker(services, "h-rp-5");
  expect(status).toBe(200);
  expect(body.status).toBe("dispatched");
  expect(body.seat_read_policy).toBe("deny_sensitive");
});

test("claim of a redirected read_policy handoff by a non-agentic worker is refused in both redirect directions", async () => {
  // Direction 1: the redirect target declares the policy; the original seat
  // does not. The worker runs to_agent, so the requirement still holds.
  const redirectTargetServices = tempServices();
  redirectTargetServices.agentchatConfig = {
    agents: [
      { name: "plain-seat", roles: [] },
      { name: "sensitive-seat", roles: [], read_policy: "deny_sensitive" },
    ],
  };
  seedApprovedHandoff(redirectTargetServices, "h-rp-6", "plain-seat");
  redirectTargetServices.db.run("UPDATE handoffs SET redirected_to = ? WHERE handoff_id = ?", [
    "sensitive-seat",
    "h-rp-6",
  ]);

  // Direction 2: the original seat declares the policy; the redirect target
  // does not. The union still requires enforcement.
  const originalSeatServices = tempServices();
  originalSeatServices.agentchatConfig = {
    agents: [
      { name: "sensitive-seat", roles: [], read_policy: "deny_sensitive" },
      { name: "plain-seat", roles: [] },
    ],
  };
  seedApprovedHandoff(originalSeatServices, "h-rp-7", "sensitive-seat");
  originalSeatServices.db.run("UPDATE handoffs SET redirected_to = ? WHERE handoff_id = ?", [
    "plain-seat",
    "h-rp-7",
  ]);

  const plainWorker = { worker_id: "W-PLAIN", metadata: {} };
  const refused1 = await claimAs(redirectTargetServices, "h-rp-6", plainWorker);
  expect(refused1.status).toBe(403);
  expect(refused1.body.error?.code).toBe("read_policy_unenforceable");
  const refused2 = await claimAs(originalSeatServices, "h-rp-7", plainWorker);
  expect(refused2.status).toBe(403);
  expect(refused2.body.error?.code).toBe("read_policy_unenforceable");
});

test("claim of a seat without a read_policy omits seat_read_policy", async () => {
  const services = tempServices();
  services.agentchatConfig = {
    agents: [{ name: "plain-seat", roles: [] }],
  };
  seedApprovedHandoff(services, "h-rp-3", "plain-seat");

  const { status, body } = await claimAsEnforcingWorker(services, "h-rp-3");
  expect(status).toBe(200);
  expect(body.status).toBe("dispatched");
  expect(body.seat_read_policy).toBeUndefined();
});

test("claim persists the computed agentic posture on the claim event", async () => {
  const services = tempServices();
  services.agentchatConfig = {
    agents: [
      { name: "sensitive-seat", roles: [], read_policy: "deny_sensitive" },
      { name: "plain-seat", roles: [] },
    ],
  };
  seedApprovedHandoff(services, "h-rp-persist-agentic", "sensitive-seat");
  seedApprovedHandoff(services, "h-rp-persist-plain", "plain-seat");
  seedApprovedHandoff(services, "h-rp-persist-unlisted", "unknown-seat");

  const agentic = await claimAs(services, "h-rp-persist-agentic", {
    worker_id: "W-PA",
    metadata: AGENTIC_META,
  });
  expect(agentic.status).toBe(200);
  const plain = await claimAs(services, "h-rp-persist-plain", {
    worker_id: "W-PB",
    metadata: AGENTIC_META,
  });
  expect(plain.status).toBe(200);
  const unlisted = await claimAs(services, "h-rp-persist-unlisted", {
    worker_id: "W-PC",
    metadata: AGENTIC_META,
  });
  expect(unlisted.status).toBe(200);

  expect(postureOf(services, "h-rp-persist-agentic")).toBe(1);
  expect(postureOf(services, "h-rp-persist-plain")).toBe(0);
  expect(postureOf(services, "h-rp-persist-unlisted")).toBe(0);
});

// The handoffs table carries no posture column: the claim gate persists it on
// the handoff's latest 'claim' dispatch event (the per-handoff flag store),
// and a re-claim replaces it.
test("a re-claim replaces the persisted agentic posture", async () => {
  const services = tempServices();
  services.agentchatConfig = {
    agents: [
      { name: "sensitive-seat", roles: [], read_policy: "deny_sensitive" },
      { name: "plain-seat", roles: [] },
    ],
  };
  seedApprovedHandoff(services, "h-rp-reclaim", "sensitive-seat");

  const first = await claimAs(services, "h-rp-reclaim", {
    worker_id: "W-RA",
    metadata: AGENTIC_META,
  });
  expect(first.status).toBe(200);
  expect(postureOf(services, "h-rp-reclaim")).toBe(1);

  services.db.run(
    "UPDATE handoffs SET status='approved', worker_id=NULL WHERE handoff_id='h-rp-reclaim'",
  );
  services.agentchatConfig = { agents: [{ name: "plain-seat", roles: [] }] };
  const second = await claimAs(services, "h-rp-reclaim", {
    worker_id: "W-RB",
    metadata: AGENTIC_META,
  });
  expect(second.status).toBe(200);
  expect(postureOf(services, "h-rp-reclaim")).toBe(0);
});

// Mirrors the land-side read (claimedAgenticPosture): the newest claim event
// decides, and a handoff that was never claimed has no persisted posture.
function postureOf(services: Services, handoff_id: string): number | null {
  return (
    services.db
      .query<{ posture: number | null }, [string]>(
        `SELECT json_extract(meta_json, '$.agentic_posture') AS posture
         FROM dispatch_events
        WHERE handoff_id = ? AND kind = 'claim'
        ORDER BY ts DESC, id DESC
        LIMIT 1`,
      )
      .get(handoff_id)?.posture ?? null
  );
}

test("claim of an unlisted seat omits seat_read_policy", async () => {
  const services = tempServices();
  services.agentchatConfig = undefined;
  seedApprovedHandoff(services, "h-rp-4", "unknown-seat");

  const { status, body } = await claimAsEnforcingWorker(services, "h-rp-4");
  expect(status).toBe(200);
  expect(body.status).toBe("dispatched");
  expect(body.seat_read_policy).toBeUndefined();
});
