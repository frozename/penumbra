import { expect, mock, test } from "bun:test";

import { type DaemonClient, DaemonHttpError } from "@src/daemon-client.js";
import { ambientHandoffId } from "@src/tools/ambient-isolation.js";
import { chainStartHandler } from "@src/tools/chain-start.js";

import { fakeDaemon } from "../helpers.js";

type StartChainFn = DaemonClient["startChain"];
type StartChainBody = Parameters<StartChainFn>[0] & { isolation_requirement?: string };
type GetHandoffFn = DaemonClient["getHandoff"];
type ChainStartInput = Parameters<ReturnType<typeof chainStartHandler>>[0];

const AMBIENT = "h-ambient";

function harness(ambientRequirement: string | null | undefined): {
  daemon: DaemonClient;
  startChain: StartChainFn;
  getHandoff: GetHandoffFn;
} {
  const startChain = mock<StartChainFn>(() =>
    Promise.resolve({ conversation_id: "conv-1", handoff_id: "h-1" }),
  );
  const getHandoff = mock<GetHandoffFn>(() =>
    Promise.resolve({
      handoff: {
        handoff_id: AMBIENT,
        status: "dispatched",
        conversation_id: "conv-ambient",
        isolation_requirement: ambientRequirement,
      },
    }),
  );
  return { daemon: fakeDaemon({ startChain, getHandoff }), startChain, getHandoff };
}

function sentBody(startChain: StartChainFn): StartChainBody {
  const calls = (startChain as unknown as { mock: { calls: [StartChainBody][] } }).mock.calls;
  const last = calls.at(-1);
  if (last === undefined) throw new Error("expected chain_start to reach the daemon");
  return last[0];
}

function ambientOpts(): { resolveAmbientHandoffId: () => string | undefined } {
  return { resolveAmbientHandoffId: (): string => AMBIENT };
}

function start(overrides: Partial<ChainStartInput> = {}): ChainStartInput {
  return { initial_agent: "executor", message: "run the heavy suite", ...overrides };
}

test("a dispatched agent cannot drop the requirement its dispatch inherited", async () => {
  const { daemon, startChain } = harness("t1_required");
  const handler = chainStartHandler(daemon, ambientOpts());

  await handler(start());

  expect(sentBody(startChain).isolation_requirement).toBe("t1_required");
});

test("a dispatched agent cannot lower the requirement it inherits", async () => {
  const { daemon, startChain } = harness("t1_required");
  const handler = chainStartHandler(daemon, ambientOpts());

  await handler(start({ isolation_requirement: "none" }));

  expect(sentBody(startChain).isolation_requirement).toBe("t1_required");
});

test("a stronger requested requirement survives the inherited one", async () => {
  const { daemon, startChain } = harness("none");
  const handler = chainStartHandler(daemon, ambientOpts());

  await handler(start({ isolation_requirement: "t1_required" }));

  expect(sentBody(startChain).isolation_requirement).toBe("t1_required");
});

test("a parented start inside a constrained dispatch keeps the constraint", async () => {
  const { daemon, startChain } = harness("t1_required");
  const handler = chainStartHandler(daemon, ambientOpts());

  await handler(start({ parent_handoff_id: "h-other", isolation_requirement: "none" }));

  expect(sentBody(startChain).isolation_requirement).toBe("t1_required");
});

test("outside a dispatch the call is untouched and the ambient handoff is not read", async () => {
  const { daemon, startChain, getHandoff } = harness("t1_required");
  const handler = chainStartHandler(daemon, {
    resolveAmbientHandoffId: (): undefined => undefined,
  });

  await handler(start());

  expect(sentBody(startChain).isolation_requirement).toBeUndefined();
  expect(getHandoff).not.toHaveBeenCalled();
});

test("an ambient handoff the daemon no longer serves leaves the call untouched", async () => {
  const startChain = mock<StartChainFn>(() =>
    Promise.resolve({ conversation_id: "conv-1", handoff_id: "h-1" }),
  );
  const getHandoff = mock<GetHandoffFn>(() =>
    Promise.reject(new DaemonHttpError("handoff not found", 404)),
  );
  const daemon = fakeDaemon({ startChain, getHandoff });
  const handler = chainStartHandler(daemon, ambientOpts());

  await handler(start());

  expect(sentBody(startChain).isolation_requirement).toBeUndefined();
});

test("the ambient handoff id comes from the injected dispatch env", () => {
  expect(ambientHandoffId({ PENUMBRA_HANDOFF_ID: "h-env" })).toBe("h-env");
  expect(ambientHandoffId({})).toBeUndefined();
  expect(ambientHandoffId({ PENUMBRA_HANDOFF_ID: "" })).toBeUndefined();
});
