import type { Services } from "@penumbra/core";

import { type Attribution, AttributionIdSchema } from "@penumbra/api-contract";
import {
  inheritHandoffAttribution,
  inheritTaskAttribution,
  parseAttributionField,
  parseStoredAttribution,
  readAttributionField,
  readHandoffAttributions,
  readTaskAttribution,
  readTaskAttributions,
  withoutAttributionField,
} from "@penumbra/core/attribution";
import { withoutStartKeyColumns } from "@penumbra/core/idempotency";
import { z } from "zod";

import { getPrincipal } from "../auth.js";
import { json } from "./_helpers.js";
import {
  attachContinuation,
  attachContinuationToRow,
  type WithContinuation,
} from "./conversation-continuation.js";
import {
  attachInferenceScope,
  attachInferenceScopeToRow,
  type InferenceScopeFields,
} from "./inference-scope.js";
import { attachIsolationContext, attachIsolationContextToRow } from "./isolation-requirement.js";

/**
 * #714 caller attribution on the start routes. Penumbra validates the envelope's
 * shape and size, stores it, copies it down a chain and back out on reads; it
 * never reads it for authorization, scheduling or routing.
 *
 * Writes are gated by PENUMBRA_START_ATTRIBUTION (services.settings
 * .startAttribution): off, the request field is dropped unread and nothing new
 * is stored or inherited. Reads and list filters reflect whatever is stored.
 */
// `settings` is optional so a hand-built service bag without it reads as the
// default (off), like a daemon started without the flag.
type AttributionServices = Pick<Services, "db"> & {
  readonly settings?: { readonly startAttribution?: boolean };
};

function attributionEnabled(services: AttributionServices): boolean {
  return services.settings?.startAttribution === true;
}

export type StartAttributionResult =
  | { ok: true; attribution: Attribution | null }
  | { ok: false; response: Response };

export interface AttributionListFilter {
  session?: string;
  run?: string;
}

function invalidAttribution(issues: { path: string[]; message: string }[]): Response {
  return json(
    {
      error: {
        code: "invalid_attribution",
        message: "attribution failed envelope validation",
        field_errors: issues,
      },
    },
    400,
  );
}

/**
 * The caller-supplied envelope a start route may store. Only the shared-token
 * principal may set one; a worker-token (or unauthenticated in-process) caller's
 * field is ignored like an unknown key, and so is any caller's while the flag is off.
 */
export function readStartAttribution(
  req: Request,
  body: unknown,
  services: AttributionServices,
): StartAttributionResult {
  if (!attributionEnabled(services)) return { ok: true, attribution: null };
  if (getPrincipal(req)?.kind !== "shared") return { ok: true, attribution: null };
  const parsed = parseAttributionField(readAttributionField(body));
  if (!parsed.ok) return { ok: false, response: invalidAttribution(parsed.issues) };
  return { ok: true, attribution: parsed.attribution ?? null };
}

/** The body with its `attribution` replaced by the accepted one (or removed). */
export function withAcceptedAttribution<T>(body: T, attribution: Attribution | null): T {
  const stripped = withoutAttributionField(body);
  if (attribution === null || typeof stripped !== "object" || stripped === null) return stripped;
  return { ...stripped, attribution };
}

/** What a new handoff stores: inherited down the chain, else the supplied root envelope. */
export function resolveHandoffAttribution(
  services: AttributionServices,
  hop: { parent_handoff_id: string | null; conversation_id: string },
  supplied: Attribution | null | undefined,
): Attribution | null {
  if (!attributionEnabled(services)) return null;
  return inheritHandoffAttribution(services.db, hop, supplied ?? null);
}

/** The lineage a chain-start row inherits along. */
export function chainHop(
  input: { parent_handoff_id?: string | null | undefined },
  conversation_id: string,
): { parent_handoff_id: string | null; conversation_id: string } {
  return { parent_handoff_id: input.parent_handoff_id ?? null, conversation_id };
}

/** What a new task stores: its parent task's with `task` cleared, else the supplied one. */
export function resolveTaskAttribution(
  services: AttributionServices,
  parentTaskId: string | null | undefined,
  supplied: Attribution | null | undefined,
): Attribution | null {
  if (!attributionEnabled(services)) return null;
  return inheritTaskAttribution(services.db, parentTaskId ?? null, supplied ?? null);
}

type WithAttribution<T> = T & { attribution?: Attribution };
type RawAttributionColumns = {
  attribution_json?: unknown;
  attribution_session?: unknown;
  attribution_run?: unknown;
  workspace_context_json?: unknown;
};

function presentRow<T extends object>(
  row: T,
  attribution: Attribution | null | undefined,
): WithAttribution<T> {
  // #715: the Idempotency-Key columns stay internal too, and so does the raw
  // schema-51 workspace context until it is presented as `workspace_context`.
  const {
    attribution_json: _json,
    attribution_session: _session,
    attribution_run: _run,
    workspace_context_json: _workspaceContext,
    ...rest
  } = withoutStartKeyColumns(row) as T & RawAttributionColumns;
  const presented =
    attribution === null || attribution === undefined ? rest : { ...rest, attribution };
  return presented as WithAttribution<T>;
}

/**
 * Handoff rows leave the daemon with the stored envelope as `attribution`
 * (absent when none) and without the raw attribution_* columns.
 */
export function presentHandoffAttribution<T extends { handoff_id: string }>(
  services: Pick<Services, "db">,
  rows: readonly T[],
): WithAttribution<T>[] {
  const missing = rows
    .filter((row) => !Object.hasOwn(row, "attribution_json"))
    .map((row) => row.handoff_id);
  const fetched = missing.length === 0 ? null : readHandoffAttributions(services.db, missing);
  return rows.map((row) => {
    const stored = Object.hasOwn(row, "attribution_json")
      ? parseStoredAttribution((row as { attribution_json?: string | null }).attribution_json)
      : fetched?.get(row.handoff_id);
    return presentRow(row, stored);
  });
}

export function presentHandoffAttributionRow<T extends { handoff_id: string }>(
  services: Pick<Services, "db">,
  row: T,
): WithAttribution<T> {
  return presentHandoffAttribution(services, [row])[0] ?? presentRow(row, null);
}

export function presentTaskAttribution<T extends { id: string }>(
  services: Pick<Services, "db">,
  rows: readonly T[],
): WithAttribution<T>[] {
  const stored = readTaskAttributions(
    services.db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => presentRow(row, stored.get(row.id)));
}

/**
 * `?attribution.session=` / `?attribution.run=` for a list route's own strict
 * query schema, so a malformed id fails in that route's usual error shape.
 */
export const attributionListQueryShape = {
  "attribution.session": AttributionIdSchema.optional(),
  "attribution.run": AttributionIdSchema.optional(),
};

type AttributionListQuery = {
  "attribution.session"?: string | undefined;
  "attribution.run"?: string | undefined;
};

export function attributionListQueryValues(url: URL): AttributionListQuery {
  return {
    "attribution.session": url.searchParams.get("attribution.session") ?? undefined,
    "attribution.run": url.searchParams.get("attribution.run") ?? undefined,
  };
}

function attributionListFilterOf(query: AttributionListQuery): AttributionListFilter {
  const session = query["attribution.session"];
  const run = query["attribution.run"];
  return {
    ...(session === undefined ? {} : { session }),
    ...(run === undefined ? {} : { run }),
  };
}

/** A parsed list query split into the route's own fields and the attribution filter. */
export function splitAttributionListQuery<T extends AttributionListQuery>(
  query: T,
): { rest: Omit<T, keyof AttributionListQuery>; filter: AttributionListFilter } {
  const { "attribution.session": _session, "attribution.run": _run, ...rest } = query;
  return { rest, filter: attributionListFilterOf(query) };
}

const AttributionListQuerySchema = z.object(attributionListQueryShape);

/** GET /handoffs: a malformed id is a 400 in the handoff routes' validation_error shape. */
export function readAttributionListFilter(
  url: URL,
): { ok: true; filter: AttributionListFilter } | { ok: false; response: Response } {
  const parsed = AttributionListQuerySchema.safeParse(attributionListQueryValues(url));
  if (parsed.success) return { ok: true, filter: attributionListFilterOf(parsed.data) };
  return {
    ok: false,
    response: json(
      {
        error: {
          code: "validation_error",
          message: "query failed schema validation",
          field_errors: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String),
            message: issue.message,
          })),
        },
      },
      400,
    ),
  };
}

/** The TaskWriter / ChainReader list options for a parsed filter. */
export function attributionListFilterFields(filter: AttributionListFilter): {
  attribution_session?: string;
  attribution_run?: string;
} {
  return {
    ...(filter.session === undefined ? {} : { attribution_session: filter.session }),
    ...(filter.run === undefined ? {} : { attribution_run: filter.run }),
  };
}

export function hasAttributionFilter(filter: AttributionListFilter): boolean {
  return filter.session !== undefined || filter.run !== undefined;
}

/** In-memory filter for the unpaginated handoff lists. */
export function filterByAttribution<T extends { attribution?: Attribution }>(
  rows: readonly T[],
  filter: AttributionListFilter,
): T[] {
  if (!hasAttributionFilter(filter)) return [...rows];
  return rows.filter(
    (row) =>
      (filter.session === undefined || row.attribution?.session === filter.session) &&
      (filter.run === undefined || row.attribution?.run === filter.run),
  );
}

/**
 * A chain started for a board task (orchestrate path) carries the task's
 * envelope; persistChainStart still gates the write on the flag.
 */
export function taskAttributionField(
  db: Services["db"],
  taskId: string,
): { attribution?: Attribution } {
  const stored = readTaskAttribution(db, taskId);
  return stored === null ? {} : { attribution: stored };
}

/** The stored envelope for a start response, spread in only when one was stored. */
export function startResponseAttribution(
  services: Pick<Services, "db">,
  handoffId: string,
): { attribution?: Attribution } {
  const stored = readHandoffAttributions(services.db, [handoffId]).get(handoffId);
  return stored === undefined ? {} : { attribution: stored };
}

type IsolationRow = Parameters<typeof attachIsolationContextToRow>[1];

type PresentedRow<T extends IsolationRow> = WithAttribution<
  WithContinuation<ReturnType<typeof attachIsolationContextToRow<T>> & InferenceScopeFields>
>;

/**
 * Every handoff read surface (list, :id, latest, SSE) presents rows through
 * these: the #713 isolation fields and the inference scope, the follow-up turn's
 * continuation plan, then the #714 attribution, then the list's attribution filter.
 */
export function presentHandoffs<T extends IsolationRow>(
  services: Services,
  rows: readonly T[],
  filter: AttributionListFilter = {},
): PresentedRow<T>[] {
  return filterByAttribution(
    presentHandoffAttribution(
      services,
      attachContinuation(
        services,
        attachInferenceScope(services, attachIsolationContext(services, rows)),
      ),
    ),
    filter,
  );
}

export function presentHandoff<T extends IsolationRow>(
  services: Services,
  row: T,
): PresentedRow<T> {
  return presentHandoffAttributionRow(
    services,
    attachContinuationToRow(
      services,
      attachInferenceScopeToRow(services, attachIsolationContextToRow(services, row)),
    ),
  );
}
