import { afterEach, expect, test } from "bun:test";

import {
  type AttributionDaemon,
  MAESTRO_AGENT,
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

function open(flag = true): AttributionDaemon {
  daemon = startAttributionDaemon({ flag });
  return daemon;
}

let eventSeq = 0;

async function postHop(
  d: AttributionDaemon,
  hop: { conversation_id: unknown; parent_handoff_id?: unknown; attribution?: unknown },
  bearer?: string,
): Promise<string> {
  eventSeq += 1;
  const res = await d.call(
    "POST",
    "/handoffs",
    {
      from: MAESTRO_AGENT,
      to: MAESTRO_AGENT,
      message: "next hop",
      triggered_by_event_id: `evt-hop-${String(eventSeq)}`,
      ...hop,
    },
    bearer,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { handoff_id: string }).handoff_id;
}

async function attributionOf(d: AttributionDaemon, handoffId: string): Promise<unknown> {
  const res = await d.call("GET", `/handoffs/${handoffId}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { handoff: { attribution?: unknown } }).handoff.attribution;
}

const HOP_ATTRIBUTION = { ...ROOT_ATTRIBUTION, attempt: null };

test("POST /handoffs in a tracked conversation inherits attribution", async () => {
  const d = open();
  const root = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  const hop = await postHop(d, {
    conversation_id: root.body.conversation_id,
    parent_handoff_id: root.body.handoff_id,
  });
  expect(await attributionOf(d, hop)).toEqual(HOP_ATTRIBUTION);
  // A hop that names no parent still joins the conversation root's lineage.
  const joined = await postHop(d, { conversation_id: root.body.conversation_id });
  expect(await attributionOf(d, joined)).toEqual(HOP_ATTRIBUTION);
});

test("every hop of a three-hop chain carries the attribution, and no hop re-attributes itself", async () => {
  const d = open();
  const root = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  const hop1 = await postHop(d, {
    conversation_id: root.body.conversation_id,
    parent_handoff_id: root.body.handoff_id,
    attribution: OTHER_ATTRIBUTION,
  });
  const hop2 = await postHop(d, {
    conversation_id: root.body.conversation_id,
    parent_handoff_id: hop1,
    attribution: OTHER_ATTRIBUTION,
  });
  expect(await attributionOf(d, root.body.handoff_id as string)).toEqual(ROOT_ATTRIBUTION);
  expect(await attributionOf(d, hop1)).toEqual(HOP_ATTRIBUTION);
  expect(await attributionOf(d, hop2)).toEqual(HOP_ATTRIBUTION);

  const listed = await d.call("GET", "/handoffs?attribution.session=ses_a");
  const pending = ((await listed.json()) as { handoffs: { handoff_id: string }[] }).handoffs;
  expect(pending.map((row) => row.handoff_id).sort()).toEqual([hop1, hop2].sort());
});

test("a worker-token POST /handoffs cannot inject an attribution", async () => {
  const d = open();
  const workerToken = await d.workerToken("w-hop");

  const unattributed = await postHop(
    d,
    { conversation_id: "conv-worker-new", attribution: OTHER_ATTRIBUTION },
    workerToken,
  );
  expect(storedHandoffColumns(d.services, unattributed)).toEqual({
    attribution_json: null,
    attribution_session: null,
    attribution_run: null,
  });
  expect(await attributionOf(d, unattributed)).toBeUndefined();

  const root = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  const hop = await postHop(
    d,
    {
      conversation_id: root.body.conversation_id,
      parent_handoff_id: root.body.handoff_id,
      attribution: OTHER_ATTRIBUTION,
    },
    workerToken,
  );
  expect(await attributionOf(d, hop)).toEqual(HOP_ATTRIBUTION);
});

test("after a rollback to flag off, new hops of an attributed conversation store nothing", async () => {
  const d = open(true);
  const root = await startChain(d, { attribution: ROOT_ATTRIBUTION });
  expect(root.status).toBe(200);

  d.services.settings = { ...d.services.settings, startAttribution: false };
  const hop = await postHop(d, {
    conversation_id: root.body.conversation_id,
    parent_handoff_id: root.body.handoff_id,
  });
  expect(storedHandoffColumns(d.services, hop)?.attribution_json).toBeNull();
  // What was stored before the rollback is still read back.
  expect(await attributionOf(d, root.body.handoff_id as string)).toEqual(ROOT_ATTRIBUTION);
});
