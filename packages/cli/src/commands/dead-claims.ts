import { Database } from "bun:sqlite";

// A crashed claimant leaves its claim running. Single-slot groups keep the
// fence; multi-slot groups recover here. The whole pass runs in one immediate
// transaction and every write matches on job and pid, so a stale pass can
// never revert a live re-claim or delete another owner's claim row.
export function claimOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as { code?: unknown }).code === "EPERM";
  }
}

export function recoverDeadClaims(db: Database, clock: () => number): void {
  db.transaction(() => {
    const rows = db
      .query<
        {
          id: string;
          handoff_id: string | null;
          dispatching: number;
          pid: number;
          slots: number;
        },
        []
      >(
        `SELECT jobs.id,jobs.handoff_id,jobs.dispatching,claims.pid,claims.max_in_flight AS slots
           FROM jobs JOIN claims ON claims.job=jobs.id WHERE jobs.state='running'`,
      )
      .all();
    for (const row of rows) {
      if (row.slots <= 1 || !Number.isInteger(row.pid)) continue;
      if (row.pid > 0 && claimOwnerAlive(row.pid)) continue;
      // An unknown pid, a linked handoff or a committed dispatch marker all
      // mean the daemon may hold the work: fence it, never replay it.
      const fenced = row.pid <= 0 || row.handoff_id !== null || row.dispatching === 1;
      const released = db.run(
        `UPDATE jobs SET state=?,updated=?,receipt=? WHERE id=? AND state='running' AND EXISTS(SELECT 1 FROM claims WHERE job=jobs.id AND pid=?)`,
        [
          fenced ? "unconfirmed" : "pending",
          clock(),
          fenced ? JSON.stringify({ failure: "crashed" }) : null,
          row.id,
          row.pid,
        ],
      );
      if (released.changes === 1)
        db.run("DELETE FROM claims WHERE job=? AND pid=?", [row.id, row.pid]);
    }
  }).immediate();
}
