import type { Services } from "@penumbra/core";

import { ISOLATION_REQUIREMENT_NON_PRUNED_KINDS } from "../routes/isolation-requirement.js";
import { runShadowPairsRetention } from "../routes/worker-shadow-pairs.js";

export interface DispatchEventsRetentionOpts {
  services: Services;
  retentionDays: number;
  batchSize?: number;
}

export interface DispatchEventsRetentionWorker {
  tick(): Promise<void>;
}

/**
 * Prunes old rows from dispatch_events, which is high-volume operational
 * telemetry (in the #297 snapshot, per-token agent.thought rows were ~90% of
 * rows and heartbeats ~9%, before stdio-acp thought coalescing landed in #327)
 * with no rollup and previously no
 * retention — it grew unbounded (~1.9M rows / ~470MB observed). Mirrors
 * t0-retention: a batched DELETE under the existing idx_dispatch_events_ts, with
 * a microtask yield between batches so a large first prune doesn't block the
 * event loop. Keyed on the table's INTEGER PRIMARY KEY (id) for a cheap
 * LIMIT-able subquery.
 */
export function createDispatchEventsRetentionWorker(
  opts: DispatchEventsRetentionOpts,
): DispatchEventsRetentionWorker {
  return {
    async tick(): Promise<void> {
      runShadowPairsRetention(opts.services, opts.services.settings.shadowPairsRetentionDays);
      try {
        const now = new Date(opts.services.clock());
        const threshold = new Date(
          now.getTime() - opts.retentionDays * 24 * 60 * 60 * 1000,
        ).toISOString();
        const batchSize = opts.batchSize ?? 1000;

        // #713 r12: the dispatch.isolation_requirement kinds are durable
        // security state, not telemetry — the promotion, handoff and permission
        // paths resolve them long after the ts. Pruning them would let a
        // t1-stamped draft, task or handoff silently become unconstrained, so
        // retention excludes them fail-closed and everything else prunes as
        // before. No schema change and no backfill: the existing rows stay
        // protected. The NOT IN list and the LIMIT bind slot are derived from
        // the array length, so adding an exempt kind can never shift the
        // batchSize parameter into the kind list.
        const exemptKinds = ISOLATION_REQUIREMENT_NON_PRUNED_KINDS;
        const kindPlaceholders = exemptKinds.map((_kind, i) => `?${String(i + 2)}`).join(", ");
        const limitPlaceholder = `?${String(exemptKinds.length + 2)}`;
        const stmt = opts.services.db.query(`
          DELETE FROM dispatch_events
          WHERE id IN (
            SELECT id FROM dispatch_events
            WHERE ts < ?1
              AND kind NOT IN (${kindPlaceholders})
            LIMIT ${limitPlaceholder}
          )
        `);
        const deleteBatch = opts.services.db.transaction(
          (thresh: string, ...kinds: string[]): number =>
            stmt.run(thresh, ...kinds, batchSize).changes,
        );

        let totalPruned = 0;
        for (;;) {
          const changes = deleteBatch(threshold, ...ISOLATION_REQUIREMENT_NON_PRUNED_KINDS);
          if (changes === 0) break;
          totalPruned += changes;
          if (changes < batchSize) break;
          await new Promise((resolve) => setTimeout(resolve, 0));
        }

        if (totalPruned > 0) {
          opts.services.log.info(
            { count: totalPruned, threshold },
            "dispatch-events retention: pruned old events",
          );
        }
      } catch (err) {
        opts.services.log.error({ err }, "dispatch-events retention: failed to prune events");
      }
    },
  };
}
