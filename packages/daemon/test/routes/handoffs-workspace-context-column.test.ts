import { afterEach, expect, test } from "bun:test";

import {
  type AttributionDaemon,
  startAttributionDaemon,
  startChain,
} from "../helpers/attribution-daemon.js";

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

// Schema 51 adds handoffs.workspace_context_json. Until a later change presents it
// as `workspace_context`, the raw column stays internal on every handoff read.
test("handoff reads do not expose the raw workspace_context_json column", async () => {
  daemon = startAttributionDaemon({ flag: false });
  const started = await startChain(daemon, {});
  expect(started.status).toBe(200);
  const handoffId = started.body.handoff_id as string;

  const one = await daemon.call("GET", `/handoffs/${handoffId}`);
  expect(one.status).toBe(200);
  const handoff = ((await one.json()) as { handoff: Record<string, unknown> }).handoff;
  expect(handoff.handoff_id).toBe(handoffId);
  expect(Object.hasOwn(handoff, "workspace_context_json")).toBe(false);

  const listed = await daemon.call("GET", "/handoffs?status=approved");
  expect(listed.status).toBe(200);
  const rows = ((await listed.json()) as { handoffs: Record<string, unknown>[] }).handoffs;
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(Object.hasOwn(row, "workspace_context_json")).toBe(false);
});
