import { afterEach, expect, test } from "bun:test";

import {
  type AttributionDaemon,
  OTHER_ATTRIBUTION,
  ROOT_ATTRIBUTION,
  startAttributionDaemon,
  startChain,
  storedHandoffColumns,
} from "../helpers/attribution-daemon.js";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function open(flag: boolean): AttributionDaemon {
  daemon = startAttributionDaemon({ flag });
  return daemon;
}

async function getHandoff(d: AttributionDaemon, id: string): Promise<Record<string, unknown>> {
  const res = await d.call("GET", `/handoffs/${id}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { handoff: Record<string, unknown> }).handoff;
}

test("attribution is stored on the root handoff and returned by GET /handoffs/:id", async () => {
  const d = open(true);
  const started = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  expect(started.status).toBe(200);
  expect(started.body.attribution).toEqual(ROOT_ATTRIBUTION);
  const handoffId = started.body.handoff_id as string;

  expect(storedHandoffColumns(d.services, handoffId)).toEqual({
    attribution_json: JSON.stringify(ROOT_ATTRIBUTION),
    attribution_session: "ses_a",
    attribution_run: "run_a",
  });
  const handoff = await getHandoff(d, handoffId);
  expect(handoff.attribution).toEqual(ROOT_ATTRIBUTION);
  // The envelope is presented once, as `attribution`; the raw columns stay internal.
  expect(Object.keys(handoff).filter((key) => key.startsWith("attribution_"))).toEqual([]);
});

test("GET /handoffs?attribution.session= and GET /chains?attribution.session= filter", async () => {
  const d = open(true);
  const a = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  const b = await startChain(d, { attribution: OTHER_ATTRIBUTION });
  const plain = await startChain(d, {});
  for (const started of [a, b, plain]) expect(started.status).toBe(200);

  const listed = await d.call("GET", "/handoffs?status=approved&attribution.session=ses_a");
  expect(listed.status).toBe(200);
  const handoffs = ((await listed.json()) as { handoffs: Record<string, unknown>[] }).handoffs;
  expect(handoffs.map((row) => row.handoff_id)).toEqual([a.body.handoff_id]);
  expect(handoffs[0]?.attribution).toEqual(ROOT_ATTRIBUTION);

  const byRun = await d.call("GET", "/handoffs?status=approved&attribution.run=run_a");
  const runRows = ((await byRun.json()) as { handoffs: { handoff_id: string }[] }).handoffs;
  expect(runRows.map((row) => row.handoff_id)).toEqual([a.body.handoff_id as string]);

  const unfiltered = await d.call("GET", "/handoffs?status=approved");
  const all = ((await unfiltered.json()) as { handoffs: Record<string, unknown>[] }).handoffs;
  expect(all).toHaveLength(3);
  const plainRow = all.find((row) => row.handoff_id === plain.body.handoff_id);
  expect(plainRow).toBeDefined();
  expect(plainRow && "attribution" in plainRow).toBe(false);

  const chains = await d.call("GET", "/chains?attribution.session=ses_b");
  expect(chains.status).toBe(200);
  const summaries = ((await chains.json()) as { chains: Record<string, unknown>[] }).chains;
  expect(summaries.map((row) => row.conversation_id)).toEqual([b.body.conversation_id]);
  expect(summaries[0]?.attribution).toEqual(OTHER_ATTRIBUTION);

  const badFilter = await d.call("GET", "/chains?attribution.session=not%20an%20id");
  expect(badFilter.status).toBe(400);
  const badBody = (await badFilter.json()) as {
    error: { code: string; details: { path: string[] }[] };
  };
  expect(badBody.error.code).toBe("invalid_input");
  expect(badBody.error.details.map((issue) => issue.path)).toEqual([["attribution.session"]]);

  const badHandoffs = await d.call("GET", "/handoffs?status=approved&attribution.run=a/b");
  expect(badHandoffs.status).toBe(400);
  expect(((await badHandoffs.json()) as { error: { code: string } }).error.code).toBe(
    "validation_error",
  );
});

test("the completed-since count on GET /handoffs honours the attribution filter", async () => {
  const d = open(true);
  for (const attribution of [ROOT_ATTRIBUTION, OTHER_ATTRIBUTION]) {
    expect((await startChain(d, { attribution })).status).toBe(200);
  }
  expect((await startChain(d, {})).status).toBe(200);
  d.services.db.run("UPDATE handoffs SET status = 'completed'");
  const done = async (filter: string): Promise<unknown> => {
    const res = await d.call(
      "GET",
      `/handoffs?status=completed&since=2026-12-01T00:00:00.000Z${filter}`,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { done: unknown }).done;
  };
  expect(await done("")).toBe(3);
  expect(await done("&attribution.session=ses_a")).toBe(1);
  expect(await done("&attribution.run=run_a")).toBe(1);
  expect(await done("&attribution.session=ses_b&attribution.run=run_a")).toBe(0);
});

test("flag off stores nothing and ignores even a malformed envelope", async () => {
  const d = open(false);
  const valid = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  expect(valid.status).toBe(200);
  expect(valid.body).not.toHaveProperty("attribution");
  const malformed = await startChain(d, { attribution: { v: 2, session: "has space" } });
  expect(malformed.status).toBe(200);

  for (const started of [valid, malformed]) {
    expect(storedHandoffColumns(d.services, started.body.handoff_id as string)).toEqual({
      attribution_json: null,
      attribution_session: null,
      attribution_run: null,
    });
    const handoff = await getHandoff(d, started.body.handoff_id as string);
    expect(handoff).not.toHaveProperty("attribution");
  }
});

test("a malformed envelope returns 400 invalid_attribution with the flag on", async () => {
  const d = open(true);
  for (const attribution of [
    { v: 1, workspace: "wsp_1", session: "has space" },
    { v: 1, workspace: "wsp_1", session: "ses_a", unknown_key: "x" },
    { v: 1, workspace: "wsp_1" },
    "not-an-object",
  ]) {
    const res = await startChain(d, { attribution });
    expect(res.status).toBe(400);
    expect((res.body.error as { code: string }).code).toBe("invalid_attribution");
  }
  const count = d.services.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM handoffs").get();
  expect(count?.n).toBe(0);
});

test("a worker-token chain start cannot set attribution", async () => {
  const d = open(true);
  const workerToken = await d.workerToken("w-attr");
  const started = await startChain(d, { attribution: ROOT_ATTRIBUTION }, workerToken);
  expect(started.status).toBe(200);
  expect(started.body).not.toHaveProperty("attribution");
  expect(
    storedHandoffColumns(d.services, started.body.handoff_id as string)?.attribution_json,
  ).toBe(null);
});

test("a chain started into an attributed conversation keeps the conversation's envelope", async () => {
  const d = open(true);
  const root = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  const joined = await startChain(d, {
    conversation_id: root.body.conversation_id,
    attribution: OTHER_ATTRIBUTION,
  });
  expect(joined.status).toBe(200);
  expect(joined.body.attribution).toEqual({ ...ROOT_ATTRIBUTION, attempt: null });
});
