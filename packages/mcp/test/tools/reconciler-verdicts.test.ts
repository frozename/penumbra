import { expect, mock, test } from "bun:test";
import { z } from "zod";

import type { DaemonClient } from "@src/daemon-client.js";
import {
  reconcilerVerdictsHandler,
  ReconcilerVerdictsInputShape,
} from "@src/tools/reconciler-verdicts.js";
import { TOOL_REGISTRY } from "@src/tools/registry.js";

import { fakeDaemon } from "../helpers.js";

type ReconcilerVerdictsFn = DaemonClient["reconcilerVerdicts"];

test("reconciler.verdicts handler proxies to daemon and returns JSON text", async () => {
  const reconcilerVerdicts: ReconcilerVerdictsFn = mock(() =>
    Promise.resolve({ verdicts: [{ handoff_id: "h-1" }] }),
  );

  const handler = reconcilerVerdictsHandler(fakeDaemon({ reconcilerVerdicts }));
  const out = await handler({
    since: "2026-05-07T00:00:00.000Z",
    limit: 10,
    only_unverified: true,
  });

  expect(reconcilerVerdicts).toHaveBeenCalledWith({
    since: "2026-05-07T00:00:00.000Z",
    limit: 10,
    only_unverified: true,
  });
  const block = out.content[0];
  if (block === undefined) throw new Error("expected content[0]");
  expect(block.type).toBe("text");
  expect(JSON.parse(block.text)).toEqual({ verdicts: [{ handoff_id: "h-1" }] });
});

test("ReconcilerVerdictsInputShape accepts handoff_id and cursor (#767)", () => {
  const schema = z.object(ReconcilerVerdictsInputShape);
  expect(schema.parse({ handoff_id: "h-1", cursor: "abc_-123" })).toEqual({
    handoff_id: "h-1",
    cursor: "abc_-123",
    limit: 50,
  });
  expect(schema.parse({})).toEqual({ limit: 50 });
  expect(() => schema.parse({ handoff_id: "" })).toThrow();
  expect(() => schema.parse({ cursor: "" })).toThrow();
});

test("reconciler.verdicts handler forwards handoff_id and cursor and returns next_cursor (#767)", async () => {
  const daemonBody = { verdicts: [{ handoff_id: "h-1" }], next_cursor: "next_-123" };
  const reconcilerVerdicts: ReconcilerVerdictsFn = mock(() => Promise.resolve(daemonBody));

  const handler = reconcilerVerdictsHandler(fakeDaemon({ reconcilerVerdicts }));
  const out = await handler({ handoff_id: "h-1", cursor: "abc_-123", limit: 10 });

  expect(reconcilerVerdicts).toHaveBeenCalledWith({
    since: undefined,
    limit: 10,
    only_unverified: undefined,
    handoff_id: "h-1",
    cursor: "abc_-123",
  });
  const block = out.content[0];
  if (block === undefined) throw new Error("expected content[0]");
  expect(JSON.parse(block.text)).toEqual(daemonBody);
});

test("reconciler_verdicts documents the handoff filter and paging (#767)", () => {
  const description = TOOL_REGISTRY.reconciler_verdicts?.descriptor.description ?? "";
  for (const field of ["handoff_id", "cursor", "next_cursor"]) {
    expect(description).toContain(field);
  }
});
