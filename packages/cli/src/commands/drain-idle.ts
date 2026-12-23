import { Database } from "bun:sqlite";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { claimOwnerAlive, recoverDeadClaims } from "./dead-claims.js";

// Imported by the CLI entry before anything else, so it must stay free of
// workspace packages: the idle 20-second drain tick answers with one indexed
// read-only query and only opens the queue for writing when a dead multi-slot
// claim actually needs the recovery pass.
export type IdleTick = "idle" | "locked" | "full";

function group(args: readonly string[]): string | null | undefined {
  if (args[0] !== "chain" || args[1] !== "drain" || args.length > 3) return undefined;
  if (args.length === 2) return null;
  return args[2] === "" ? undefined : args[2];
}

function queueFile(storageRoot: string): string | undefined {
  try {
    const dir = join(realpathSync(storageRoot), "scoped-work");
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077) return undefined;
    return join(dir, "jobs.sqlite");
  } catch {
    return undefined;
  }
}

const contended = (error: unknown): boolean =>
  /^SQLITE_(?:BUSY|LOCKED)/.test((error as { code?: unknown }).code?.toString() ?? "");

// A claim only the recovery pass can ever release: a multi-slot claim whose
// owner is gone or was never a real pid. Recovery itself re-checks every row.
function deadClaimWaiting(db: Database): boolean {
  return db
    .query<{ pid: number }, []>(
      `SELECT claims.pid FROM jobs JOIN claims ON claims.job=jobs.id
        WHERE jobs.state='running' AND claims.max_in_flight>1`,
    )
    .all()
    .some((row) => Number.isInteger(row.pid) && (row.pid <= 0 || !claimOwnerAlive(row.pid)));
}

// Bun hands back null, not undefined, for an empty result, so the row is
// coerced rather than compared.
const pendingFor = (db: Database, lane: string | null): boolean =>
  Boolean(
    db
      .query<
        { one: number },
        [string | null]
      >("SELECT 1 AS one FROM jobs INDEXED BY intake WHERE state='pending' AND (?1 IS NULL OR lane=?1) LIMIT 1")
      .get(lane),
  );

export function idleDrainTick(args: readonly string[], storageRoot: string): IdleTick {
  const lane = group(args);
  if (lane === undefined) return "full";
  const file = queueFile(storageRoot);
  // Never create the queue here: a missing file means the full path owns it.
  if (!file || !existsSync(file)) return "full";
  try {
    const probe = new Database(file, { readonly: true });
    try {
      probe.run("PRAGMA busy_timeout=250");
      if (!deadClaimWaiting(probe)) return pendingFor(probe, lane) ? "full" : "idle";
    } finally {
      probe.close();
    }
    // Only a dead multi-slot claim earns the write connection: recovery runs
    // in its own immediate transaction and frees the slot here.
    const db = new Database(file);
    try {
      db.run("PRAGMA busy_timeout=250");
      recoverDeadClaims(db, Date.now);
      return pendingFor(db, lane) ? "full" : "idle";
    } finally {
      db.close();
    }
  } catch (error) {
    return contended(error) ? "locked" : "full";
  }
}
