import {
  type Services,
  type TaskInclude,
  TaskKindSchema,
  TaskStatusSchema,
  type TaskWriter,
} from "@penumbra/core";
import { z } from "zod";

import { json } from "./_helpers.js";
import {
  attributionListFilterFields,
  attributionListQueryShape,
  attributionListQueryValues,
  presentTaskAttribution,
  splitAttributionListQuery,
} from "./start-attribution.js";
import { invalidInput, mapTaskError } from "./tasks-errors.js";

// GET /tasks and GET /tasks/:id. #714: rows carry the stored caller
// attribution, and the list filters on ?attribution.session= / ?attribution.run=.
const TaskIncludeSchema = z.enum(["lease", "events", "descendants"]);

const ListTasksQuerySchema = z
  .object({
    status: TaskStatusSchema.optional(),
    kind: TaskKindSchema.optional(),
    eligible_for: z.string().min(1).optional(),
    parent_task_id: z.string().min(1).optional(),
    origin: z.string().min(1).optional(),
    limit: z.coerce.number().int().positive().max(500).optional(),
    offset: z.coerce.number().int().nonnegative().optional(),
    ...attributionListQueryShape,
  })
  .strict();

function parseIncludeParam(url: URL): TaskInclude[] | Response {
  const includeParam = url.searchParams.get("include");
  if (!includeParam) return [];
  const items = includeParam
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const parsed = z.array(TaskIncludeSchema).safeParse(items);
  if (!parsed.success) {
    return invalidInput(parsed.error.issues);
  }
  return [...new Set(parsed.data)];
}

export function tasksListRoute(
  req: Request,
  writer: TaskWriter,
  services?: Pick<Services, "db">,
): Response {
  const url = new URL(req.url);
  const parsed = ListTasksQuerySchema.safeParse({
    status: url.searchParams.get("status") ?? undefined,
    kind: url.searchParams.get("kind") ?? undefined,
    eligible_for: url.searchParams.get("eligible_for") ?? undefined,
    parent_task_id: url.searchParams.get("parent_task_id") ?? undefined,
    origin: url.searchParams.get("origin") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    offset: url.searchParams.get("offset") ?? undefined,
    ...attributionListQueryValues(url),
  });
  if (!parsed.success) return invalidInput(parsed.error.issues);
  const { rest, filter } = splitAttributionListQuery(parsed.data);

  try {
    const tasks = writer.list({ ...rest, ...attributionListFilterFields(filter) });
    return json({
      tasks: services === undefined ? tasks : presentTaskAttribution(services, tasks),
    });
  } catch (err) {
    return mapTaskError(err);
  }
}

export function tasksGetRoute(
  req: Request,
  task_id: string,
  writer: TaskWriter,
  services?: Pick<Services, "db">,
): Response {
  const url = new URL(req.url);
  const include = parseIncludeParam(url);
  if (include instanceof Response) return include;

  try {
    const task = writer.get(task_id, include.length > 0 ? { include } : undefined);
    return json(services === undefined ? task : presentTaskAttribution(services, [task])[0]);
  } catch (err) {
    return mapTaskError(err);
  }
}
