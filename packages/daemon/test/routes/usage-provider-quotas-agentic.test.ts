import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { registerWorkerForTest } from "@penumbra/daemon/test-utils";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createDaemonFetchHandler } from "@src/serve.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

const SHARED_TOKEN = "shared-sec";
// Both agentic seat templates are subscription-priced through the llamactl
// agent, so the included provider they share is llamactl.
const INCLUDED_PROVIDER = "llamactl";
const SEAT_TEMPLATE_PATH = resolve(
  import.meta.dir,
  "../../../../docs/included-inference/agentic-seat.json",
);

// The slice of the shipped agentic-seat.json template the daemon's in-flight
// accounting consumes. The full schema contract (roles, fences, caps) is
// pinned in packages/agentchat/test/adapters/included-agentic.test.ts.
interface AgenticSeatTemplate {
  name: string;
  roles: string[];
  adapter: string;
  pricing_mode: "subscription";
  subscription_provider: string;
  subscription_model: string;
  max_in_flight: number;
  capacity_group: { id: string; max_in_flight: number };
  allowed_project_ids: string[];
}

interface ProviderQuotaRow {
  provider: string;
  max_in_flight: number;
  in_flight: number;
}

interface SeatQuotaRow {
  seat: string;
  provider: string | null;
  max_in_flight: number;
  in_flight: number;
}

interface QuotaSnapshot {
  provider_quotas: ProviderQuotaRow[];
  seat_quotas: SeatQuotaRow[];
}

interface CapRefusalBody {
  error: { code: string };
  provider: string;
  max_in_flight: number;
  in_flight_count: number;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function renderSeatTemplate(alias: string, provider: string): AgenticSeatTemplate {
  const raw = readFileSync(SEAT_TEMPLATE_PATH, "utf8")
    .replaceAll("@PROVIDER@", provider)
    .replaceAll("@ALIAS@", alias);
  return JSON.parse(raw) as AgenticSeatTemplate;
}

const anthropicSeat = renderSeatTemplate("anthropic-review", "anthropic");
const openaiSeat = renderSeatTemplate("openai-review", "openai");

function servicesWithAgenticSeats(): Services {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const root = mkdtempSync(join(tmpdir(), "usage-provider-quotas-agentic-"));
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: root,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-05-21T10:00:00.000Z"),
  });
  cleanups.push(() => {
    try {
      services.supervisor.stopAll();
    } catch {
      /* already stopped */
    }
    try {
      db.close();
    } catch {
      /* already closed */
    }
    rmSync(root, { recursive: true, force: true });
  });
  services.agentchatConfig = {
    agents: [anthropicSeat, openaiSeat].map((seat) => ({
      name: seat.name,
      roles: seat.roles,
      adapter: seat.adapter,
      pricing_mode: seat.pricing_mode,
      subscription_provider: seat.subscription_provider,
      subscription_model: seat.subscription_model,
      max_in_flight: seat.max_in_flight,
      capacity_group: seat.capacity_group,
      allowed_project_ids: seat.allowed_project_ids,
    })),
  };
  services.providerQuotas = [{ provider: INCLUDED_PROVIDER, max_in_flight: 1 }];
  return services;
}

function seedApprovedHandoff(services: Services, handoff_id: string, to: string): void {
  services.handoffWriter.createApproved({
    handoff_id,
    ts: "2026-05-21T10:00:00.000Z",
    project_id: "penumbra",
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
  });
}

function makeFetcher(handler: (req: Request) => Promise<Response>): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    handler(new Request(input as string, init))) as typeof fetch;
}

async function claim(
  handler: (req: Request) => Promise<Response>,
  handoff_id: string,
  worker_id: string,
  worker_token: string,
): Promise<Response> {
  return await handler(
    new Request(`http://x/handoffs/${handoff_id}/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${worker_token}` },
      body: JSON.stringify({ worker_id }),
    }),
  );
}

async function quotaSnapshot(handler: (req: Request) => Promise<Response>): Promise<QuotaSnapshot> {
  const res = await handler(
    new Request("http://x/usage/provider_quotas", {
      headers: { authorization: `Bearer ${SHARED_TOKEN}` },
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as QuotaSnapshot;
}

function expectOccupied(snapshot: QuotaSnapshot, holderSeat: string): void {
  expect(snapshot.provider_quotas).toEqual([
    { provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 1 },
  ]);
  expect(snapshot.seat_quotas).toEqual([
    {
      seat: anthropicSeat.name,
      provider: INCLUDED_PROVIDER,
      max_in_flight: 1,
      in_flight: anthropicSeat.name === holderSeat ? 1 : 0,
    },
    {
      seat: openaiSeat.name,
      provider: INCLUDED_PROVIDER,
      max_in_flight: 1,
      in_flight: openaiSeat.name === holderSeat ? 1 : 0,
    },
  ]);
}

function expectFree(snapshot: QuotaSnapshot): void {
  expect(snapshot.provider_quotas).toEqual([
    { provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 0 },
  ]);
  expect(snapshot.seat_quotas).toEqual([
    { seat: anthropicSeat.name, provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 0 },
    { seat: openaiSeat.name, provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 0 },
  ]);
}

test("an agentic dispatch holds the included provider's single slot until it settles", async () => {
  const services = servicesWithAgenticSeats();
  const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });

  expectFree(await quotaSnapshot(fetchHandler));

  // One agentic dispatch on the anthropic seat claims the provider's only slot.
  seedApprovedHandoff(services, "agentic-run-1", anthropicSeat.name);
  const { worker_token: tokenA } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: "W-A",
    fetcher: makeFetcher(fetchHandler),
  });
  const first = await claim(fetchHandler, "agentic-run-1", "W-A", tokenA);
  expect(first.status).toBe(200);
  expect(((await first.json()) as { status: string }).status).toBe("dispatched");

  // The routing snapshot shows the dispatch holding the single slot: the
  // provider row and the claiming seat's row both read in_flight 1 of 1.
  expectOccupied(await quotaSnapshot(fetchHandler), anthropicSeat.name);

  // A second agentic dispatch on the OTHER seat of the same provider (its own
  // seat cap and capacity group are both free) is refused by the provider cap
  // and leaves the row approved, unclaimed.
  seedApprovedHandoff(services, "agentic-held-1", openaiSeat.name);
  const { worker_token: tokenB } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: "W-B",
    fetcher: makeFetcher(fetchHandler),
  });
  const refused = await claim(fetchHandler, "agentic-held-1", "W-B", tokenB);
  expect(refused.status).toBe(429);
  const refusal = (await refused.json()) as CapRefusalBody;
  expect(refusal.error.code).toBe("provider_concurrency_cap");
  expect(refusal.provider).toBe(INCLUDED_PROVIDER);
  expect(refusal.max_in_flight).toBe(1);
  expect(refusal.in_flight_count).toBe(1);
  expect(
    services.db
      .query<
        { status: string; worker_id: string | null },
        [string]
      >("SELECT status, worker_id FROM handoffs WHERE handoff_id = ?")
      .get("agentic-held-1"),
  ).toEqual({ status: "approved", worker_id: null });
  // The refusal consumes no slot.
  expectOccupied(await quotaSnapshot(fetchHandler), anthropicSeat.name);

  // Settlement releases the slot: the snapshot returns to 0 and the held
  // dispatch can now claim.
  expect(services.handoffWriter.markCompleted("agentic-run-1", { expected_worker_id: "W-A" })).toBe(
    true,
  );
  expectFree(await quotaSnapshot(fetchHandler));
  const second = await claim(fetchHandler, "agentic-held-1", "W-B", tokenB);
  expect(second.status).toBe(200);
  expectOccupied(await quotaSnapshot(fetchHandler), openaiSeat.name);

  // A second settle returns the snapshot to 0 as well.
  expect(
    services.handoffWriter.markCompleted("agentic-held-1", { expected_worker_id: "W-B" }),
  ).toBe(true);
  expectFree(await quotaSnapshot(fetchHandler));
});
