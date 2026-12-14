import { expect, test } from "bun:test";

import { busyPools, poolGuard, poolIdle } from "@src/commands/pool-busy.js";

const seats = [
  { name: "included-anthropic-executor-acp", capacity_group: { id: "anthropic" } },
  { name: "included-anthropic-reviewer-acp", capacity_group: { id: "anthropic" } },
  { name: "included-openai-reviewer-acp", capacity_group: { id: "openai" } },
  { name: "ungrouped-acp" },
];
const executor = "included-anthropic-executor-acp";
const reviewer = "included-openai-reviewer-acp";
const daemon =
  (live: Record<string, unknown>) =>
  (path: string): Promise<unknown> => {
    const status = new URL(path, "http://x").searchParams.get("status") ?? "";
    return Promise.resolve({ chains: live[status] ?? [] });
  };

test("a live handoff on any seat of the pool marks every pool member busy", async () => {
  for (const status of ["pending", "approved", "dispatched"]) {
    const get = daemon({ [status]: [{ to_agent: "included-anthropic-reviewer-acp" }] });
    const busy = await busyPools([executor, reviewer], get, seats);
    expect([...busy]).toEqual([executor]);
  }
});

test("an idle pool proceeds and terminal handoffs do not count", async () => {
  const paths: string[] = [];
  const get = (path: string): Promise<unknown> => {
    paths.push(path);
    return Promise.resolve({ chains: path.includes("completed") ? [{ to_agent: executor }] : [] });
  };
  expect((await busyPools([executor], get, seats)).size).toBe(0);
  expect(paths.every((p) => p.startsWith("/chains?status="))).toBe(true);
});

test("an unreadable, malformed or truncated daemon view fails closed", async () => {
  const fails: (() => Promise<unknown>)[] = [
    (): Promise<unknown> => Promise.reject(new Error("offline")),
    (): Promise<unknown> => Promise.resolve({}),
    (): Promise<unknown> => Promise.resolve({ chains: [{ to_agent: 3 }] }),
    (): Promise<unknown> =>
      Promise.resolve({ chains: Array.from({ length: 500 }, () => ({ to_agent: "x" })) }),
  ];
  for (const get of fails)
    expect([...(await busyPools([executor, reviewer], get, seats))].sort()).toEqual([
      executor,
      reviewer,
    ]);
});

test("a seat without a shared capacity group is never treated as idle", async () => {
  const get = daemon({});
  expect([...(await busyPools(["ungrouped-acp", "missing"], get, seats))]).toEqual([
    "ungrouped-acp",
    "missing",
  ]);
});

test("pool deferral is opt-in so runners without the switch keep their behavior", () => {
  expect(poolGuard("/nonexistent", {})).toBeUndefined();
  expect(poolGuard("/nonexistent", { PENUMBRA_SCOPED_POOL_DEFER: "0" })).toBeUndefined();
  expect(poolGuard("/nonexistent", { PENUMBRA_SCOPED_POOL_DEFER: "1" })).toBeFunction();
});

test("an enabled guard whose daemon cannot be resolved defers every pool", async () => {
  const guard = poolGuard("/nonexistent", { PENUMBRA_SCOPED_POOL_DEFER: "1" });
  expect([...(await guard!([executor]))]).toEqual([executor]);
});

test("the delivery reviewer probe shares the opt-in and fails closed", async () => {
  expect(poolIdle("/nonexistent", {})).toBeUndefined();
  const idle = poolIdle("/nonexistent", { PENUMBRA_SCOPED_POOL_DEFER: "1" });
  expect(await idle!(executor)).toBe(false);
});
