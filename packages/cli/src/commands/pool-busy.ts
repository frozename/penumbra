import { getScopedWorkEnv } from "@penumbra/config";
import { loadAgentChatConfig } from "@penumbra/daemon/agentchat-config";

import { resolveDaemon } from "./chain.js";

type Get = (path: string) => Promise<unknown>;
type Seat = { name: string; capacity_group?: { id: string } };

const limit = 500;

// A handoff queued behind the shared cap starts the moment the pool frees, often
// before the gateway settles the previous attempt, so any live member handoff defers.
async function liveSeats(get: Get): Promise<Set<string> | null> {
  const live = new Set<string>();
  try {
    for (const status of ["pending", "approved", "dispatched"]) {
      const { chains } = ((await get("/chains?status=" + status + "&limit=" + String(limit))) ??
        {}) as { chains?: unknown };
      if (!Array.isArray(chains) || chains.length >= limit) return null;
      for (const c of chains as ({ to_agent?: unknown } | null)[]) {
        if (typeof c?.to_agent !== "string") return null;
        live.add(c.to_agent);
      }
    }
  } catch {
    return null;
  }
  return live;
}

export async function busyPools(
  agents: readonly string[],
  get: Get,
  seats: readonly Seat[] = loadAgentChatConfig().agents,
): Promise<Set<string>> {
  const live = await liveSeats(get);
  return new Set(
    agents.filter((agent) => {
      const group = seats.find((s) => s.name === agent)?.capacity_group?.id;
      if (!live || group === undefined) return true;
      return seats.some((s) => s.capacity_group?.id === group && live.has(s.name));
    }),
  );
}

export function daemonReader(storageRoot: string): Get {
  return async (path) => {
    const { baseUrl, token } = resolveDaemon(storageRoot);
    const response = await fetch(baseUrl + path, {
      redirect: "error",
      headers: { authorization: "Bearer " + token },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Pool state unavailable");
    return await response.json();
  };
}

export type PoolGuard = (agents: readonly string[]) => Promise<ReadonlySet<string>>;

export function poolGuard(
  storageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): PoolGuard | undefined {
  if (!getScopedWorkEnv(env).poolDefer) return undefined;
  return async (agents) =>
    await busyPools(agents, daemonReader(storageRoot)).catch(() => new Set(agents));
}

export function poolIdle(
  storageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): ((agent: string) => Promise<boolean>) | undefined {
  const guard = poolGuard(storageRoot, env);
  return guard && (async (agent): Promise<boolean> => !(await guard([agent])).has(agent));
}
