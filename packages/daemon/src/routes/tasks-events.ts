import type { Services, TaskEvent } from "@penumbra/core";

import { TaskEventBus, TaskEventKindSchema } from "@penumbra/core";
import { z } from "zod";

import { json } from "./_helpers.js";
import { sseIteratorStream } from "./_sse.js";

interface TaskEventDbRow {
  task_id: string;
  at: number;
  kind: string;
  actor: string | null;
  payload_json: string | null;
}

const TaskEventsQuerySchema = z
  .object({
    since: z.coerce.number().int().nonnegative().optional(),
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
  if (query.agent) {
    where.push("actor = ?");
    params.push(query.agent);
  }
  if (kindFilter) {
    where.push(`kind IN (${[...kindFilter].map(() => "?").join(", ")})`);
    params.push(...kindFilter);
  }
  return services.db
    .query<TaskEventDbRow, (string | number)[]>(
      `SELECT task_id, at, kind, actor, payload_json
       FROM task_events
       WHERE ${where.join(" AND ")}
       ORDER BY at ASC, id ASC
       LIMIT ${String(REPLAY_LIMIT)}`,
    )
    .all(...params)
    .map(hydrateTaskEvent);
}

export function tasksEventsRoute(req: Request, services: Services, bus: TaskEventBus): Response {
  const url = new URL(req.url);
  const query = TaskEventsQuerySchema.safeParse({
    since: url.searchParams.get("since") ?? undefined,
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

  return sseIteratorStream({
    subscribe: () => bus.subscribe(predicate),
    replay:
      query.data.since === undefined
        ? undefined
        : (): TaskEvent[] => replayTaskEvents(services, query.data, kindFilter),
  });
}
