import type { DispatchEventKind as ApiDispatchEventKind } from "@penumbra/api-contract";
import type { Database } from "bun:sqlite";

import type { DispatchEvent, DispatchEventBus } from "../dispatch/event-bus.js";

export type DispatchEventKind = ApiDispatchEventKind;

export interface DispatchEventInput {
  handoff_id: string;
  worker_id?: string | null;
  source: "worker" | "daemon";
  kind: DispatchEventKind;
  ts: string;
  meta?: Record<string, unknown>;
}

export interface DispatchEventRow {
  id: number;
  handoff_id: string;
  worker_id: string | null;
  source: "worker" | "daemon";
  kind: DispatchEventKind;
  ts: string;
  meta_json: string | null;
}

const MAX_META_JSON_LENGTH = 4096;
const STRICT_META_JSON_EVENT_KINDS: ReadonlySet<DispatchEventKind> = new Set([
  "dispatch.end",
  "dispatch.continuation",
]);

function normalizeEventMeta(
  kind: DispatchEventKind,
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (meta === undefined) return undefined;
  const rawJson = JSON.stringify(meta);
  if (rawJson.length <= MAX_META_JSON_LENGTH) return meta;

  if (STRICT_META_JSON_EVENT_KINDS.has(kind)) {
    throw new Error(
      `dispatch_events.meta_json exceeds ${String(MAX_META_JSON_LENGTH)} bytes for strict kind ${kind}`,
    );
  }

  const truncatedMeta = {
    _truncated: true,
    kind,
    original_size: rawJson.length,
  };
  console.warn(
    `dispatch_events.meta_json truncated for ${kind} at ${String(rawJson.length)} bytes`,
  );
  return truncatedMeta;
}

export class DispatchEventLog {
  constructor(
    private readonly db: Database,
    private readonly bus?: DispatchEventBus,
  ) {}

  record(event: DispatchEventInput): void {
    const stored = this.insert(event);
    this.bus?.publish(stored);
  }

  private insert(event: DispatchEventInput): DispatchEvent {
    const meta = normalizeEventMeta(event.kind, event.meta);
    const inserted = this.db.run(
      `INSERT INTO dispatch_events (handoff_id, worker_id, source, kind, ts, meta_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        event.handoff_id,
        event.worker_id ?? null,
        event.source,
        event.kind,
        event.ts,
        meta === undefined ? null : JSON.stringify(meta),
      ],
    );
    return {
      id: Number(inserted.lastInsertRowid),
      handoff_id: event.handoff_id,
      worker_id: event.worker_id ?? null,
      source: event.source,
      kind: event.kind,
      ts: event.ts,
      meta: meta ?? null,
    };
  }

  recordBatch(events: DispatchEventInput[]): void {
    if (events.length === 0) return;
    // Subscribers cannot retract events when a later insert rolls back the batch.
    const tx = this.db.transaction((batch: DispatchEventInput[]) =>
      batch.map((event) => this.insert(event)),
    );
    const stored = tx(events);
    for (const event of stored) this.bus?.publish(event);
  }

  listByHandoff(handoff_id: string): DispatchEventRow[] {
    return this.db
      .query("SELECT * FROM dispatch_events WHERE handoff_id = ? ORDER BY ts ASC, id ASC")
      .all(handoff_id) as DispatchEventRow[];
  }

  /** Newest row of one kind for a handoff, or null. Uses the handoff+kind index. */
  latestByKind(handoff_id: string, kind: DispatchEventKind): DispatchEventRow | null {
    return this.db
      .query<DispatchEventRow, [string, string]>(
        `SELECT * FROM dispatch_events WHERE handoff_id = ? AND kind = ?
           ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .get(handoff_id, kind);
  }
}
