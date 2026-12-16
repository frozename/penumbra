import { getScopedWorkEnv } from "@penumbra/config";
import { resolveStorageDbPath } from "@penumbra/core";
import { loadAgentChatConfig } from "@penumbra/daemon/agentchat-config";
import { countProviderInFlight } from "@penumbra/daemon/services/provider-concurrency";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

type Seat = { name: string; capacity_group?: { id: string; max_in_flight?: number } };

// Live handoffs on the group's seats hold capacity: not-yet-dispatched rows,
// dispatched rows (redirects run on redirected_to) and terminal rows the daemon
// still counts in flight because their worker dispatch is open. Handoff ids
// owned by this queue's own running claims are excluded, because those claims
// are counted separately from jobs.sqlite and must not double-count.
export function daemonInFlight(
  db: Database,
  members: readonly string[],
  owned: readonly string[],
): number {
  const marks = members.map(() => "?").join(",");
  const skip = owned.length ? `AND handoff_id NOT IN (${owned.map(() => "?").join(",")})` : "";
  const count = (sql: string, args: readonly string[]): number =>
    db.query<{ n: number }, string[]>(sql).get(...args)?.n ?? 0;
  const queued = count(
    `SELECT COUNT(*) AS n FROM handoffs WHERE status IN ('pending','approved','redirected')
       AND (to_agent IN (${marks}) OR redirected_to IN (${marks})) ${skip}`,
    [...members, ...members, ...owned],
  );
  const dispatched = count(
    `SELECT COUNT(*) AS n FROM handoffs WHERE status='dispatched'
       AND (to_agent IN (${marks}) OR redirected_to IN (${marks})) ${skip}`,
    [...members, ...members, ...owned],
  );
  // countProviderInFlight counts dispatched rows without the owned exclusion,
  // so subtract its undiscounted dispatched term before adding the excluded one.
  const all = countProviderInFlight({ db, providerQuotas: [] }, [...members]);
  const dispatchedAll = count(
    `SELECT COUNT(*) AS n FROM handoffs WHERE status='dispatched' AND to_agent IN (${marks})`,
    [...members],
  );
  return queued + dispatched + Math.max(0, all - dispatchedAll);
}

// A drain persists its running claim before the daemon records the handoff.
function queueInFlight(jobs: Database | null, members: readonly string[]): number {
  if (jobs === null) return 0;
  return (
    jobs
      .query<
        { n: number },
        string[]
      >(`SELECT COUNT(*) AS n FROM jobs WHERE state='running' AND agent IN (${members.map(() => "?").join(",")})`)
      .get(...members)?.n ?? 0
  );
}

function ownedHandoffs(jobs: Database | null): string[] {
  if (jobs === null) return [];
  return jobs
    .query<{ handoff_id: string }, []>(
      "SELECT handoff_id FROM jobs WHERE state='running' AND handoff_id IS NOT NULL",
    )
    .all()
    .map((r) => r.handoff_id);
}

export type PoolProbe = (agents: readonly string[]) => Promise<ReadonlyMap<string, number>>;

// Per-group in-flight counts: daemon handoffs for the group's seats, minus any
// owned by this queue's own claims. The drain's probe (withQueueClaims false)
// reports the daemon-side hold only: the claim transaction counts the queue's
// own running claims itself and decrements the headroom per claim, so adding
// them here would count every running claim twice. The delivery idle check
// (true) has no in-transaction count to fall back on and adds the queue's
// running claims to the same daemon hold.
function readInFlight(
  storageRoot: string,
  agents: readonly string[],
  seats: () => readonly Seat[],
  withQueueClaims: boolean,
): Map<string, number> {
  const db = new Database(resolveStorageDbPath(storageRoot), { readonly: true });
  let jobs: Database | null = null;
  try {
    const file = join(storageRoot, "scoped-work", "jobs.sqlite");
    if (existsSync(file)) jobs = new Database(file, { readonly: true });
    const all = seats();
    const owned = ownedHandoffs(jobs);
    const counts = new Map<string, number>();
    for (const agent of new Set(agents)) {
      const group = all.find((s) => s.name === agent)?.capacity_group;
      if (group === undefined) throw new Error("Ungrouped agent " + agent);
      if (counts.has(group.id)) continue;
      const members = all.filter((s) => s.capacity_group?.id === group.id).map((s) => s.name);
      counts.set(
        group.id,
        daemonInFlight(db, members, owned) + (withQueueClaims ? queueInFlight(jobs, members) : 0),
      );
    }
    return counts;
  } finally {
    jobs?.close();
    db.close();
  }
}

export function poolProbe(
  storageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  seats: () => readonly Seat[] = () => loadAgentChatConfig().agents,
): PoolProbe | undefined {
  if (!getScopedWorkEnv(env).poolDefer) return undefined;
  return (agents): Promise<ReadonlyMap<string, number>> => {
    try {
      return Promise.resolve(readInFlight(storageRoot, agents, seats, false));
    } catch (error) {
      // Fail closed: the drain treats a rejected probe as zero headroom.
      return Promise.reject(error instanceof Error ? error : new Error("Pool probe failed"));
    }
  };
}

export function poolIdle(
  storageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  seats?: () => readonly Seat[],
): ((agent: string) => Promise<boolean>) | undefined {
  if (!getScopedWorkEnv(env).poolDefer) return undefined;
  const load = seats ?? ((): readonly Seat[] => loadAgentChatConfig().agents);
  return (agent): Promise<boolean> => {
    try {
      const group = load().find((s) => s.name === agent)?.capacity_group;
      const counts = readInFlight(storageRoot, [agent], load, true);
      return Promise.resolve((counts.get(group?.id ?? "") ?? 0) < (group?.max_in_flight ?? 1));
    } catch {
      return Promise.resolve(false);
    }
  };
}
