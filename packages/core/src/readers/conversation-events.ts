import type { ConversationEvent, ConversationEventsResponse } from "@penumbra/api-contract";
import type { Database } from "bun:sqlite";

/**
 * Resumable read over a conversation's durable transcript (`t0_events` rows
 * whose session_id is the conversation id). The cursor is the table rowid:
 * insertion order, not the worker-supplied `ts`, so a late row with an older
 * `ts` is still delivered after the cursor. t0_events is not AUTOINCREMENT: a
 * new row gets max(rowid)+1, so a delivered cursor stays unique only while the
 * table's newest row is never deleted. `penumbra import` lands rows with an
 * old ingest_ts at the top of the table, so while this flag is on the t0
 * retention worker holds back the newest row instead of pruning it.
 *
 * No dedicated index: the page and oldest-retained reads walk every entry of
 * the conversation in t0_by_session_type_ts (session_id, event_type, ts) as a
 * covering index, and the page then sorts the matches by rowid. Their cost is
 * linear in the conversation's size, not the table's, even for a page near
 * the tail. The live tail walks the rowid b-tree forward from a high-water
 * mark instead.
 */

const CURSOR_PATTERN = /^\d{20}$/;
const CURSOR_DIGITS = 20;

const COLUMNS = `t.rowid AS rowid, t.event_id, t.event_type, t.ts, t.ingest_ts, t.source,
  t.source_detail, t.payload_json`;

export function conversationEventsPageSql(withTypes: boolean): string {
  const typeFilter = withTypes ? "AND event_type IN (SELECT value FROM json_each(?3))" : "";
  const limit = withTypes ? "?4" : "?3";
  return `
    SELECT ${COLUMNS}
    FROM (
      SELECT rowid AS r FROM t0_events
      WHERE session_id = ?1 AND rowid > ?2 ${typeFilter}
      ORDER BY rowid
      LIMIT ${limit}
    ) AS page
    JOIN t0_events AS t ON t.rowid = page.r
    ORDER BY page.r
  `;
}

export function conversationEventsTailSql(withTypes: boolean): string {
  const typeFilter = withTypes ? "AND t.event_type IN (SELECT value FROM json_each(?3))" : "";
  const limit = withTypes ? "?4" : "?3";
  return `
    SELECT ${COLUMNS}
    FROM t0_events AS t NOT INDEXED
    WHERE t.rowid > ?1 AND t.session_id = ?2 ${typeFilter}
    ORDER BY t.rowid
    LIMIT ${limit}
  `;
}

export const CONVERSATION_EVENTS_OLDEST_SQL = `
  SELECT min(rowid) AS r FROM t0_events WHERE session_id = ?1
`;

export const CONVERSATION_EVENTS_MAX_ROWID_SQL = `SELECT max(rowid) AS r FROM t0_events`;

interface EventRow {
  rowid: number;
  event_id: string;
  event_type: string;
  ts: string;
  ingest_ts: string;
  source: string;
  source_detail: string | null;
  payload_json: string;
}

export interface ConversationEventsReadOpts {
  /** Exclusive rowid lower bound; 0 or absent reads from the first retained row. */
  after?: number;
  limit: number;
  types?: readonly string[];
}

export interface ConversationEventsBatch {
  events: ConversationEvent[];
  lastRowid: number | null;
  hasMore: boolean;
}

export function encodeConversationEventCursor(rowid: number): string {
  return String(rowid).padStart(CURSOR_DIGITS, "0");
}

/** The rowid a cursor names, or null when it is malformed or beyond a safe integer. */
export function decodeConversationEventCursor(cursor: string): number | null {
  if (!CURSOR_PATTERN.test(cursor)) return null;
  const rowid = Number(cursor);
  return Number.isSafeInteger(rowid) ? rowid : null;
}

function parsePayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson) as unknown;
  } catch {
    return null;
  }
}

function handoffIdOf(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const value = (payload as { handoff_id?: unknown }).handoff_id;
  return typeof value === "string" ? value : null;
}

function toEvent(row: EventRow): ConversationEvent {
  const payload = parsePayload(row.payload_json);
  return {
    cursor: encodeConversationEventCursor(row.rowid),
    event_id: row.event_id,
    event_type: row.event_type,
    ts: row.ts,
    ingest_ts: row.ingest_ts,
    handoff_id: handoffIdOf(payload),
    source: row.source,
    source_detail: row.source_detail,
    payload,
  };
}

function runBatch(
  db: Database,
  sql: string,
  leading: readonly [string | number, string | number],
  opts: ConversationEventsReadOpts,
): ConversationEventsBatch {
  const limit = Math.max(1, Math.floor(opts.limit));
  const params: (string | number)[] = [...leading];
  if (opts.types !== undefined && opts.types.length > 0) params.push(JSON.stringify(opts.types));
  params.push(limit + 1);
  const rows = db.query<EventRow, (string | number)[]>(sql).all(...params);
  const page = rows.slice(0, limit);
  return {
    events: page.map(toEvent),
    lastRowid: page.at(-1)?.rowid ?? null,
    hasMore: rows.length > limit,
  };
}

function hasTypes(opts: ConversationEventsReadOpts): boolean {
  return opts.types !== undefined && opts.types.length > 0;
}

/** Rows of the conversation after `opts.after`, through the session index. */
export function readConversationEventsAfter(
  db: Database,
  conversationId: string,
  opts: ConversationEventsReadOpts,
): ConversationEventsBatch {
  return runBatch(
    db,
    conversationEventsPageSql(hasTypes(opts)),
    [conversationId, opts.after ?? 0],
    opts,
  );
}

/**
 * Rows of the conversation after `opts.after`, walking the rowid b-tree. Cheap
 * only when `after` is near the table's newest row, as in a live tail.
 */
export function readConversationEventsTail(
  db: Database,
  conversationId: string,
  opts: ConversationEventsReadOpts,
): ConversationEventsBatch {
  return runBatch(
    db,
    conversationEventsTailSql(hasTypes(opts)),
    [opts.after ?? 0, conversationId],
    opts,
  );
}

export function readOldestRetainedRowid(db: Database, conversationId: string): number | null {
  return (
    db.query<{ r: number | null }, [string]>(CONVERSATION_EVENTS_OLDEST_SQL).get(conversationId)
      ?.r ?? null
  );
}

/** The newest rowid in the whole table, or 0 when it is empty. */
export function readMaxEventRowid(db: Database): number {
  return db.query<{ r: number | null }, []>(CONVERSATION_EVENTS_MAX_ROWID_SQL).get()?.r ?? 0;
}

/**
 * True when `after` precedes every retained row of the conversation, so rows
 * the caller never received may have been pruned. An absent or zero cursor
 * means "from the start" and never reports a gap.
 */
export function isCursorBeforeRetention(after: number | undefined, oldest: number | null): boolean {
  if (after === undefined || after <= 0) return false;
  return oldest === null || after < oldest;
}

/** One page of the conversation's transcript, read in a single snapshot. */
export function getEventsAfter(
  db: Database,
  conversationId: string,
  opts: ConversationEventsReadOpts,
): ConversationEventsResponse {
  return db.transaction((): ConversationEventsResponse => {
    const oldest = readOldestRetainedRowid(db, conversationId);
    const batch = readConversationEventsAfter(db, conversationId, opts);
    const after = opts.after !== undefined && opts.after > 0 ? opts.after : null;
    const nextRowid = batch.lastRowid ?? after;
    const page: ConversationEventsResponse = {
      events: batch.events,
      next_cursor: nextRowid === null ? null : encodeConversationEventCursor(nextRowid),
      has_more: batch.hasMore,
      oldest_retained_cursor: oldest === null ? null : encodeConversationEventCursor(oldest),
    };
    if (isCursorBeforeRetention(opts.after, oldest)) page.gap = true;
    return page;
  })();
}

export interface ConversationEventFeedStep {
  events: ConversationEvent[];
  /** Set when the position precedes retention: the oldest retained rowid, or null for none. */
  resync?: { oldest: number | null };
}

export interface ConversationEventFeedOpts {
  after?: number;
  batchSize: number;
  types?: readonly string[];
}

/**
 * A live position in one conversation. It pages through the session index
 * until caught up, then tails the rowid b-tree from a high-water mark: every
 * row at or below it has been considered, so an idle poll is one max(rowid)
 * seek and a busy one walks only the rows inserted since the last poll. The
 * mark spans the whole table, so it relies on max(rowid) never going down
 * (see the retention note above).
 */
export class ConversationEventFeed {
  private cursor: number;
  private watermark = 0;
  private catchingUp = true;

  constructor(
    private readonly db: Database,
    private readonly conversationId: string,
    private readonly opts: ConversationEventFeedOpts,
  ) {
    this.cursor = opts.after ?? 0;
  }

  get highWaterMark(): number {
    return this.watermark;
  }

  next(): ConversationEventFeedStep {
    return this.catchingUp ? this.catchUp() : this.tail();
  }

  private catchUp(): ConversationEventFeedStep {
    const { oldest, batch, max } = this.db.transaction(() => ({
      oldest: readOldestRetainedRowid(this.db, this.conversationId),
      batch: readConversationEventsAfter(this.db, this.conversationId, this.readOpts(this.cursor)),
      max: readMaxEventRowid(this.db),
    }))();
    const resync = isCursorBeforeRetention(this.cursor, oldest);
    this.advance(batch);
    if (!batch.hasMore) {
      this.catchingUp = false;
      this.watermark = Math.max(max, this.cursor);
    }
    return resync ? { events: batch.events, resync: { oldest } } : { events: batch.events };
  }

  private tail(): ConversationEventFeedStep {
    const max = readMaxEventRowid(this.db);
    if (max <= this.watermark) return { events: [] };
    const from = Math.max(this.watermark, this.cursor);
    const batch = readConversationEventsTail(this.db, this.conversationId, this.readOpts(from));
    this.advance(batch);
    this.watermark = batch.hasMore ? (batch.lastRowid ?? from) : Math.max(max, this.cursor);
    return { events: batch.events };
  }

  private readOpts(after: number): ConversationEventsReadOpts {
    return { after, limit: this.opts.batchSize, types: this.opts.types };
  }

  private advance(batch: ConversationEventsBatch): void {
    if (batch.lastRowid !== null) this.cursor = batch.lastRowid;
  }
}
