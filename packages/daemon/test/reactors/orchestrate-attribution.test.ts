import type { AgentDescriptor, ChainStartRequest } from "@penumbra/core";

import { MaestroSessionWriter, TaskEventBus, TaskWriter } from "@penumbra/core";
import { afterEach, expect, test } from "bun:test";

import { createOrchestrateReactor } from "@src/reactors/orchestrate-reactor.js";
import { chainStartInternal } from "@src/routes/chains.js";

import {
  type AttributionDaemon,
  MAESTRO_AGENT,
  ROOT_ATTRIBUTION,
  startAttributionDaemon,
  storedHandoffColumns,
} from "../helpers/attribution-daemon.js";

const DESCRIPTOR: AgentDescriptor = {
  name: MAESTRO_AGENT,
  maestro_capable: true,
  tags: [],
  tier: "premium",
};

let daemon: AttributionDaemon | undefined;

afterEach(async () => {
  daemon?.stop();
  daemon = undefined;
  await Bun.sleep(5);
});

async function waitFor(assertion: () => void, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (error) {
      if (Date.now() - started >= timeoutMs) throw error;
      await Bun.sleep(20);
    }
  }
}

/** Runs the orchestrate reactor against the real chain-start path. */
async function dispatchAttributedTask(flag: boolean): Promise<{
  d: AttributionDaemon;
  calls: ChainStartRequest[];
  handoffId: string;
}> {
  const d = startAttributionDaemon({ flag });
  daemon = d;
  const bus = new TaskEventBus();
  const resolveAgent = (name: string): AgentDescriptor | undefined =>
    name === MAESTRO_AGENT ? DESCRIPTOR : undefined;
  const taskWriter = new TaskWriter(d.services.db, { bus, resolveAgent });
  const calls: ChainStartRequest[] = [];
  const started: string[] = [];
  const reactor = createOrchestrateReactor({
    db: d.services.db,
    bus,
    sessions: new MaestroSessionWriter({ db: d.services.db }),
    taskWriter,
    chainStart: async (request) => {
      calls.push(request);
      const res = await chainStartInternal(request, d.services, { applyMaestroBudgetGate: false });
      const body = (await res.json()) as { handoff_id?: string; conversation_id?: string };
      if (!res.ok || body.handoff_id === undefined || body.conversation_id === undefined) {
        throw new Error(`chain start failed: ${JSON.stringify(body)}`);
      }
      started.push(body.handoff_id);
      return { handoff_id: body.handoff_id, conversation_id: body.conversation_id };
    },
    resolveAgent,
    defaults: { wall_clock_ms: 1_800_000, cost_cents: 200, sub_dispatches: 10 },
  });
  reactor.start();
  taskWriter.file(
    {
      prompt: "ship the attributed task",
      kind: "orchestrate",
      eligibility: { allow_agents: [MAESTRO_AGENT] },
      created_by_kind: "human",
      created_by_id: "cli",
    },
    { attribution: ROOT_ATTRIBUTION },
  );
  await waitFor(() => {
    expect(started).toHaveLength(1);
  });
  reactor.stop();
  return { d, calls, handoffId: started[0] ?? "" };
}

test("a chain started for an orchestrate task carries the task's attribution", async () => {
  const { d, calls, handoffId } = await dispatchAttributedTask(true);
  expect(calls[0]?.attribution).toEqual(ROOT_ATTRIBUTION);
  expect(storedHandoffColumns(d.services, handoffId)).toEqual({
    attribution_json: JSON.stringify(ROOT_ATTRIBUTION),
    attribution_session: "ses_a",
    attribution_run: "run_a",
  });
});

test("with the flag off the orchestrate chain stores no attribution", async () => {
  const { d, handoffId } = await dispatchAttributedTask(false);
  expect(storedHandoffColumns(d.services, handoffId)?.attribution_json).toBeNull();
});
