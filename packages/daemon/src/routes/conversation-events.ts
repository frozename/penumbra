import type { Services } from "@penumbra/core";
import type { ZodError } from "zod";

import {
  CONVERSATION_EVENTS_DEFAULT_LIMIT,
  ConversationEventsQuerySchema,
  ConversationEventsStreamQuerySchema,
} from "@penumbra/api-contract";
import { isConversationEventsEnabled } from "@penumbra/config";
import {
  ConversationEventFeed,
  type ConversationEventFeedStep,
  decodeConversationEventCursor,
  encodeConversationEventCursor,
  getEventsAfter,
} from "@penumbra/core/readers/conversation-events";

import { json } from "./_helpers.js";
import { SSE_HEADERS } from "./_sse.js";

const MAX_TYPES = 64;
const DEFAULT_POLL_MS = 1000;
const DEFAULT_KEEPALIVE_MS = 15_000;

export interface ConversationEventsRouteOpts {
  env?: NodeJS.ProcessEnv;
}

export interface ConversationEventsStreamOpts extends ConversationEventsRouteOpts {
  /** How often an idle stream checks for new rows. */
  pollMs?: number;
  keepaliveMs?: number;
  batchSize?: number;
}

interface Rejected {
  ok: false;
  response: Response;
}
type Parsed<T> = { ok: true; value: T } | Rejected;

/**
 * The PENUMBRA_CONVERSATION_EVENTS flag. A malformed value reads as off: the
 * daemon's boot-time env parse rejects it, so this only guards a caller whose
 * environment was never validated.
 */
export function conversationEventsEnabled(env?: NodeJS.ProcessEnv): boolean {
  try {
    return isConversationEventsEnabled(env);
  } catch {
    return false;
  }
}

function notFound(): Response {
  return new Response("not found", { status: 404 });
}

function badRequest(message: string): Response {
  return json({ error: { code: "validation_error", message } }, 400);
}

function invalid(message: string): Rejected {
  return { ok: false, response: badRequest(message) };
}

function issuesMessage(error: ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
    .join("; ");
}

function decodeConversationId(raw: string): Parsed<string> {
  try {
    const id = decodeURIComponent(raw);
    return id.length > 0 ? { ok: true, value: id } : invalid("conversation id is empty");
  } catch {
    return invalid("conversation id is not valid percent-encoding");
  }
}

function parseTypes(raw: string | undefined): Parsed<string[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const types = [
    ...new Set(
      raw
        .split(",")
        .map((type) => type.trim())
        .filter((type) => type.length > 0),
    ),
  ];
  if (types.length > MAX_TYPES) {
    return invalid(`types lists more than ${String(MAX_TYPES)} event types`);
  }
  return { ok: true, value: types.length > 0 ? types : undefined };
}

function parseCursor(raw: string | undefined, name: string): Parsed<number | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  const rowid = decodeConversationEventCursor(raw);
  return rowid === null
    ? invalid(`${name} is not a conversation event cursor`)
    : { ok: true, value: rowid };
}

function queryOf(req: Request): Record<string, string> {
  return Object.fromEntries(new URL(req.url).searchParams);
}

/**
 * GET /conversations/:id/events — one page of the conversation's durable
 * transcript after `after`. An unknown conversation is an empty page.
 */
export function conversationEventsRoute(
  req: Request,
  rawConversationId: string,
  services: Pick<Services, "db">,
  opts: ConversationEventsRouteOpts = {},
): Response {
  if (!conversationEventsEnabled(opts.env)) return notFound();
  const id = decodeConversationId(rawConversationId);
  if (!id.ok) return id.response;
  const query = ConversationEventsQuerySchema.safeParse(queryOf(req));
  if (!query.success) return badRequest(issuesMessage(query.error));
  const types = parseTypes(query.data.types);
  if (!types.ok) return types.response;
  const after = parseCursor(query.data.after, "after");
  if (!after.ok) return after.response;
  return json(
    getEventsAfter(services.db, id.value, {
      after: after.value,
      limit: query.data.limit,
      types: types.value,
    }),
  );
}

function sseEventName(eventType: string): string {
  const name = eventType.replaceAll(/[\r\n]/g, "");
  return name.length > 0 ? name : "message";
}

function formatStep(step: ConversationEventFeedStep): string {
  let out = "";
  if (step.resync) {
    out +=
      step.resync.oldest === null
        ? ": resync\n\n"
        : `: resync oldest=${encodeConversationEventCursor(step.resync.oldest)}\n\n`;
  }
  for (const event of step.events) {
    out += `id: ${event.cursor}\nevent: ${sseEventName(event.event_type)}\ndata: ${JSON.stringify(event)}\n\n`;
  }
  return out;
}

interface StreamDeps {
  feed: ConversationEventFeed;
  log: Services["log"];
  pollMs: number;
  keepaliveMs: number;
}

function createEventStream(deps: StreamDeps): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  let lastWriteAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;

  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, text: string): void => {
    controller.enqueue(encoder.encode(text));
    lastWriteAt = Date.now();
  };
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      wake = resolve;
      timer = setTimeout(resolve, ms);
    });
  const step = (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): ConversationEventFeedStep | null => {
    try {
      return deps.feed.next();
    } catch (err) {
      deps.log.warn({ err }, "conversation events stream: read failed; closing");
      closed = true;
      controller.close();
      return null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller): void {
      const first = step(controller);
      if (first === null) return;
      emit(controller, (first.resync ? "" : ": ok\n\n") + formatStep(first));
    },
    async pull(controller): Promise<void> {
      while (!closed) {
        const next = step(controller);
        if (next === null) return;
        if (next.events.length > 0 || next.resync) {
          emit(controller, formatStep(next));
          return;
        }
        if (Date.now() - lastWriteAt >= deps.keepaliveMs) {
          emit(controller, ": keepalive\n\n");
          return;
        }
        await sleep(deps.pollMs);
      }
    },
    cancel(): void {
      closed = true;
      clearTimeout(timer);
      wake?.();
    },
  });
}

function resumeCursor(req: Request, after: string | undefined): Parsed<number | undefined> {
  const header = req.headers.get("last-event-id")?.trim();
  return header !== undefined && header.length > 0
    ? parseCursor(header, "Last-Event-ID")
    : parseCursor(after, "after");
}

/**
 * GET /conversations/:id/events/stream — SSE over the same rows. Each frame's
 * `id:` is the cursor; `Last-Event-ID` (else `?after=`) resumes after that row.
 * A position older than retention is announced with `: resync oldest=<cursor>`
 * before the replay.
 */
export function conversationEventsStreamRoute(
  req: Request,
  rawConversationId: string,
  services: Pick<Services, "db" | "log">,
  opts: ConversationEventsStreamOpts = {},
): Response {
  if (!conversationEventsEnabled(opts.env)) return notFound();
  const id = decodeConversationId(rawConversationId);
  if (!id.ok) return id.response;
  const query = ConversationEventsStreamQuerySchema.safeParse(queryOf(req));
  if (!query.success) return badRequest(issuesMessage(query.error));
  const types = parseTypes(query.data.types);
  if (!types.ok) return types.response;
  const after = resumeCursor(req, query.data.after);
  if (!after.ok) return after.response;
  const feed = new ConversationEventFeed(services.db, id.value, {
    after: after.value,
    batchSize: opts.batchSize ?? CONVERSATION_EVENTS_DEFAULT_LIMIT,
    types: types.value,
  });
  const body = createEventStream({
    feed,
    log: services.log,
    pollMs: opts.pollMs ?? DEFAULT_POLL_MS,
    keepaliveMs: opts.keepaliveMs ?? DEFAULT_KEEPALIVE_MS,
  });
  return new Response(body, { status: 200, headers: SSE_HEADERS });
}
