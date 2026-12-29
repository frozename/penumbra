import type { ExpiringCredit } from "@penumbra/api-contract";
import type { Database } from "bun:sqlite";

// The caller's expiring-credit withhold, stored with the handoff or task that
// carried it. NULL is "not withheld"; "withhold" is the only other value.
export const EXPIRING_CREDIT_ADDITIVE_COLUMNS: [string, string][] = [["expiring_credit", "TEXT"]];

function withholds(row: { expiring_credit: string | null } | null): boolean {
  return row?.expiring_credit === "withhold";
}

export function handoffWithholdsCredit(db: Database, handoffId: string): boolean {
  return withholds(
    db
      .query<
        { expiring_credit: string | null },
        [string]
      >("SELECT expiring_credit FROM handoffs WHERE handoff_id = ?")
      .get(handoffId),
  );
}

/** True when any handoff of the conversation (the chain) carries the withhold. */
export function conversationWithholdsCredit(db: Database, conversationId: string): boolean {
  return (
    db
      .query<{ one: number }, [string]>(
        `SELECT 1 AS one FROM handoffs
          WHERE conversation_id = ? AND expiring_credit = 'withhold' LIMIT 1`,
      )
      .get(conversationId) !== null
  );
}

export function taskWithholdsCredit(db: Database, taskId: string): boolean {
  return withholds(
    db
      .query<
        { expiring_credit: string | null },
        [string]
      >("SELECT expiring_credit FROM tasks WHERE id = ?")
      .get(taskId),
  );
}

export function writeTaskExpiringCredit(
  db: Database,
  taskId: string,
  expiringCredit: ExpiringCredit | null,
): void {
  if (expiringCredit === null) return;
  db.query<unknown, [string, string]>("UPDATE tasks SET expiring_credit = ? WHERE id = ?").run(
    expiringCredit,
    taskId,
  );
}

/**
 * The value a new row stores: the supplied value, else the withhold once any
 * lineage check holds. The checks run lazily, in order, and stop at the first.
 */
export function resolveExpiringCredit(
  supplied: ExpiringCredit | null | undefined,
  ...inherited: readonly (() => boolean)[]
): ExpiringCredit | null {
  if (supplied === "withhold") return supplied;
  return inherited.some((check) => check()) ? "withhold" : null;
}
