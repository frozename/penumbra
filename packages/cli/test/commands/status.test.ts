import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runStatus } from "@src/commands/status.js";

const TOKEN = "fixture-token-259";
const METRICS = { embedder: { name: "test-embedder", dim: 384 } };
const HANDOFFS_URL = "http://127.0.0.1:4242/handoffs?status=dispatched,approved";
const QUOTAS_URL = "http://127.0.0.1:4242/usage/provider_quotas";
const LAST_CLAIM_URL = "http://127.0.0.1:4242/dispatch/events/last_claim";
const LOCAL_QUOTA = { provider: "local", max_in_flight: 2, in_flight: 1 };

type HandoffsReply = () => Promise<Response>;
type FakeFetch = (url: string, init: { headers: Record<string, string> }) => Promise<Response>;

interface FakeDaemon {
  fetchImpl: FakeFetch;
  calls: { url: string; auth: string }[];
}

function fakeDaemon(
  handoffs: HandoffsReply,
  metricsStatus = 200,
  quotas?: HandoffsReply,
  lastClaim?: HandoffsReply,
): FakeDaemon {
  const calls: { url: string; auth: string }[] = [];
  const fetchImpl: FakeFetch = (url, init) => {
    calls.push({ url, auth: init.headers.authorization ?? "" });
    const path = new URL(url).pathname;
    if (path === "/metrics") {
      return Promise.resolve(Response.json(METRICS, { status: metricsStatus }));
    }
    if (path === "/dispatch/events/last_claim" && lastClaim !== undefined) {
      return lastClaim();
    }
    if (path === "/dispatch/events") {
      return Promise.resolve(Response.json({ events: [] }));
    }
    if (path === "/handoffs") {
      return handoffs();
    }
    if (path === "/usage/provider_quotas" && quotas !== undefined) {
      return quotas();
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };
  return { fetchImpl, calls };
}

function handoffRows(
  rows: { handoff_id: string; to_agent: string; status: string }[],
): HandoffsReply {
  return () => Promise.resolve(Response.json({ handoffs: rows }));
}

function quotaRows(rows: unknown[]): HandoffsReply {
  return () => Promise.resolve(Response.json({ provider_quotas: rows }));
}

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penumbra-status-activity-"));
  writeFileSync(join(dir, "pid"), `${String(process.pid)}\n`);
  writeFileSync(join(dir, "port"), "4242\n");
  writeFileSync(join(dir, "token"), `${TOKEN}\n`);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("penumbra status activity (#259)", () => {
  test("a running daemon reports dispatched handoffs per agent and the approved queue", async () => {
    const daemon = fakeDaemon(
      handoffRows([
        { handoff_id: "h1", to_agent: "a", status: "dispatched" },
        { handoff_id: "h2", to_agent: "a", status: "dispatched" },
        { handoff_id: "h3", to_agent: "b", status: "dispatched" },
        { handoff_id: "h4", to_agent: "c", status: "approved" },
      ]),
    );
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.embedder).toEqual(METRICS.embedder);
    expect(r.activity).toEqual({
      ok: true,
      dispatched_by_agent: { a: 2, b: 1 },
      approved_queued: 1,
    });
    const handoffCall = daemon.calls.find((c) => c.url === HANDOFFS_URL);
    expect(handoffCall?.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("an idle daemon reports an empty activity block", async () => {
    const daemon = fakeDaemon(handoffRows([]));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.activity).toEqual({ ok: true, dispatched_by_agent: {}, approved_queued: 0 });
  });

  test("an HTTP 500 from /handoffs keeps status running and reports activity.ok false", async () => {
    const daemon = fakeDaemon(() => Promise.resolve(new Response("boom", { status: 500 })));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.embedder).toEqual(METRICS.embedder);
    expect(r.activity).toEqual({ ok: false, error: "GET /handoffs returned HTTP 500" });
  });

  test("a malformed /handoffs body keeps status running and reports activity.ok false", async () => {
    const notJson = fakeDaemon(() => Promise.resolve(new Response("not json", { status: 200 })));
    const r1 = await runStatus({ storageRoot: dir, fetchImpl: notJson.fetchImpl });
    expect(r1.status).toBe("running");
    expect(r1.activity).toEqual({ ok: false, error: "daemon returned invalid JSON for /handoffs" });

    const noArray = fakeDaemon(() => Promise.resolve(Response.json({ rows: [] })));
    const r2 = await runStatus({ storageRoot: dir, fetchImpl: noArray.fetchImpl });
    expect(r2.status).toBe("running");
    expect(r2.activity).toEqual({
      ok: false,
      error: "daemon /handoffs response has no handoffs array",
    });
  });

  test("a rejected /handoffs request keeps status running and does not leak the token", async () => {
    const daemon = fakeDaemon(() => Promise.reject(new Error("ECONNREFUSED")));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.activity).toEqual({ ok: false, error: "GET /handoffs failed: ECONNREFUSED" });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  test("a stale daemon gets no activity block and /handoffs is never requested", async () => {
    const daemon = fakeDaemon(handoffRows([]), 503);
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("stale");
    expect(r.activity).toBeUndefined();
    expect(daemon.calls.map((c) => new URL(c.url).pathname)).toEqual(["/metrics"]);
  });
});

describe("penumbra status provider quotas (#259)", () => {
  test("a running daemon reports the effective provider quotas", async () => {
    const daemon = fakeDaemon(handoffRows([]), 200, quotaRows([LOCAL_QUOTA]));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.provider_quotas).toEqual({ ok: true, quotas: [LOCAL_QUOTA] });
    expect(r.activity).toEqual({ ok: true, dispatched_by_agent: {}, approved_queued: 0 });
    const quotasCall = daemon.calls.find((c) => c.url === QUOTAS_URL);
    expect(quotasCall?.auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  test("extra keys on a quota row are dropped", async () => {
    const daemon = fakeDaemon(
      handoffRows([]),
      200,
      quotaRows([{ ...LOCAL_QUOTA, seats: ["local-a"] }]),
    );
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.provider_quotas).toEqual({ ok: true, quotas: [LOCAL_QUOTA] });
  });

  test("a daemon without the route (HTTP 404) keeps status running and reports provider_quotas.ok false", async () => {
    const daemon = fakeDaemon(handoffRows([]));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.embedder).toEqual(METRICS.embedder);
    expect(r.provider_quotas).toEqual({
      ok: false,
      error: "GET /usage/provider_quotas returned HTTP 404",
    });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  test("a malformed /usage/provider_quotas body keeps status running and reports provider_quotas.ok false", async () => {
    const notJson = fakeDaemon(handoffRows([]), 200, () =>
      Promise.resolve(new Response("not json", { status: 200 })),
    );
    const r1 = await runStatus({ storageRoot: dir, fetchImpl: notJson.fetchImpl });
    expect(r1.status).toBe("running");
    expect(r1.provider_quotas).toEqual({
      ok: false,
      error: "daemon returned invalid JSON for /usage/provider_quotas",
    });

    const noArray = fakeDaemon(handoffRows([]), 200, () =>
      Promise.resolve(Response.json({ quotas: [] })),
    );
    const r2 = await runStatus({ storageRoot: dir, fetchImpl: noArray.fetchImpl });
    expect(r2.status).toBe("running");
    expect(r2.provider_quotas).toEqual({
      ok: false,
      error: "daemon /usage/provider_quotas response has no provider_quotas array",
    });

    const badRow = fakeDaemon(
      handoffRows([]),
      200,
      quotaRows([{ provider: "local", max_in_flight: 2 }]),
    );
    const r3 = await runStatus({ storageRoot: dir, fetchImpl: badRow.fetchImpl });
    expect(r3.status).toBe("running");
    expect(r3.provider_quotas).toEqual({
      ok: false,
      error: "daemon /usage/provider_quotas response has a malformed row",
    });
  });

  test("a rejected /usage/provider_quotas request keeps status running and does not leak the token", async () => {
    const daemon = fakeDaemon(handoffRows([]), 200, () => Promise.reject(new Error("ECONNRESET")));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.provider_quotas).toEqual({
      ok: false,
      error: "GET /usage/provider_quotas failed: ECONNRESET",
    });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  test("a stale daemon gets no provider_quotas and the route is never requested", async () => {
    const daemon = fakeDaemon(handoffRows([]), 503, quotaRows([LOCAL_QUOTA]));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("stale");
    expect(r.provider_quotas).toBeUndefined();
    expect(daemon.calls.map((c) => new URL(c.url).pathname)).toEqual(["/metrics"]);
  });
});

describe("penumbra status agentic slot visibility (penumbra#711)", () => {
  test("status reports the held slot from the daemon's occupied quota snapshot", async () => {
    // The same provider_quotas + seat_quotas row set that the route serves
    // for one claimed agentic dispatch, pinned in
    // packages/daemon/test/routes/usage-provider-quotas-agentic.test.ts:
    // the included provider's single slot is held by the anthropic seat.
    const daemon = fakeDaemon(
      handoffRows([
        {
          handoff_id: "agentic-run-1",
          to_agent: "included-anthropic-agent-acp",
          status: "dispatched",
        },
      ]),
      200,
      () =>
        Promise.resolve(
          Response.json({
            provider_quotas: [{ provider: "llamactl", max_in_flight: 1, in_flight: 1 }],
            seat_quotas: [
              {
                seat: "included-anthropic-agent-acp",
                provider: "llamactl",
                max_in_flight: 1,
                in_flight: 1,
              },
              {
                seat: "included-openai-agent-acp",
                provider: "llamactl",
                max_in_flight: 1,
                in_flight: 0,
              },
            ],
          }),
        ),
    );
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.provider_quotas).toEqual({
      ok: true,
      quotas: [{ provider: "llamactl", max_in_flight: 1, in_flight: 1 }],
    });
  });
});

describe("penumbra status last claim (#259)", () => {
  test("a running daemon reports the last claim timestamp", async () => {
    const daemon = fakeDaemon(handoffRows([]), 200, undefined, () =>
      Promise.resolve(Response.json({ last_claim_at: "2026-05-01T00:00:05.000Z" })),
    );
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.last_claim).toEqual({ ok: true, last_claim_at: "2026-05-01T00:00:05.000Z" });
    const lastClaimCall = daemon.calls.find((c) => c.url === LAST_CLAIM_URL);
    expect(lastClaimCall?.auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  test("a daemon with no claims yet reports last_claim_at null", async () => {
    const daemon = fakeDaemon(handoffRows([]), 200, undefined, () =>
      Promise.resolve(Response.json({ last_claim_at: null })),
    );
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.last_claim).toEqual({ ok: true, last_claim_at: null });
  });

  test("a daemon without the route (HTTP 404) keeps status running and reports last_claim.ok false", async () => {
    const daemon = fakeDaemon(handoffRows([]));
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.last_claim).toEqual({
      ok: false,
      error: "GET /dispatch/events/last_claim returned HTTP 404",
    });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  test("a malformed /dispatch/events/last_claim body keeps status running and reports last_claim.ok false", async () => {
    const notJson = fakeDaemon(handoffRows([]), 200, undefined, () =>
      Promise.resolve(new Response("not json", { status: 200 })),
    );
    const r1 = await runStatus({ storageRoot: dir, fetchImpl: notJson.fetchImpl });
    expect(r1.status).toBe("running");
    expect(r1.last_claim).toEqual({
      ok: false,
      error: "daemon returned invalid JSON for /dispatch/events/last_claim",
    });

    const missing = fakeDaemon(handoffRows([]), 200, undefined, () =>
      Promise.resolve(Response.json({ ts: 1 })),
    );
    const r2 = await runStatus({ storageRoot: dir, fetchImpl: missing.fetchImpl });
    expect(r2.status).toBe("running");
    expect(r2.last_claim).toEqual({
      ok: false,
      error: "daemon /dispatch/events/last_claim response has no last_claim_at",
    });

    const wrongType = fakeDaemon(handoffRows([]), 200, undefined, () =>
      Promise.resolve(Response.json({ last_claim_at: 5 })),
    );
    const r3 = await runStatus({ storageRoot: dir, fetchImpl: wrongType.fetchImpl });
    expect(r3.status).toBe("running");
    expect(r3.last_claim).toEqual({
      ok: false,
      error: "daemon /dispatch/events/last_claim response has no last_claim_at",
    });
  });

  test("a rejected /dispatch/events/last_claim request keeps status running and does not leak the token", async () => {
    const daemon = fakeDaemon(handoffRows([]), 200, undefined, () =>
      Promise.reject(new Error("ECONNREFUSED")),
    );
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("running");
    expect(r.last_claim).toEqual({
      ok: false,
      error: "GET /dispatch/events/last_claim failed: ECONNREFUSED",
    });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  test("a stale daemon gets no last_claim and the route is never requested", async () => {
    const daemon = fakeDaemon(handoffRows([]), 503, undefined, () =>
      Promise.resolve(Response.json({ last_claim_at: "2026-05-01T00:00:05.000Z" })),
    );
    const r = await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl });
    expect(r.status).toBe("stale");
    expect(r.last_claim).toBeUndefined();
    expect(daemon.calls.map((c) => new URL(c.url).pathname)).toEqual(["/metrics"]);
  });
});

test("#258: status includes admission from metrics and tolerates older daemons", async () => {
  const daemon = fakeDaemon(handoffRows([]));
  const worker_admission = [
    {
      worker_id: "w",
      floor_gib: 20,
      available_gib: 5,
      explicit: false,
      sampled_at_ms: 123,
      last_wait: null,
    },
  ];
  const result = await runStatus({
    storageRoot: dir,
    fetchImpl: (url, init) =>
      url.endsWith("/metrics")
        ? Promise.resolve(Response.json({ ...METRICS, worker_admission }))
        : daemon.fetchImpl(url, init),
  });
  expect(result.worker_admission).toEqual(worker_admission);
  expect(
    (await runStatus({ storageRoot: dir, fetchImpl: daemon.fetchImpl })).worker_admission,
  ).toBeUndefined();
});
