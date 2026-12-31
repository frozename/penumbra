import type { Services } from "@penumbra/core";

import {
  IDEMPOTENCY_KEY_HEADER,
  IdempotencyKeySchema,
  type StartIdempotencyMode,
} from "@penumbra/api-contract";
import { MaestroSessionWriter } from "@penumbra/core";
import {
  findStartKey,
  isStartKeyConflict,
  rebuildChainStartResponse,
  releaseTaskStartKey,
  type StartIdempotencyClaim,
  type StartKeyNamespace,
  startRequestHash,
  type StartRoute,
  type StoredStartKey,
  storeStartResponse,
} from "@penumbra/core/idempotency";

import { json } from "./_helpers.js";
import { continuationsFor, turnContinuation } from "./conversation-continuation.js";

/**
 * #715 Idempotency-Key on the start routes (PENUMBRA_START_IDEMPOTENCY).
 *
 * off: the header is ignored. on: the first request with a key runs and the
 * key is stored with the row it created; the same key with the same body
 * answers 200 with the original response plus `idempotent: true` and starts
 * nothing; the same key with a different body answers 409. A request a start
 * guard refuses stores nothing, so the key can be retried. shadow: the request
 * always runs; a first-use key is stored, and a reused one records what `on`
 * would have answered as a start.idempotency_shadow dispatch event.
 */
type IdempotencyServices = Pick<Services, "clock" | "db" | "dispatchEventLog" | "log"> & {
  readonly settings?: { readonly startIdempotency?: StartIdempotencyMode };
  readonly maestroSessions?: MaestroSessionWriter;
};

type ExecuteStart = (claim: StartIdempotencyClaim | null) => Promise<Response>;

type StoredDecision =
  | { decision: "replay"; body: Record<string, unknown> }
  | { decision: "reuse_conflict" }
  | { decision: "in_progress" };

const ROUTE_NAMESPACE: Record<StartRoute, StartKeyNamespace> = {
  "chains.start": "chain_start",
  "conversations.turns": "chain_start",
  "maestro.sessions.adhoc": "task_file",
  reviews: "chain_start",
  "tasks.file": "task_file",
};

const SHADOW_EVENT_KIND = "start.idempotency_shadow" as const;

function idempotencyMode(services: IdempotencyServices): StartIdempotencyMode {
  return services.settings?.startIdempotency ?? "off";
}

function errorResponse(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

function parseObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const decoded = JSON.parse(text) as unknown;
    return typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function taskReplayBody(db: Services["db"], taskId: string): Record<string, unknown> | null {
  const row = db
    .query<
      { gh_create_status: string | null; gh_create_error: string | null },
      [string]
    >("SELECT gh_create_status, gh_create_error FROM tasks WHERE id = ?")
    .get(taskId);
  if (row === null) return null;
  return row.gh_create_status === null
    ? { task_id: taskId }
    : {
        task_id: taskId,
        gh_create_status: row.gh_create_status,
        gh_create_error: row.gh_create_error,
      };
}

// The ad-hoc route answers once its chain is bound to the filed task; until
// then (a start that died between the two) there is nothing to replay.
function adhocReplayBody(
  services: IdempotencyServices,
  taskId: string,
): Record<string, unknown> | null {
  const sessions =
    services.maestroSessions ??
    new MaestroSessionWriter({ db: services.db, now: (): number => services.clock().getTime() });
  const session = sessions.get(taskId);
  if (session?.chain_handoff_id === null || session?.chain_handoff_id === undefined) return null;
  const chain = services.db
    .query<
      { conversation_id: string },
      [string]
    >("SELECT conversation_id FROM handoffs WHERE handoff_id = ?")
    .get(session.chain_handoff_id);
  if (chain === null) return null;
  return {
    status: "dispatched",
    agent_name: session.agent_id,
    chain_handoff_id: session.chain_handoff_id,
    conversation_id: chain.conversation_id,
    session,
  };
}

// A turn's continuation is rebuilt the way startTurn built it: the plan from
// the dispatch.continuation event written in the chain start transaction, the
// base from the handoff's branch_base. Retention never prunes that event, so
// the plan lasts as long as the key. A row whose event was pruned before that
// exemption answers without one rather than invent a plan; sendReplay logs it.
function withRebuiltContinuation(
  services: IdempotencyServices,
  handoffId: string,
  rebuilt: Record<string, unknown>,
): Record<string, unknown> {
  const plan = continuationsFor(services, [handoffId]).get(handoffId);
  const row = services.db
    .query<
      { branch_base: string | null },
      [string]
    >("SELECT branch_base FROM handoffs WHERE handoff_id = ?")
    .get(handoffId);
  if (plan === undefined || row === null) return rebuilt;
  return { ...rebuilt, continuation: turnContinuation(plan, row.branch_base) };
}

function chainStartReplayBody(
  services: IdempotencyServices,
  route: StartRoute,
  stored: Extract<StoredStartKey, { namespace: "chain_start" }>,
): Record<string, unknown> | null {
  const kept = parseObject(stored.response_json);
  if (kept !== null) return kept;
  const rebuilt = rebuildChainStartResponse(services.db, stored.id);
  if (rebuilt === null || route !== "conversations.turns") return rebuilt;
  return withRebuiltContinuation(services, stored.id, rebuilt);
}

function replayBody(
  services: IdempotencyServices,
  route: StartRoute,
  stored: StoredStartKey,
): Record<string, unknown> | null {
  if (stored.namespace === "chain_start") return chainStartReplayBody(services, route, stored);
  return route === "maestro.sessions.adhoc"
    ? adhocReplayBody(services, stored.id)
    : taskReplayBody(services.db, stored.id);
}

function decide(
  services: IdempotencyServices,
  route: StartRoute,
  claim: StartIdempotencyClaim,
  stored: StoredStartKey,
): StoredDecision {
  if (stored.request_hash !== claim.request_hash) return { decision: "reuse_conflict" };
  const body = replayBody(services, route, stored);
  return body === null ? { decision: "in_progress" } : { decision: "replay", body };
}

// Only a replay that is sent logs a missing continuation: shadow mode decides
// the same way to record what `on` would answer, then runs the request.
function sendReplay(
  services: IdempotencyServices,
  route: StartRoute,
  stored: StoredStartKey,
  body: Record<string, unknown>,
): Response {
  if (route === "conversations.turns" && body.continuation === undefined) {
    services.log.warn(
      { event: "start_idempotency.replay_without_continuation", handoff_id: stored.id },
      "a rebuilt turn replay has no continuation: the turn's dispatch.continuation event is gone",
    );
  }
  return json({ ...body, idempotent: true });
}

function answerStored(
  services: IdempotencyServices,
  route: StartRoute,
  claim: StartIdempotencyClaim,
  stored: StoredStartKey,
): Response {
  const outcome = decide(services, route, claim, stored);
  if (outcome.decision === "replay") return sendReplay(services, route, stored, outcome.body);
  if (outcome.decision === "reuse_conflict") {
    return errorResponse(
      409,
      "idempotency_key_reuse",
      "Idempotency-Key was used with a different request body.",
    );
  }
  return errorResponse(
    409,
    "idempotency_key_in_progress",
    "The request that first used this Idempotency-Key has not finished; retry later.",
  );
}

function recordShadowDecision(
  services: IdempotencyServices,
  route: StartRoute,
  claim: StartIdempotencyClaim,
  stored: StoredStartKey,
): void {
  services.dispatchEventLog.record({
    // A task_file key names a task; dispatch_events already carries task ids
    // in this column (the task isolation requirement).
    handoff_id: stored.id,
    source: "daemon",
    kind: SHADOW_EVENT_KIND,
    ts: services.clock().toISOString(),
    meta: {
      route,
      decision: decide(services, route, claim, stored).decision,
      original_kind: stored.namespace === "chain_start" ? "handoff" : "task",
    },
  });
}

async function keepChainStartResponse(
  services: IdempotencyServices,
  claim: StartIdempotencyClaim,
  response: Response,
): Promise<Response> {
  const text = await response.text();
  const body = parseObject(text);
  if (body !== null && typeof body.handoff_id === "string") {
    storeStartResponse(services.db, body.handoff_id, claim, body);
  }
  return new Response(text, { status: response.status, headers: response.headers });
}

async function runWithClaim(
  services: IdempotencyServices,
  route: StartRoute,
  claim: StartIdempotencyClaim,
  execute: ExecuteStart,
): Promise<Response> {
  let response: Response;
  try {
    response = await execute(claim);
  } catch (err) {
    // A concurrent duplicate that got past the lookup loses on the unique
    // index; it re-reads the winner's row and answers from it.
    if (!isStartKeyConflict(err)) throw err;
    const winner = findStartKey(services.db, ROUTE_NAMESPACE[route], claim.key);
    if (winner === null) throw err;
    return answerStored(services, route, claim, winner);
  }
  if (!response.ok) {
    // The ad-hoc route files its task before it starts the chain; a refused
    // chain start must not leave the key behind on that task.
    if (route === "maestro.sessions.adhoc") releaseTaskStartKey(services.db, claim);
    return response;
  }
  return ROUTE_NAMESPACE[route] === "chain_start"
    ? await keepChainStartResponse(services, claim, response)
    : response;
}

// One request per key at a time in this daemon: a duplicate waits for the
// first to finish, then answers from what it stored (or runs, when it stored
// nothing). The unique index still settles a race this queue cannot see.
const inFlight = new WeakMap<object, Map<string, Promise<void>>>();

export async function oneAtATime<T>(
  scope: object,
  slot: string,
  run: () => Promise<T>,
): Promise<T> {
  let slots = inFlight.get(scope);
  if (slots === undefined) {
    slots = new Map();
    inFlight.set(scope, slots);
  }
  const current = (slots.get(slot) ?? Promise.resolve()).then(run);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  slots.set(slot, settled);
  try {
    return await current;
  } finally {
    if (slots.get(slot) === settled) slots.delete(slot);
  }
}

async function answerKeyed(
  services: IdempotencyServices,
  mode: "on" | "shadow",
  route: StartRoute,
  claim: StartIdempotencyClaim,
  execute: ExecuteStart,
): Promise<Response> {
  const stored = findStartKey(services.db, ROUTE_NAMESPACE[route], claim.key);
  if (stored === null) return await runWithClaim(services, route, claim, execute);
  if (mode === "on") return answerStored(services, route, claim, stored);
  recordShadowDecision(services, route, claim, stored);
  return await execute(null);
}

/**
 * Runs a start route under its Idempotency-Key. `body` is the request body as
 * sent; `execute` runs the route and writes the claim (when given) with the
 * row it creates.
 */
export async function startIdempotently(
  req: Request,
  services: IdempotencyServices,
  route: StartRoute,
  body: unknown,
  execute: ExecuteStart,
): Promise<Response> {
  const mode = idempotencyMode(services);
  const header = req.headers.get(IDEMPOTENCY_KEY_HEADER);
  if (mode === "off" || header === null) return await execute(null);
  const key = IdempotencyKeySchema.safeParse(header);
  if (!key.success) {
    if (mode === "on") {
      return errorResponse(
        400,
        "invalid_idempotency_key",
        "Idempotency-Key must be 16 to 128 characters of A-Z, a-z, 0-9, underscore or hyphen.",
      );
    }
    services.log.warn(
      { event: SHADOW_EVENT_KIND, route, decision: "invalid_key" },
      "shadow: an invalid Idempotency-Key would have been refused with 400",
    );
    return await execute(null);
  }
  const claim = { key: key.data, request_hash: startRequestHash(route, body) };
  return await oneAtATime(services.db, `${ROUTE_NAMESPACE[route]}:${claim.key}`, () =>
    answerKeyed(services, mode, route, claim, execute),
  );
}
