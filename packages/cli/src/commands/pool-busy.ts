import { getScopedWorkEnv } from "@penumbra/config";
import { resolveStorageDbPath } from "@penumbra/core";
import { loadAgentChatConfig } from "@penumbra/daemon/agentchat-config";
import { countProviderInFlight } from "@penumbra/daemon/services/provider-concurrency";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

type Seat = { name: string; capacity_group?: { id: string; max_in_flight?: number } };
type Probe = (members: readonly string[], cap: number) => boolean;

// A handoff queued behind the shared cap starts the moment the pool frees, often
// before the gateway settles the previous attempt, so a group with live work defers
// once its in-flight count reaches the group's max_in_flight. Redirects run on
// redirected_to, and the daemon's own in-flight count adds dispatched rows and
// terminal rows whose worker dispatch is still open.
export function daemonProbe(db: Database): Probe {
  return (members, cap) => {
    const marks = members.map(() => "?").join(",");
    const queued =
      db
        .query<{ n: number }, string[]>(
          `SELECT COUNT(*) AS n FROM handoffs
            WHERE status IN ('pending', 'approved', 'redirected')
              AND (to_agent IN (${marks}) OR redirected_to IN (${marks}))`,
        )
        .get(...members, ...members)?.n ?? 0;
    const rerouted =
      db
        .query<{ n: number }, string[]>(
          `SELECT COUNT(*) AS n FROM handoffs
            WHERE status='dispatched' AND redirected_to IN (${marks}) AND to_agent NOT IN (${marks})`,
        )
        .get(...members, ...members)?.n ?? 0;
    return (
      queued + rerouted + countProviderInFlight({ db, providerQuotas: [] }, [...members]) >= cap
    );
  };
}

// A drain persists its running claim before the daemon records the handoff.
function claimProbe(jobs: Database | null): Probe {
  return (members, cap) =>
    jobs !== null &&
    (jobs
      .query<
        { n: number },
        string[]
      >(`SELECT COUNT(*) AS n FROM jobs WHERE state='running' AND agent IN (${members.map(() => "?").join(",")})`)
      .get(...members)?.n ?? 0) >= cap;
}

export function busyPools(
  agents: readonly string[],
  probe: Probe,
  seats: readonly Seat[],
): Set<string> {
  return new Set(
    agents.filter((agent) => {
      const group = seats.find((s) => s.name === agent)?.capacity_group;
      if (group === undefined) return true;
      const cap = group.max_in_flight ?? 1;
      return probe(
        seats.filter((s) => s.capacity_group?.id === group.id).map((s) => s.name),
        cap,
      );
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
    return busyPools(
      agents,
      (members, cap) => daemon(members, cap) || claims(members, cap),
      seats(),
    );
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
