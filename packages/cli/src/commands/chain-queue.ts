import { loadAgentChatConfig } from "@penumbra/daemon/agentchat-config";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import type { ImplementationPin } from "./chain-implement.js";

import { observe, policies } from "./chain-watch.js";
import { parseWork, readWork, runWorkValue } from "./chain-work.js";
import { resolveDaemon } from "./chain.js";
import { recoverDeadClaims } from "./dead-claims.js";
import { validateCorrection } from "./delivery-correction-policy.js";
import { deliveryPolicies, validatePolicy } from "./delivery-policy.js";
import { validateRevision } from "./delivery-revision.js";
import { gitProjectRoot } from "./git-projects.js";
import { poolProbe } from "./pool-busy.js";
import { workAlerts } from "./work-alerts.js";

type Job = ReturnType<typeof parseWork>;
type Lane = (job: Job) => string;
type Row = {
  id: string;
  agent: string;
  lane: string;
  project_id: string;
  state: string;
  handoff_id: string | null;
  created: number;
  updated: number;
};
const failures = new Map([
  ["Unapproved action", "action"],
  ["Invalid action JSON", "format"],
  ["Invalid action", "format"],
  ["Turn budget exhausted", "turn_limit"],
  ["Invalid line offset", "offset"],
  ["Line outside file", "offset"],
  ["Incomplete edit target", "withheld"],
  ["Source excluded", "withheld"],
  ["Unexpected dispatch identity", "identity"],
  ["Invalid chain response", "response"],
  ["Changed project base", "base_changed"],
  ["Missing session outcome", "incomplete"],
  ["Work deadline reached", "deadline"],
  ["Implementation worktree operation failed", "worktree"],
  ["Candidate did not pass isolated acceptance", "acceptance"],
]);
const columns = "id,agent,lane,project_id,state,created,updated,handoff_id";

type WatchValidator = (rule: string, revision: string, job: Job) => boolean;
type DrainResult = { id: string; state: string; deferred?: "capacity" }[];
type PoolInFlight = (agents: readonly string[]) => Promise<ReadonlyMap<string, number>>;
export type ClaimLimit = (lane: string) => number;
type WorkQueue = {
  submit: (value: unknown, lane: Lane) => string;
  pickup: (
    item: { rule: string; revision: string; fingerprint: string; value: unknown },
    lane: Lane,
  ) => string;
  drain: (
    lane: Lane,
    discover: () => Promise<Set<string>>,
    run: (job: Job, linked: (handoff: string) => void) => Promise<unknown>,
    group?: string,
    valid?: WatchValidator,
    busy?: PoolInFlight,
    limit?: ClaimLimit,
  ) => Promise<DrainResult>;
  detail: (id: string) => Row & { receipt: unknown };
  list: () => Row[];
  delivery: (status: boolean) => Promise<unknown>;
  alerts: () => string[];
  refused: (id: string) => boolean;
  cancel: (id: string) => boolean;
  close: () => void;
};
function queuedJob(
  db: Database,
  clock: () => number,
  storage: string,
  row: Row & { request: string },
  lane: Lane,
  valid: WatchValidator | undefined,
): Job | null {
  try {
    const job = verifyQueued(db, row, lane, valid);
    validateRevision(db, storage, row.id, job);
    validateCorrection(db, storage, row.id, job);
    return job;
  } catch {
    db.run("UPDATE jobs SET state='blocked',updated=? WHERE id=?", [clock(), row.id]);
    return null;
  }
}

function verifyQueued(
  db: Database,
  row: Row & { request: string },
  lane: Lane,
  valid?: WatchValidator,
): Job {
  if (createHash("sha256").update(row.request).digest("hex") !== row.id)
    throw new Error("Changed work");
  const job = parseWork(JSON.parse(row.request));
  const source = db
    .query<
      { rule: string; revision: string },
      [string]
    >("SELECT rule,revision FROM pickups WHERE job=?")
    .get(row.id);
  if (source && !valid?.(source.rule, source.revision, job)) throw new Error("Revoked watch");
  if (job.agent !== row.agent || job.project_id !== row.project_id || lane(job) !== row.lane)
    throw new Error("Changed scope");

  return job;
}
function createDrain(db: Database, clock: () => number, storage: string): WorkQueue["drain"] {
  return async function drain(
    lane: Lane,
    discover: () => Promise<Set<string>>,
    run: (job: Job, linked: (handoff: string) => void) => Promise<unknown>,
    group?: string,
    valid?: (rule: string, revision: string, job: Job) => boolean,
    busy?: PoolInFlight,
    limit?: ClaimLimit,
  ): Promise<DrainResult> {
    const limitOf = limit ?? ((): number => 1);
    const expire = (): ReturnType<Database["run"]> =>
      db.run(
        "UPDATE jobs SET state='expired',updated=? WHERE state='pending' AND (created<=? OR created>?)",
        [clock(), clock() - 43200000, clock()],
      );
    expire();
    // Recovery precedes the idle fast path so a dead claim frees its slot even
    // when no new work is queued behind it.
    recoverDeadClaims(db, clock);
    if (
      !db
        .query("SELECT 1 FROM jobs WHERE state='pending' AND (? IS NULL OR lane=?) LIMIT 1")
        .get(group ?? null, group ?? null)
    )
      return [];
    const ready = await discover();
    const occupied = await probe(db, group, ready, busy);
    let deferred: DrainResult = [];
    const claim = db.transaction(() => {
      deferred = [];
      expire();
      return selectClaims(
        db,
        clock,
        storage,
        lane,
        group,
        valid,
        ready,
        occupied,
        limitOf,
        deferred,
      );
    });
    // Persist the claim before any external action. A crash leaves this group fenced.
    const results = await Promise.allSettled(
      claim.immediate().map(async ({ id, job, token }) => {
        let receipt: string | null = null;
        let failure = "unknown";
        try {
          // The dispatch marker commits before the run can reach the daemon, so
          // a crash past this point is ambiguous work that recovery fences.
          if (
            db.run(
              `UPDATE jobs SET dispatching=1,updated=? WHERE id=? AND state='running' AND EXISTS(SELECT 1 FROM claims WHERE job=jobs.id AND token=?)`,
              [clock(), id, token],
            ).changes !== 1
          )
            throw new Error("Lost work claim");
          receipt = JSON.stringify(
            await run(job, (handoff) => {
              if (
                db.run(
                  `UPDATE jobs SET handoff_id=?,updated=? WHERE id=? AND state='running' AND handoff_id IS NULL AND EXISTS(SELECT 1 FROM claims WHERE job=jobs.id AND token=?)`,
                  [handoff, clock(), id, token],
                ).changes !== 1
              )
                throw new Error("Lost dispatch identity");
            }),
          );
        } catch (error) {
          if (error instanceof Error) failure = failures.get(error.message) ?? "unknown";
        }
        const state = receipt ? "completed" : "unconfirmed";
        if (
          db.run(
            `UPDATE jobs SET state=?,updated=?,receipt=? WHERE id=? AND state='running' AND EXISTS(SELECT 1 FROM claims WHERE job=jobs.id AND token=?)`,
            [state, clock(), receipt ?? JSON.stringify({ failure }), id, token],
          ).changes !== 1
        )
          throw new Error("Lost work claim");
        db.run("DELETE FROM claims WHERE job=? AND token=?", [id, token]);
        return { id, state };
      }),
    );
    return [
      ...results.map((r) => {
        if (r.status === "rejected") throw r.reason;
        return r.value;
      }),
      ...deferred,
    ];
  };
}

// One claim transaction per drain: BEGIN IMMEDIATE serialises writers, so the
// fresh per-lane running count read inside the transaction fences concurrent
// claimers at the group cap whether or not a pool probe runs. The probe only
// adds the in-flight count the daemon holds outside this queue; the queue's
// own running claims are excluded from it, and its snapshot is never trusted
// alone. Each claim carries the group cap and a per-claim
// token, so recovery reads the slot count without config and a stale
// completion can never match a re-claim.
function selectClaims(
  db: Database,
  clock: () => number,
  storage: string,
  lane: Lane,
  group: string | undefined,
  valid: WatchValidator | undefined,
  ready: ReadonlySet<string>,
  occupied: ReadonlyMap<string, number> | null | undefined,
  limitOf: ClaimLimit,
  deferred: DrainResult,
): { id: string; job: Job; token: string }[] {
  const running = new Map(
    db
      .query<{ lane: string; used: number }, []>(
        "SELECT lane,COUNT(*) AS used FROM jobs WHERE state='running' GROUP BY lane",
      )
      .all()
      .map((r) => [r.lane, r.used] as const),
  );
  const rows = db
    .query<
      Row & { request: string },
      [string | null, string | null]
    >(`SELECT ${columns},request FROM jobs WHERE state='pending' AND (? IS NULL OR lane=?) ORDER BY created,rowid`)
    .all(group ?? null, group ?? null);
  const selected: { id: string; job: Job; token: string }[] = [];
  for (const row of rows) {
    const cap = limitOf(row.lane);
    if (atCap(occupied, running, deferred, row, cap)) continue;
    const job = queuedJob(db, clock, storage, row, lane, valid);
    if (job === null) continue;
    if (!ready.has(row.agent)) continue;
    if (probeSkip(occupied, running, deferred, row, cap)) continue;
    const token = randomUUID();
    db.run("UPDATE jobs SET state='running',updated=?,dispatching=0 WHERE id=?", [clock(), row.id]);
    db.run("INSERT OR REPLACE INTO claims(job,pid,max_in_flight,token) VALUES(?,?,?,?)", [
      row.id,
      process.pid,
      cap,
      token,
    ]);
    // Claims made in this loop count toward the group cap immediately.
    running.set(row.lane, (running.get(row.lane) ?? 0) + 1);
    selected.push({ job, id: row.id, token });
  }
  return selected;
}

// Without a pool probe the fresh per-lane running count is the only cap input;
// only multi-slot groups report the deferral, matching the historical shape.
function atCap(
  occupied: ReadonlyMap<string, number> | null | undefined,
  running: ReadonlyMap<string, number>,
  deferred: DrainResult,
  row: { id: string; lane: string },
  cap: number,
): boolean {
  if (occupied !== undefined || (running.get(row.lane) ?? 0) < cap) return false;
  if (cap > 1) deferred.push({ id: row.id, state: "pending", deferred: "capacity" });
  return true;
}

// A pool probe can only deny a slot here: it reports the group full. The
// fresh in-transaction count shapes the deferral exactly as the probe-off
// path does: a lane the count alone fills defers when the group is wider
// than one and skips silently when it is not — a failed probe included, so a
// cap-one group beside a running job stays byte-identical to the base. A lane
// below its cap fails closed against the reported headroom and defers.
function probeSkip(
  occupied: ReadonlyMap<string, number> | null | undefined,
  running: ReadonlyMap<string, number>,
  deferred: DrainResult,
  row: { id: string; lane: string },
  cap: number,
): boolean {
  if (occupied === undefined || takeSlot(occupied, running, row.lane, cap)) return false;
  if ((running.get(row.lane) ?? 0) < cap || cap > 1)
    deferred.push({ id: row.id, state: "pending", deferred: "capacity" });
  return true;
}

// Remaining claimable slots for one group, computed inside the claim
// transaction: the fresh running count applies with or without the probe, and
// the probe's count — daemon-side holds only, the queue's own claims and the
// handoffs they own excluded — subtracts on top of it. A null probe fails
// closed.
function takeSlot(
  occupied: ReadonlyMap<string, number> | null,
  running: ReadonlyMap<string, number>,
  lane: string,
  cap: number,
): boolean {
  if (occupied === null) return false;
  return (running.get(lane) ?? 0) + (occupied.get(lane) ?? 0) < cap;
}

// Claiming behind a live handoff in the same provider pool risks a gateway
// admission refusal, so a job stays pending until its group has headroom. The
// probe reports per-group in-flight counts; null fails closed.
async function probe(
  db: Database,
  group: string | undefined,
  ready: Set<string>,
  busy?: PoolInFlight,
): Promise<ReadonlyMap<string, number> | null | undefined> {
  if (!busy) return undefined;
  const agents = db
    .query<{ agent: string }, [string | null, string | null]>(
      "SELECT DISTINCT agent FROM jobs WHERE state='pending' AND (? IS NULL OR lane=?)",
    )
    .all(group ?? null, group ?? null)
    .map((r) => r.agent)
    .filter((a) => ready.has(a));
  if (!agents.length) return new Map();
  return await busy(agents).catch(() => null);
}
function migrateQueueSchema(db: Database, clock: () => number): void {
  // Groups above one concurrent claim need the per-lane unique index gone;
  // BEGIN IMMEDIATE fencing counts running claims inside the claim transaction.
  db.run("DROP INDEX IF EXISTS active_lane");
  const hasColumn = (table: string, name: string): boolean =>
    db
      .query<
        { one: number },
        [string, string]
      >("SELECT 1 AS one FROM pragma_table_info(?1) WHERE name=?2 LIMIT 1")
      .get(table, name)?.one === 1;
  if (!hasColumn("jobs", "dispatching"))
    db.run("ALTER TABLE jobs ADD COLUMN dispatching INTEGER NOT NULL DEFAULT 0");
  if (!hasColumn("claims", "max_in_flight")) {
    // Every claim row predates the column and defaults to one slot, so dead
    // claim recovery can never release a multi-slot group's claim: fence
    // these running rows exactly like the claimless ones below.
    db.run(
      "UPDATE jobs SET state='unconfirmed',receipt=?,updated=? WHERE state='running' AND EXISTS(SELECT 1 FROM claims WHERE job=jobs.id)",
      [JSON.stringify({ failure: "crashed" }), clock()],
    );
    db.run("ALTER TABLE claims ADD COLUMN max_in_flight INTEGER NOT NULL DEFAULT 1");
  }
  if (!hasColumn("claims", "token"))
    db.run("ALTER TABLE claims ADD COLUMN token TEXT NOT NULL DEFAULT ''");
  db.run("DELETE FROM claims WHERE job NOT IN(SELECT id FROM jobs WHERE state='running')");
  // A running row without a claim predates claim recovery: the daemon may hold
  // its work, so fence it instead of leaving it invisible to recovery.
  db.run(
    "UPDATE jobs SET state='unconfirmed',receipt=?,updated=? WHERE state='running' AND NOT EXISTS(SELECT 1 FROM claims WHERE job=jobs.id)",
    [JSON.stringify({ failure: "crashed" }), clock()],
  );
}

export function openWorkQueue(storageRoot: string, clock: () => number = Date.now): WorkQueue {
  const dir = join(realpathSync(storageRoot), "scoped-work");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077)
    throw new Error("Private work directory required");
  const db = new Database(join(dir, "jobs.sqlite"), { create: true, strict: true });
  db.run(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,agent TEXT NOT NULL,lane TEXT NOT NULL,project_id TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,request TEXT NOT NULL,receipt TEXT,handoff_id TEXT);
 CREATE TABLE IF NOT EXISTS pickups(rule TEXT NOT NULL,revision TEXT NOT NULL,fingerprint TEXT NOT NULL,job TEXT NOT NULL UNIQUE,PRIMARY KEY(rule,fingerprint));
 CREATE TABLE IF NOT EXISTS claims(job TEXT PRIMARY KEY,pid INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS intake ON jobs(state,created);`);
  migrateQueueSchema(db, clock);
  const list = (): Row[] =>
    db.query<Row, []>(`SELECT ${columns} FROM jobs ORDER BY rowid DESC LIMIT 100`).all();
  function detail(id: string): Row & { receipt: unknown } {
    const row = db
      .query<
        Row & { receipt: string | null },
        [string]
      >(`SELECT ${columns},receipt FROM jobs WHERE id=?`)
      .get(id);
    if (!row) throw new Error("Unknown work");
    return { ...row, receipt: row.receipt ? (JSON.parse(row.receipt) as unknown) : null };
  }
  function submit(value: unknown, lane: Lane): string {
    const job = parseWork(value);
    const group = lane(job);
    const request = JSON.stringify(value, Object.keys(value as object).sort());
    const id = createHash("sha256").update(request).digest("hex");
    const now = clock();
    db.run(
      "INSERT INTO jobs(id,agent,lane,project_id,state,created,updated,request) VALUES(?,?,?,?,'pending',?,?,?) ON CONFLICT(id) DO NOTHING",
      [id, job.agent, group, job.project_id, now, now, request],
    );
    return id;
  }
  function pickup(
    item: { rule: string; revision: string; fingerprint: string; value: unknown },
    lane: Lane,
  ): string {
    return db
      .transaction(() => {
        const { rule, revision, fingerprint, value } = item;
        if (db.query("SELECT 1 FROM pickups WHERE rule=? AND fingerprint=?").get(rule, fingerprint))
          return "known";
        const active = db
          .query<
            { state: string },
            [string]
          >("SELECT state FROM jobs JOIN pickups ON jobs.id=pickups.job WHERE rule=? AND state IN ('running','pending','blocked','unconfirmed') LIMIT 1")
          .get(rule);
        if (active)
          return active.state === "blocked" || active.state === "unconfirmed"
            ? "attention"
            : "busy";
        const job = parseWork(value);
        if (
          db
            .query(
              "SELECT 1 FROM jobs JOIN pickups ON jobs.id=pickups.job WHERE jobs.project_id=? AND jobs.created>=? LIMIT 1 OFFSET 2",
            )
            .get(job.project_id, clock() - 86400000)
        )
          return "limited";
        const id = submit(value, lane);
        if (db.query("SELECT 1 FROM pickups WHERE job=?").get(id)) return "known";
        db.run("INSERT INTO pickups VALUES(?,?,?,?)", [rule, revision, fingerprint, id]);
        return "queued";
      })
      .immediate();
  }
  const cancel = (id: string): boolean =>
    db.run("UPDATE jobs SET state='cancelled',updated=? WHERE id=? AND state='pending'", [
      clock(),
      id,
    ]).changes === 1;

  return {
    delivery: async (status): Promise<unknown> => {
      const { schedule, deliveryStatus } = await import("./chain-delivery.js");
      return status
        ? deliveryStatus(db)
        : await schedule(db, storageRoot, (request, group) => submit(request, () => group));
    },
    alerts: (): string[] => {
      const now = clock();
      return workAlerts(
        db
          .query<
            Pick<Row, "id" | "agent" | "state" | "updated">,
            [number]
          >("SELECT id,agent,state,updated FROM jobs WHERE state IN ('unconfirmed','blocked','pending','running') OR (state='refused' AND updated>?) ORDER BY rowid")
          .all(now - 600000),
        now,
      );
    },
    refused: (id: string): boolean =>
      db.run(
        "UPDATE jobs SET state='refused',updated=? WHERE id=? AND state='unconfirmed' AND handoff_id IS NOT NULL AND EXISTS(SELECT 1 FROM pickups WHERE job=jobs.id)",
        [clock(), id],
      ).changes === 1,
    pickup,
    submit,
    drain: createDrain(db, clock, realpathSync(storageRoot)),
    cancel,
    list,
    detail,
    close: (): void => {
      db.close();
    },
  };
}

type SeatLimits = { capacity_group?: { id: string; max_in_flight: number } };
export function capacityLimits(seats: readonly SeatLimits[]): Map<string, number> {
  const limits = new Map<string, number>();
  for (const seat of seats) {
    const group = seat.capacity_group;
    if (group === undefined) continue;
    const seen = limits.get(group.id);
    if (seen !== undefined && seen !== group.max_in_flight)
      throw new Error("Capacity group " + group.id + " mixes seats with different max_in_flight");
    limits.set(group.id, group.max_in_flight);
  }
  return limits;
}

function validateCommand(verb: string, arg?: string): void {
  if (
    ["work-alerts", "watch-preview", "pickup", "deliver", "delivery-status"].includes(verb)
      ? arg !== undefined
      : verb === "drain"
        ? arg === ""
        : verb !== "work-status" && !arg
  )
    throw new Error(
      "Expected submit FILE, work-status [ID], work-alerts, withdraw ID or drain [GROUP]",
    );
}
type WatchRule = ReturnType<typeof policies>[number];

export function watchedWork(root: string, rule: WatchRule): ReturnType<typeof observe> {
  const project = rule.work.project_id;
  const registered = gitProjectRoot(project) ?? "";
  if (rule.pinnedBase === undefined) return observe(rule, registered);
  const destination = deliveryPolicies(root).find((p) => p.project_id === project);
  if (!destination) throw new Error("Missing implementation destination");
  validatePolicy(destination);
  return observe(rule, registered, destination);
}

export async function queueCommand(root: string, verb: string, arg?: string): Promise<unknown> {
  validateCommand(verb, arg);
  const queue = openWorkQueue(root);
  try {
    if (verb === "deliver" || verb === "delivery-status")
      return await queue.delivery(verb === "delivery-status");
    if (verb === "work-alerts") return queue.alerts();
    if (verb === "work-status") return arg ? queue.detail(arg) : queue.list();
    if (verb === "confirm-refusal") return { refused: queue.refused(arg ?? "") };
    if (verb === "withdraw") return { cancelled: queue.cancel(arg ?? "") };
    const agents = loadAgentChatConfig().agents;
    const limits = capacityLimits(agents);
    const lane = (job: Job): string => {
      const seats = agents.filter((a) => a.name === job.agent);
      const seat = seats[0];
      const group = seat?.capacity_group;
      if (
        seats.length !== 1 ||
        seat?.adapter !== "stdio-acp" ||
        !seat.roles.includes(job.role) ||
        !seat.allowed_project_ids?.includes(job.project_id) ||
        group === undefined ||
        group.max_in_flight < 1 ||
        group.max_in_flight > 16
      )
        throw new Error(
          "Expected one authorized scoped seat in a capacity group of one to sixteen",
        );
      return group.id;
    };
    if (verb === "submit") return queue.detail(queue.submit(readWork(arg ?? ""), lane));
    const config = join(realpathSync(root), "scoped-work", "watches.json");
    const current = (rule: WatchRule): ReturnType<typeof observe> => watchedWork(root, rule);
    if (verb === "pickup" || verb === "watch-preview") {
      return policies(config).map((rule) => {
        try {
          const item = current(rule);
          const group = lane(parseWork(item.value));
          return {
            rule: rule.name,
            group,
            base: item.value.base,
            state: verb === "pickup" ? queue.pickup(item, lane) : "eligible",
          };
        } catch {
          return { rule: rule.name, state: "excluded" };
        }
      });
    }
    if (verb !== "drain") throw new Error("Unknown queue operation");
    // A submitted job cannot opt itself into a remote-tracking ref.
    const tracked = new WeakMap<Job, true | ImplementationPin>();
    return await queue.drain(
      lane,
      async () => {
        const { baseUrl, token } = resolveDaemon(root);
        const response = await fetch(baseUrl + "/chains/agents", {
          redirect: "error",
          headers: { authorization: "Bearer " + token },
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error("Inventory unavailable");
        const { agents } = (await response.json()) as {
          agents: {
            name: string;
            health?: { state: string; routable?: boolean; checked_at: string };
          }[];
        };
        const ready = new Set<string>();
        for (const a of agents) {
          const h = a.health,
            age = Date.now() - Date.parse(h?.checked_at ?? "");
          if (
            h?.state === "healthy" &&
            (h.routable === true || h.routable === undefined) &&
            age >= 0 &&
            age < 30000
          )
            ready.add(a.name);
        }
        return ready;
      },
      (job, linked) => runWorkValue(root, job, linked, tracked.get(job)),
      arg,
      (name, revision, job) => {
        const rule = policies(config).find((r) => r.name === name);
        if (!rule) return false;
        const entry = current(rule);
        if (entry.revision !== revision || entry.value.base !== job.base) return false;
        const keys = Object.keys(job).sort();
        if (JSON.stringify(parseWork(entry.value), keys) !== JSON.stringify(job, keys))
          return false;
        if (entry.pin) tracked.set(job, entry.pin);
        else if (entry.trackedMain) tracked.set(job, true);
        return true;
      },
      poolProbe(root),
      (group): number => limits.get(group) ?? 1,
    );
  } finally {
    queue.close();
  }
}
