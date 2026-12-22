import type { Services, TaskEvent } from "@penumbra/core";

import { TaskEventBus, TaskEventKindSchema } from "@penumbra/core";
import { z } from "zod";

import { json } from "./_helpers.js";
import { sseIteratorStream } from "./_sse.js";

interface TaskEventDbRow {
  id: number;
  task_id: string;
  at: number;
  kind: string;
  actor: string | null;
  payload_json: string | null;
}

const TaskEventsQuerySchema = z
  .object({
    since: z.coerce.number().int().nonnegative().optional(),
    after_id: z.coerce.number().int().nonnegative().optional(),
    agent: z.string().min(1).optional(),
  })
  .strict();
type TaskEventsQuery = z.infer<typeof TaskEventsQuerySchema>;

const REPLAY_LIMIT = 200;

function invalidInput(details: unknown): Response {
  return json({ error: "invalid_input", details }, 400);
}

function parseKindFilter(raw: string | null): Set<string> | Response | null {
  if (!raw) return null;
  const parsed = z
    .array(TaskEventKindSchema)
    .min(1)
    .safeParse(
      raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    );
  if (!parsed.success) return invalidInput(parsed.error.issues);
  return new Set(parsed.data);
}

function hydrateTaskEvent(row: TaskEventDbRow): TaskEvent {
  return {
    id: row.id,
    task_id: row.task_id,
    at: row.at,
    kind: TaskEventKindSchema.parse(row.kind),
    actor: row.actor,
    payload: row.payload_json ? (JSON.parse(row.payload_json) as Record<string, unknown>) : null,
  };
}

// The filters run in SQL so the LIMIT counts matching rows only: filtering
// after the LIMIT dropped matches that sat behind 200 unrelated rows (#717).
function replayTaskEvents(
  services: Services,
  query: TaskEventsQuery,
  kindFilter: Set<string> | null,
): TaskEvent[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (query.since !== undefined) {
    where.push("at >= ?");
    params.push(query.since);
  }
  if (query.after_id !== undefined) {
    where.push("id > ?");
    params.push(query.after_id);
  }
  if (query.agent) {
    where.push("actor = ?");
    params.push(query.agent);
  }
  if (kindFilter) {
    where.push(`kind IN (${[...kindFilter].map(() => "?").join(", ")})`);
    params.push(...kindFilter);
  }
  // An id cursor replays in id order, so the last frame's id is a gap-free
  // resume point.
  const order = query.after_id === undefined ? "at ASC, id ASC" : "id ASC";
  return services.db
    .query<TaskEventDbRow, (string | number)[]>(
      `SELECT id, task_id, at, kind, actor, payload_json
       FROM task_events
       WHERE ${where.join(" AND ")}
       ORDER BY ${order}
       LIMIT ${String(REPLAY_LIMIT)}`,
    )
    .all(...params)
    .map(hydrateTaskEvent);
}

function formatFrame(event: TaskEvent): string {
  const idField = event.id === undefined ? "" : `id: ${String(event.id)}\n`;
  return `${idField}data: ${JSON.stringify(event)}\n\n`;
}

export function tasksEventsRoute(req: Request, services: Services, bus: TaskEventBus): Response {
  const url = new URL(req.url);
  const query = TaskEventsQuerySchema.safeParse({
    since: url.searchParams.get("since") ?? undefined,
    after_id: url.searchParams.get("after_id") ?? undefined,
    agent: url.searchParams.get("agent") ?? undefined,
  });
  if (!query.success) return invalidInput(query.error.issues);

  const kindFilter = parseKindFilter(url.searchParams.get("kind"));
  if (kindFilter instanceof Response) return kindFilter;

  const predicate = (event: TaskEvent): boolean => {
    if (kindFilter && !kindFilter.has(event.kind)) return false;
    if (query.data.agent && event.actor !== query.data.agent) return false;
    return true;
  };

  const replays = query.data.since !== undefined || query.data.after_id !== undefined;
  return sseIteratorStream({
    subscribe: () => bus.subscribe(predicate),
    replay: replays
      ? (): TaskEvent[] => replayTaskEvents(services, query.data, kindFilter)
      : undefined,
    format: formatFrame,
  });
}
