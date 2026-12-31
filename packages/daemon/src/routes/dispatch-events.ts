import type {
  DispatchEvent,
  DispatchEventInput,
  DispatchEventKind,
  Services,
} from "@penumbra/core";

import {
  ARTIFACT_MANIFEST_EVENT_KIND,
  COMPLETION_EVIDENCE_EVENT,
  DispatchEventKindSchema,
  REVIEW_REQUEST_EVENT,
  REVIEW_TARGET_EVENT,
  SandboxLeaseAcquiredEventMetaSchema,
  SandboxLeaseReleasedEventMetaSchema,
} from "@penumbra/api-contract";
import { z } from "zod";

import { getPrincipal } from "../auth.js";
import { json } from "./_helpers.js";
import { sseIteratorStream } from "./_sse.js";
import { CONTINUATION_EVENT_KIND } from "./conversation-continuation.js";
import { INFERENCE_SCOPE_EVENT_KIND } from "./inference-scope.js";
import { ISOLATION_REQUIREMENT_EVENT_KIND } from "./isolation-requirement.js";

// Every DispatchEventKind the POST route accepts and records. DERIVED from the
// api-contract schema (the single source of truth), with an explicit heartbeat
// guard for older package-level imports. The previous copy was hand-maintained
// and omitted "acp.session.reuse" and "agent.heartbeat": because the batch schema
// below 400-rejects a whole batch on any unknown kind, every worker batch
// carrying those events was dropped at ingestion and never recorded. Adding a
// kind to the api-contract enum now auto-extends this list.
const KIND_VALUES = [
  ...DispatchEventKindSchema.options,
  "agent.heartbeat",
] as const satisfies readonly DispatchEventKind[];

// While PENUMBRA_ARTIFACT_MANIFEST is off, artifact.manifest is not a kind
// this route knows: a batch or filter naming it is rejected exactly as one
// naming any other unknown kind, with the same issues it drew before the kind
// existed.
const KIND_VALUES_WITHOUT_MANIFEST = KIND_VALUES.filter(
  (kind) => kind !== ARTIFACT_MANIFEST_EVENT_KIND,
) as unknown as typeof KIND_VALUES;

function knownKinds(services: Services): typeof KIND_VALUES {
  return services.settings.artifactManifest ? KIND_VALUES : KIND_VALUES_WITHOUT_MANIFEST;
}

// A lease event's payload is checked against its strict schema, so a batch can
// never store a lease identity with fields or values the contract does not name.
const LEASE_META_SCHEMAS: ReadonlyMap<string, z.ZodType> = new Map<string, z.ZodType>([
  ["sandbox.lease_acquired", SandboxLeaseAcquiredEventMetaSchema],
  ["sandbox.lease_released", SandboxLeaseReleasedEventMetaSchema],
]);

function batchSchemaFor(kinds: typeof KIND_VALUES): z.ZodType<{ events: DispatchEventInput[] }> {
  const event = z.object({
    handoff_id: z.string(),
    worker_id: z.string().nullish(),
    source: z.enum(["worker", "daemon"]),
    kind: z.enum(kinds),
    ts: z.string().min(1),
    meta: z.record(z.string(), z.unknown()).optional(),
  });
  return z.object({
    events: z
      .array(
        event.superRefine((evt, ctx) => {
          const schema = LEASE_META_SCHEMAS.get(evt.kind);
          if (schema === undefined || schema.safeParse(evt.meta).success) return;
          ctx.addIssue({ code: "custom", path: ["meta"], message: `invalid ${evt.kind} meta` });
        }),
      )
      .min(1)
      .max(50),
  });
}

const BATCH_SCHEMA = batchSchemaFor(KIND_VALUES);
const BATCH_SCHEMA_WITHOUT_MANIFEST = batchSchemaFor(KIND_VALUES_WITHOUT_MANIFEST);

// #713: the sandbox markers are the only channel by which a dispatch reports
// that required isolation could not be met, and they drive the sub-state the
// status route reports. Only the worker that holds the dispatch (or the daemon
// itself) may post them: a marker is checked against the handoff's own claim,
// not against a worker_id the caller picks.
const ISOLATION_EVENT_KINDS: ReadonlySet<DispatchEventKind> = new Set<DispatchEventKind>([
  "sandbox.refused",
  "sandbox.blocked",
  "sandbox.lease_acquired",
  "sandbox.lease_released",
]);

function isolationEventForbidden(): Response {
  return json(
    {
      error: {
        code: "isolation_event_forbidden",
        message: "sandbox events require the credential of the worker that holds the handoff",
      },
    },
    403,
  );
}

function isolationEventAuthError(
  events: DispatchEventInput[],
  req: Request,
  services: Services,
): Response | null {
  const principal = getPrincipal(req);
  for (const event of events) {
    if (!ISOLATION_EVENT_KINDS.has(event.kind)) continue;
    if (principal === null) return isolationEventForbidden();
    if (principal.kind === "shared") return null;
    if (services.handoffReader.get(event.handoff_id)?.worker_id === principal.worker_id) continue;
    return isolationEventForbidden();
  }
  return null;
}

interface DaemonOnlyRefusal {
  code: string;
  message: string;
}

// Kinds only the daemon writes, beside the row they describe — never through
// this route. Refuse them from every principal so no client can forge or
// reorder them. #713: the isolation requirement is dispatcher intent from the
// chain start/hop/child paths. Completion evidence is recorded by the
// completion route for the claimed attempt, and a review target by the
// post-implementation review admission that links the reviewer.
const DAEMON_ONLY_EVENT_KINDS: ReadonlyMap<DispatchEventKind, DaemonOnlyRefusal> = new Map([
  [
    ISOLATION_REQUIREMENT_EVENT_KIND,
    {
      code: "isolation_requirement_forbidden",
      message:
        "the dispatch.isolation_requirement event is written only by the daemon's chain start/hop/child paths",
    },
  ],
  [
    INFERENCE_SCOPE_EVENT_KIND,
    {
      code: "inference_scope_forbidden",
      message:
        "the dispatch.inference_scope event is written only by the daemon's start, hop, task and review paths",
    },
  ],
  [
    COMPLETION_EVIDENCE_EVENT,
    {
      code: "completion_evidence_forbidden",
      message:
        "the dispatch.completion_evidence event is written only by the daemon's completion route",
    },
  ],
  [
    REVIEW_TARGET_EVENT,
    {
      code: "review_target_forbidden",
      message:
        "the dispatch.review_target event is written only by the daemon's post-implementation review admission",
    },
  ],
  [
    ARTIFACT_MANIFEST_EVENT_KIND,
    {
      code: "artifact_manifest_forbidden",
      message: "the artifact.manifest event is written only by the daemon when it emits a manifest",
    },
  ],
  [
    REVIEW_REQUEST_EVENT,
    {
      code: "review_request_forbidden",
      message:
        "the dispatch.review_request event is written only by the daemon's on-demand review admission",
    },
  ],
]);

function daemonOnlyEventRefusal(events: DispatchEventInput[]): Response | null {
  for (const event of events) {
    const refusal = DAEMON_ONLY_EVENT_KINDS.get(event.kind);
    if (refusal !== undefined) return json({ error: refusal }, 403);
  }
  return null;
}

// The continuation plan is written only by the follow-up turn route, beside
// the row it creates.
function continuationEventForbidden(): Response {
  return json(
    {
      error: {
        code: "continuation_event_forbidden",
        message:
          "the dispatch.continuation event is written only by the daemon's follow-up turn route",
      },
    },
    403,
  );
}

// Defence in depth while follow-up turns are enabled: a worker credential may
// post acp.session.start only for a handoff it holds, under its own worker id.
// The guard that matters is on the read side (the plan counts only the holder's
// own event); these are refused one by one so the rest of the batch is kept.
function unboundSessionEventIndices(
  events: DispatchEventInput[],
  req: Request,
  services: Services,
): number[] {
  if (!services.settings.chainContinue) return [];
  const principal = getPrincipal(req);
  if (principal?.kind === "shared") return [];
  return events.flatMap((event, index) => {
    if (event.kind !== "acp.session.start") return [];
    const bound =
      principal !== null &&
      event.worker_id === principal.worker_id &&
      services.handoffReader.get(event.handoff_id)?.worker_id === principal.worker_id;
    return bound ? [] : [index];
  });
}

function recordPermitted(
  events: DispatchEventInput[],
  refused: number[],
  services: Services,
): Response {
  const kept = events.filter((_, index) => !refused.includes(index));
  if (kept.length > 0) services.dispatchEventLog.recordBatch(kept);
  services.log.warn(
    {
      event: "dispatch_events.session_start_refused",
      handoff_ids: [...new Set(refused.map((index) => events[index]?.handoff_id))],
      refused: refused.length,
    },
    "acp.session.start events refused: not posted by the worker that holds the handoff",
  );
  return json({
    recorded: kept.length,
    refused: refused.map((index) => ({ index, code: "session_event_forbidden" })),
  });
}

export async function dispatchEventsPostRoute(req: Request, services: Services): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const schema = services.settings.artifactManifest ? BATCH_SCHEMA : BATCH_SCHEMA_WITHOUT_MANIFEST;
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return json({ error: "invalid_payload", issues: parsed.error.issues }, 400);
  }

  const events = parsed.data.events;
  const daemonOnly = daemonOnlyEventRefusal(events);
  if (daemonOnly !== null) return daemonOnly;
  if (events.some((event) => event.kind === CONTINUATION_EVENT_KIND)) {
    return continuationEventForbidden();
  }
  const denied = isolationEventAuthError(events, req, services);
  if (denied !== null) return denied;
  const refused = unboundSessionEventIndices(events, req, services);
  if (refused.length > 0) return recordPermitted(events, refused, services);
  services.dispatchEventLog.recordBatch(events);
  return json({ recorded: events.length });
}

export function dispatchEventsGetRoute(req: Request, services: Services): Response {
  const url = new URL(req.url);
  const handoff_id = url.searchParams.get("handoff_id");
  if (!handoff_id) return json({ error: "missing_handoff_id" }, 400);

  const events = services.dispatchEventLog.listByHandoff(handoff_id).map((row) => ({
    id: row.id,
    handoff_id: row.handoff_id,
    worker_id: row.worker_id,
    source: row.source,
    kind: row.kind,
    ts: row.ts,
    meta: row.meta_json ? (JSON.parse(row.meta_json) as unknown) : null,
  }));
  return json({ events });
}

const StreamQuerySchema = z
  .object({
    since: z.coerce.number().int().nonnegative().optional(),
    after_id: z.coerce.number().int().nonnegative().optional(),
    handoff_id: z.string().min(1).optional(),
    source: z.enum(["worker", "daemon"]).optional(),
  })
  .strict();
type StreamQuery = z.infer<typeof StreamQuerySchema>;

const REPLAY_LIMIT = 200;

interface DispatchEventDbRow {
  id: number;
  handoff_id: string;
  worker_id: string | null;
  source: "worker" | "daemon";
  kind: string;
  ts: string;
  meta_json: string | null;
}

function parseStreamKindFilter(
  raw: string | null,
  kinds: typeof KIND_VALUES,
): Set<DispatchEventKind> | Response | null {
  if (!raw) return null;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) return null;
  const parsed = z.array(z.enum(kinds)).min(1).safeParse(items);
  if (!parsed.success) {
    return json({ error: "invalid_input", details: parsed.error.issues }, 400);
  }
  return new Set(parsed.data);
}

function hydrateRow(row: DispatchEventDbRow): DispatchEvent {
  return {
    id: row.id,
    handoff_id: row.handoff_id,
    worker_id: row.worker_id,
    source: row.source,
    kind: row.kind as DispatchEventKind,
    ts: row.ts,
    meta: row.meta_json ? (JSON.parse(row.meta_json) as Record<string, unknown>) : null,
  };
}

// The filters run in SQL so the LIMIT counts matching rows only: filtering
// after the LIMIT dropped matches that sat behind 200 unrelated rows (#717).
function replayDispatchEvents(
  services: Services,
  query: StreamQuery,
  kindFilter: Set<DispatchEventKind> | null,
): DispatchEvent[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (query.since !== undefined) {
    where.push("ts >= ?");
    params.push(new Date(query.since).toISOString());
  }
  if (query.after_id !== undefined) {
    where.push("id > ?");
    params.push(query.after_id);
  }
  if (query.handoff_id) {
    where.push("handoff_id = ?");
    params.push(query.handoff_id);
  }
  if (query.source) {
    where.push("source = ?");
    params.push(query.source);
  }
  if (kindFilter) {
    where.push(`kind IN (${[...kindFilter].map(() => "?").join(", ")})`);
    params.push(...kindFilter);
  }
  // An id cursor replays in id order, so the last frame's id is a gap-free
  // resume point; worker-supplied ts can run against insertion order.
  const order = query.after_id === undefined ? "ts ASC, id ASC" : "id ASC";
  return services.db
    .query<DispatchEventDbRow, (string | number)[]>(
      `SELECT id, handoff_id, worker_id, source, kind, ts, meta_json
       FROM dispatch_events
       WHERE ${where.join(" AND ")}
       ORDER BY ${order}
       LIMIT ${String(REPLAY_LIMIT)}`,
    )
    .all(...params)
    .map(hydrateRow);
}

function formatFrame(event: DispatchEvent): string {
  const idField = event.id === undefined ? "" : `id: ${String(event.id)}\n`;
  return `${idField}data: ${JSON.stringify(event)}\n\n`;
}

export function dispatchEventsStreamRoute(req: Request, services: Services): Response {
  const url = new URL(req.url);
  const query = StreamQuerySchema.safeParse({
    since: url.searchParams.get("since") ?? undefined,
    after_id: url.searchParams.get("after_id") ?? undefined,
    handoff_id: url.searchParams.get("handoff_id") ?? undefined,
    source: url.searchParams.get("source") ?? undefined,
  });
  if (!query.success) return json({ error: "invalid_input", details: query.error.issues }, 400);

  const kindFilter = parseStreamKindFilter(url.searchParams.get("kind"), knownKinds(services));
  if (kindFilter instanceof Response) return kindFilter;

  const predicate = (event: DispatchEvent): boolean => {
    if (query.data.handoff_id && event.handoff_id !== query.data.handoff_id) return false;
    if (query.data.source && event.source !== query.data.source) return false;
    if (kindFilter && !kindFilter.has(event.kind)) return false;
    return true;
  };

  const replays = query.data.since !== undefined || query.data.after_id !== undefined;
  return sseIteratorStream({
    subscribe: () => services.dispatchEvents.subscribe(predicate),
    replay: replays
      ? (): DispatchEvent[] => replayDispatchEvents(services, query.data, kindFilter)
      : undefined,
    format: formatFrame,
  });
}

export function dispatchEventsLastClaimRoute(req: Request, services: Services): Response {
  const row = services.db
    .query<
      { ts: string | null },
      []
    >("SELECT MAX(ts) AS ts FROM dispatch_events WHERE kind = 'claim'")
    .get();
  return json({ last_claim_at: row?.ts ?? null });
}
