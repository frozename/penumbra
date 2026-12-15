import { loadAgentChatConfigFromDir } from "@penumbra/config";
import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { registerWorkerForTest } from "@penumbra/daemon/test-utils";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { providerQuotasFromAgentChatConfig } from "@src/agentchat-config.js";
import { reloadConfigRoute } from "@src/routes/reload-config.js";
import { createDaemonFetchHandler, type DaemonServices } from "@src/serve.js";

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
// The rendered seat names must match what the real loader produces; a template
// rename fails every snapshot assertion below instead of silently passing.
const ANTHROPIC_SEAT = "included-anthropic-agent-acp";
const OPENAI_SEAT = "included-openai-agent-acp";
const NOW_ISO = "2026-05-21T10:00:00.000Z";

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

interface ReloadBody {
  provider_quotas?: ProviderQuotaRow[];
  seat_quotas?: SeatQuotaRow[];
}

// The template seats are read_policy: deny_sensitive seats, so only workers
// that declared agentic enforcement at registration may claim them.
const AGENTIC_METADATA = { agentic_enforcement: true };

const cleanups: (() => void)[] = [];

afterEach(() => {
  delete process.env.PENUMBRA_CONFIG_DIR;
  delete process.env.PENUMBRA_WORKERS_CONFIG_PATH;
  delete process.env.PENUMBRA_PROJECTS_YAML;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

// Renders the shipped template with synthetic, never-executed paths so the
// seat parses through the real AgentConfigSchema without touching a seat home.
function renderSeatTemplate(alias: string, provider: string): unknown {
  const raw = readFileSync(SEAT_TEMPLATE_PATH, "utf8")
    .replaceAll("@PROVIDER@", provider)
    .replaceAll("@ALIAS@", alias)
    .replaceAll("@HOME@", "/nonexistent/seat-home")
    .replaceAll("@BUN@", "/nonexistent/bun")
    .replaceAll("@PI@", "/nonexistent/pi")
    .replaceAll("@PI_PACKAGE@", "/nonexistent/pi-package");
  return JSON.parse(raw) as unknown;
}

// The real config path, end to end: rendered seat entries written as an
// agents.yaml document (a JSON document is a valid YAML document), then parsed
// by loadAgentChatConfigFromDir — the same AgentsConfigSchema loader the
// daemon runs against agents.yaml/routing.yaml/quotas.yaml. A loader that
// dropped capacity_group, max_in_flight or subscription_provider would fail
// the occupancy and cap assertions below.
function writeAgentChatConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-provider-quotas-agentic-config-"));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(
    join(dir, "agents.yaml"),
    `${JSON.stringify(
      {
        agents: [
          renderSeatTemplate("anthropic-review", "anthropic"),
          renderSeatTemplate("openai-review", "openai"),
        ],
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(dir, "routing.yaml"), "default_roles: {}\n");
  writeFileSync(
    join(dir, "quotas.yaml"),
    `providers:\n  - name: ${INCLUDED_PROVIDER}\n    max_in_flight: 1\n`,
  );
  return dir;
}

function servicesWithAgenticSeats(): { services: Services; configDir: string } {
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
    clock: () => new Date(NOW_ISO),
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
  // The shipped template seats declare a health probe; report every seat
  // healthy so the seat-health gate stays out of the in-flight assertions.
  services.localSeatHealth = {
    getUnhealthyAgents: (): ReadonlySet<string> => new Set(),
    getSeatHealth: (name: string): { state: string; checkedAtMs: number } => ({
      state: "healthy",
      checkedAtMs: Date.now(),
    }),
  };
  const configDir = writeAgentChatConfigDir();
  const cfg = loadAgentChatConfigFromDir(configDir);
  services.agentchatConfig = { agents: cfg.agents };
  // The provider cap comes from the quotas.yaml written above through the
  // daemon's own quota mapper, not a hand-built ProviderQuota[].
  services.providerQuotas = providerQuotasFromAgentChatConfig(cfg);
  return { services, configDir };
}

function seedApprovedHandoff(services: Services, handoff_id: string, to: string): void {
  services.handoffWriter.createApproved({
    handoff_id,
    ts: NOW_ISO,
    project_id: "penumbra",
    conversation_id: `conv-${handoff_id}`,
    from: "planner",
    to,
    to_role: null,
    message: "go",
    triggered_by_event_id: null,
    resolved_by: "machine-test",
    resolved_at: NOW_ISO,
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

// The worker posts its own session events through the real batch route; the
// ts matches the daemon clock so the in-flight accounting sees them as recent.
async function postWorkerEvents(
  handler: (req: Request) => Promise<Response>,
  events: { handoff_id: string; worker_id: string; kind: string }[],
): Promise<void> {
  const res = await handler(
    new Request("http://x/dispatch/events", {
      method: "POST",
      headers: { authorization: `Bearer ${SHARED_TOKEN}` },
      body: JSON.stringify({
        events: events.map((event) => ({ ...event, source: "worker", ts: NOW_ISO })),
      }),
    }),
  );
  expect(res.status).toBe(200);
}

function expectOccupied(snapshot: QuotaSnapshot, holderSeat: string): void {
  expect(snapshot.provider_quotas).toEqual([
    { provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 1 },
  ]);
  expect(snapshot.seat_quotas).toEqual([
    {
      seat: ANTHROPIC_SEAT,
      provider: INCLUDED_PROVIDER,
      max_in_flight: 1,
      in_flight: ANTHROPIC_SEAT === holderSeat ? 1 : 0,
    },
    {
      seat: OPENAI_SEAT,
      provider: INCLUDED_PROVIDER,
      max_in_flight: 1,
      in_flight: OPENAI_SEAT === holderSeat ? 1 : 0,
    },
  ]);
}

function expectFree(snapshot: QuotaSnapshot): void {
  expect(snapshot.provider_quotas).toEqual([
    { provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 0 },
  ]);
  expect(snapshot.seat_quotas).toEqual([
    { seat: ANTHROPIC_SEAT, provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 0 },
    { seat: OPENAI_SEAT, provider: INCLUDED_PROVIDER, max_in_flight: 1, in_flight: 0 },
  ]);
}

test("the seat entries load through the real agents config loader", () => {
  const { services } = servicesWithAgenticSeats();
  expect(
    (services.agentchatConfig?.agents ?? []).map((agent) => ({
      name: agent.name,
      subscription_provider: agent.subscription_provider,
      max_in_flight: agent.max_in_flight,
      capacity_group: agent.capacity_group,
    })),
  ).toEqual([
    {
      name: ANTHROPIC_SEAT,
      subscription_provider: INCLUDED_PROVIDER,
      max_in_flight: 1,
      capacity_group: { id: "included-anthropic", max_in_flight: 1 },
    },
    {
      name: OPENAI_SEAT,
      subscription_provider: INCLUDED_PROVIDER,
      max_in_flight: 1,
      capacity_group: { id: "included-openai", max_in_flight: 1 },
    },
  ]);
  expect(
    services.providerQuotas.find((quota) => quota.provider === INCLUDED_PROVIDER)?.max_in_flight,
  ).toBe(1);
});

test("an agentic dispatch holds the included provider's single slot until it settles", async () => {
  const { services } = servicesWithAgenticSeats();
  const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });

  expectFree(await quotaSnapshot(fetchHandler));

  // One agentic dispatch on the anthropic seat claims the provider's only slot.
  seedApprovedHandoff(services, "agentic-run-1", ANTHROPIC_SEAT);
  const { worker_token: tokenA } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: "W-A",
    metadata: AGENTIC_METADATA,
    fetcher: makeFetcher(fetchHandler),
  });
  const first = await claim(fetchHandler, "agentic-run-1", "W-A", tokenA);
  expect(first.status).toBe(200);
  expect(((await first.json()) as { status: string }).status).toBe("dispatched");

  // The routing snapshot shows the dispatch holding the single slot: the
  // provider row and the claiming seat's row both read in_flight 1 of 1.
  expectOccupied(await quotaSnapshot(fetchHandler), ANTHROPIC_SEAT);

  // A second agentic dispatch on the OTHER seat of the same provider (its own
  // seat cap and capacity group are both free) is refused by the provider cap
  // and leaves the row approved, unclaimed.
  seedApprovedHandoff(services, "agentic-held-1", OPENAI_SEAT);
  const { worker_token: tokenB } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: "W-B",
    metadata: AGENTIC_METADATA,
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
  expectOccupied(await quotaSnapshot(fetchHandler), ANTHROPIC_SEAT);

  // Settlement releases the slot: the snapshot returns to 0 and the held
  // dispatch can now claim.
  expect(services.handoffWriter.markCompleted("agentic-run-1", { expected_worker_id: "W-A" })).toBe(
    true,
  );
  expectFree(await quotaSnapshot(fetchHandler));
  const second = await claim(fetchHandler, "agentic-held-1", "W-B", tokenB);
  expect(second.status).toBe(200);
  expectOccupied(await quotaSnapshot(fetchHandler), OPENAI_SEAT);

  // A second settle returns the snapshot to 0 as well.
  expect(
    services.handoffWriter.markCompleted("agentic-held-1", { expected_worker_id: "W-B" }),
  ).toBe(true);
  expectFree(await quotaSnapshot(fetchHandler));
});

test("a failed agentic dispatch releases its slot only when the worker ends the dispatch", async () => {
  const { services } = servicesWithAgenticSeats();
  const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });

  seedApprovedHandoff(services, "agentic-fail-1", ANTHROPIC_SEAT);
  const { worker_token: tokenF } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: "W-F",
    metadata: AGENTIC_METADATA,
    fetcher: makeFetcher(fetchHandler),
  });
  const claimed = await claim(fetchHandler, "agentic-fail-1", "W-F", tokenF);
  expect(claimed.status).toBe(200);
  // The worker opens its session on the dispatch, as the real worker does.
  await postWorkerEvents(fetchHandler, [
    { handoff_id: "agentic-fail-1", worker_id: "W-F", kind: "dispatch.start" },
  ]);
  expectOccupied(await quotaSnapshot(fetchHandler), ANTHROPIC_SEAT);

  // The worker reports the failure through the real fail route.
  const failed = await fetchHandler(
    new Request("http://x/handoffs/agentic-fail-1/fail", {
      method: "POST",
      headers: { authorization: `Bearer ${tokenF}` },
      body: JSON.stringify({ reason: "provider error" }),
    }),
  );
  expect(failed.status).toBe(200);
  expect(await failed.json()).toEqual({ handoff_id: "agentic-fail-1", status: "failed" });

  // The row is terminal but the worker's dispatch is still open, so the
  // in-flight accounting keeps counting it: the slot is held until the worker
  // ends the dispatch, not merely when the status flips.
  expectOccupied(await quotaSnapshot(fetchHandler), ANTHROPIC_SEAT);

  await postWorkerEvents(fetchHandler, [
    { handoff_id: "agentic-fail-1", worker_id: "W-F", kind: "dispatch.end" },
  ]);
  expectFree(await quotaSnapshot(fetchHandler));
});

test("a cancelled agentic dispatch releases its slot only when the worker ends the dispatch", async () => {
  const { services } = servicesWithAgenticSeats();
  const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });

  seedApprovedHandoff(services, "agentic-cancel-1", OPENAI_SEAT);
  const { worker_token: tokenC } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: "W-C",
    metadata: AGENTIC_METADATA,
    fetcher: makeFetcher(fetchHandler),
  });
  const claimed = await claim(fetchHandler, "agentic-cancel-1", "W-C", tokenC);
  expect(claimed.status).toBe(200);
  await postWorkerEvents(fetchHandler, [
    { handoff_id: "agentic-cancel-1", worker_id: "W-C", kind: "dispatch.start" },
  ]);
  expectOccupied(await quotaSnapshot(fetchHandler), OPENAI_SEAT);

  // The operator cancels the conversation through the real cancel route; the
  // row keeps its dispatched status until the worker's completion lands.
  const cancel = await fetchHandler(
    new Request("http://x/conversations/conv-agentic-cancel-1/cancel", {
      method: "POST",
      headers: { authorization: `Bearer ${SHARED_TOKEN}` },
    }),
  );
  expect(cancel.status).toBe(200);

  // The worker's completion is refused as a completion and resolved as
  // cancelled through the real cancel fallback path.
  const completed = await fetchHandler(
    new Request("http://x/handoffs/agentic-cancel-1/complete", {
      method: "POST",
      headers: { authorization: `Bearer ${tokenC}` },
      body: JSON.stringify({}),
    }),
  );
  expect(completed.status).toBe(200);
  expect(await completed.json()).toEqual({
    handoff_id: "agentic-cancel-1",
    status: "failed",
    reason: "cancelled",
  });

  // Terminal, but the worker's dispatch is still open: the slot is still held.
  expectOccupied(await quotaSnapshot(fetchHandler), OPENAI_SEAT);

  await postWorkerEvents(fetchHandler, [
    { handoff_id: "agentic-cancel-1", worker_id: "W-C", kind: "dispatch.end" },
  ]);
  expectFree(await quotaSnapshot(fetchHandler));
});

test("daemon_reload_config reports the same provider and seat rows as the usage route", async () => {
  const { services, configDir } = servicesWithAgenticSeats();
  const fetchHandler = createDaemonFetchHandler({ services, token: SHARED_TOKEN });

  seedApprovedHandoff(services, "agentic-reload-1", ANTHROPIC_SEAT);
  const { worker_token: tokenR } = await registerWorkerForTest({
    baseUrl: "http://x",
    sharedBearer: SHARED_TOKEN,
    worker_id: "W-R",
    metadata: AGENTIC_METADATA,
    fetcher: makeFetcher(fetchHandler),
  });
  const claimed = await claim(fetchHandler, "agentic-reload-1", "W-R", tokenR);
  expect(claimed.status).toBe(200);

  const before = await quotaSnapshot(fetchHandler);
  expectOccupied(before, ANTHROPIC_SEAT);

  // Point the reload route at the same config directory and keep the other
  // subsystems away from the operator's real files.
  const scratch = mkdtempSync(join(tmpdir(), "usage-provider-quotas-agentic-reload-"));
  cleanups.push(() => {
    rmSync(scratch, { recursive: true, force: true });
  });
  process.env.PENUMBRA_CONFIG_DIR = configDir;
  process.env.PENUMBRA_WORKERS_CONFIG_PATH = join(scratch, "absent-workers.yaml");
  process.env.PENUMBRA_PROJECTS_YAML = join(scratch, "absent-projects.yaml");
  const daemonServices = services as DaemonServices;
  daemonServices.workflowDirs = {
    playbooksDir: join(scratch, "playbooks"),
    workflowsDir: join(scratch, "workflows"),
  };
  daemonServices.aaSnapshotPath = join(scratch, "aa-snapshot.json");

  const res = await reloadConfigRoute(
    new Request("http://x/agentchat/reload", { method: "POST" }),
    daemonServices,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as ReloadBody;
  // The reload response carries the same listing the usage route serves, so
  // both surfaces report the held slot.
  expect(body.provider_quotas).toEqual(before.provider_quotas);
  expect(body.seat_quotas).toEqual(before.seat_quotas);
});
