import { getScopedWorkEnv } from "@penumbra/config";
import { resolveStorageDbPath } from "@penumbra/core";
import { loadAgentChatConfig } from "@penumbra/daemon/agentchat-config";
import { countProviderInFlight } from "@penumbra/daemon/services/provider-concurrency";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

type Seat = { name: string; capacity_group?: { id: string } };
type Probe = (members: readonly string[]) => boolean;

// A handoff queued behind the shared cap starts the moment the pool frees, often
// before the gateway settles the previous attempt, so any live member handoff defers.
// Redirects run on redirected_to, and the daemon's own in-flight count adds terminal
// rows whose worker dispatch is still open.
export function daemonProbe(db: Database): Probe {
  return (members) => {
    const marks = members.map(() => "?").join(",");
    const live = db
      .query<{ one: number }, string[]>(
        `SELECT 1 AS one FROM handoffs
          WHERE status IN ('pending', 'approved', 'redirected', 'dispatched')
            AND (to_agent IN (${marks}) OR redirected_to IN (${marks}))
          LIMIT 1`,
      )
      .get(...members, ...members);
    return live !== null || countProviderInFlight({ db, providerQuotas: [] }, [...members]) > 0;
  };
}

// A drain persists its running claim before the daemon records the handoff.
function claimProbe(jobs: Database | null): Probe {
  return (members) =>
    jobs !== null &&
    jobs
      .query<
        { one: number },
        string[]
      >(`SELECT 1 AS one FROM jobs WHERE state='running' AND agent IN (${members.map(() => "?").join(",")}) LIMIT 1`)
      .get(...members) !== null;
}

export function busyPools(
  agents: readonly string[],
  probe: Probe,
  seats: readonly Seat[],
): Set<string> {
  return new Set(
    agents.filter((agent) => {
      const group = seats.find((s) => s.name === agent)?.capacity_group?.id;
      if (group === undefined) return true;
      return probe(seats.filter((s) => s.capacity_group?.id === group).map((s) => s.name));
    }),
  );
}

export type PoolGuard = (agents: readonly string[]) => Promise<ReadonlySet<string>>;

function readBusy(
  storageRoot: string,
  agents: readonly string[],
  seats: () => readonly Seat[],
): Set<string> {
  const db = new Database(resolveStorageDbPath(storageRoot), { readonly: true });
  let jobs: Database | null = null;
  try {
    const file = join(storageRoot, "scoped-work", "jobs.sqlite");
    if (existsSync(file)) jobs = new Database(file, { readonly: true });
    const daemon = daemonProbe(db);
    const claims = claimProbe(jobs);
    return busyPools(agents, (members) => daemon(members) || claims(members), seats());
  } finally {
    jobs?.close();
    db.close();
  }
}

export function poolGuard(
  storageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  seats: () => readonly Seat[] = () => loadAgentChatConfig().agents,
): PoolGuard | undefined {
  if (!getScopedWorkEnv(env).poolDefer) return undefined;
  return (agents) => {
    try {
      return Promise.resolve(readBusy(storageRoot, agents, seats));
    } catch {
      return Promise.resolve(new Set(agents));
    }
  };
}

export function poolIdle(
  storageRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  seats?: () => readonly Seat[],
): ((agent: string) => Promise<boolean>) | undefined {
  const guard = poolGuard(storageRoot, env, seats);
  return guard && (async (agent): Promise<boolean> => !(await guard([agent])).has(agent));
}
