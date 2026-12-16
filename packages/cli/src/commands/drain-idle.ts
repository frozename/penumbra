import { Database } from "bun:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { recoverDeadClaims } from "./dead-claims.js";

// Imported by the CLI entry before anything else, so it must stay free of
// workspace packages: the idle 20-second drain tick recovers dead claims and
// then answers with one indexed query.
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

export function idleDrainTick(args: readonly string[], storageRoot: string): IdleTick {
  const lane = group(args);
  if (lane === undefined) return "full";
  const file = queueFile(storageRoot);
  if (!file) return "full";
  let db: Database;
  try {
    db = new Database(file);
  } catch {
    return "full";
  }
  try {
    db.run("PRAGMA busy_timeout=250");
    // A dead multi-slot claim frees its slot here even when no new work is queued.
    recoverDeadClaims(db, Date.now);
    const pending = db
      .query(
        "SELECT 1 FROM jobs INDEXED BY intake WHERE state='pending' AND (?1 IS NULL OR lane=?1) LIMIT 1",
      )
      .get(lane);
    return pending ? "full" : "idle";
  } catch (error) {
    return contended(error) ? "locked" : "full";
  } finally {
    db.close();
  }
}
