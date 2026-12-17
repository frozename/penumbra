import type { DispatchEventKind, Services } from "@penumbra/core";

import {
  type IsolationRequirement,
  IsolationRequirementEventMetaSchema,
  IsolationRequirementSchema,
  type IsolationState,
  IsolationStateSchema,
  SandboxBlockedEventMetaSchema,
} from "@penumbra/api-contract";

import { getPrincipal } from "../auth.js";
import { json } from "./_helpers.js";

/**
 * #713: the isolation requirement and the isolation sub-state, both carried
 * entirely by the dispatch event stream.
 *
 * The requirement is dispatcher intent: follow-on hops and child tasks copy it
 * from the parent, and it can never be lowered (from a hop body, agent output,
 * or any principal) once the parent chain requires isolation. The handoffs
 * table has no column for it and gains no migration, so the creation-time
 * `dispatch.isolation_requirement` event is the carrier: it is written beside
 * the row, copied forward by each hop, and handed back to the claiming worker
 * on every row the daemon serves — the list route, the SSE stream, and
 * GET /handoffs/:id alike, through one shared helper (attachIsolationContext).
 */

export const ISOLATION_LOWERING_ERROR_CODE = "isolation_requirement_lowering";
export const ISOLATION_REQUIREMENT_EVENT_KIND = "dispatch.isolation_requirement" as const;

export interface IsolationRequirementResolution {
  requirement: IsolationRequirement | null;
  errorResponse: Response | null;
}

export function resolveIsolationRequirement(opts: {
  requested: IsolationRequirement | null | undefined;
  parentRequirement: IsolationRequirement | null;
  parentHandoffId?: string | null;
}): IsolationRequirementResolution {
  const parentRequirement = opts.parentRequirement;
  if (
    parentRequirement === "t1_required" &&
    opts.requested !== undefined &&
    opts.requested !== null &&
    opts.requested !== "t1_required"
  ) {
    return {
      requirement: null,
      errorResponse: json(
        {
          error: {
            code: ISOLATION_LOWERING_ERROR_CODE,
            message:
              "isolation_requirement cannot be lowered: the parent handoff requires t1_required isolation",
            parent_handoff_id: opts.parentHandoffId ?? null,
            parent_isolation_requirement: parentRequirement,
          },
        },
        400,
      ),
    };
  }
  return { requirement: opts.requested ?? parentRequirement ?? null, errorResponse: null };
}

function eventMeta(event: { meta_json: string | null } | null): Record<string, unknown> | null {
  const raw = event?.meta_json;
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const ISOLATION_LOOKUP_CHUNK_SIZE = 400;

function* handoffIdChunks(handoff_ids: readonly string[]): Generator<readonly string[]> {
  let rest = handoff_ids;
  while (rest.length > 0) {
    yield rest.slice(0, ISOLATION_LOOKUP_CHUNK_SIZE);
    rest = rest.slice(ISOLATION_LOOKUP_CHUNK_SIZE);
  }
}

/** The read surface the requirement lookups need: the event-stream database. */
export type IsolationDb = Pick<Services, "db">;

export type IsolationLineageDb = Pick<Services, "db" | "handoffReader">;

/**
 * Every event of `kind` per handoff, parsed and ordered newest-first — one
 * batched query per chunk of handoff ids, because the list and SSE surfaces
 * complete many rows at once and a per-row lookup would be an N+1 against
 * dispatch_events.
 */
function eventMetasByHandoff(
  services: IsolationDb,
  kind: DispatchEventKind,
  handoff_ids: readonly string[],
): Map<string, (Record<string, unknown> | null)[]> {
  const out = new Map<string, (Record<string, unknown> | null)[]>();
  for (const chunk of handoffIdChunks(handoff_ids)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = services.db
      .query<{ handoff_id: string; meta_json: string | null }, string[]>(
        `SELECT handoff_id, meta_json FROM dispatch_events
           WHERE handoff_id IN (${placeholders}) AND kind = ?
           ORDER BY handoff_id ASC, ts DESC, id DESC`,
      )
      .all(...chunk, kind);
    for (const row of rows) {
      const metas = out.get(row.handoff_id);
      if (metas) {
        metas.push(eventMeta(row));
      } else {
        out.set(row.handoff_id, [eventMeta(row)]);
      }
    }
  }
  return out;
}

/** The requirement recorded for a handoff at creation time, or null. */
export function isolationRequirementOf(
  services: IsolationDb,
  handoff_id: string,
): IsolationRequirement | null {
  return isolationRequirementsFor(services, [handoff_id]).get(handoff_id) ?? null;
}

/**
 * Batch form of isolationRequirementOf: the recorded requirement per handoff
 * id. #713: the strongest recorded value wins, never the newest-by-client-ts.
 * The daemon writes the requirement once, at creation, and never lowers it,
 * and the POST route refuses the kind from every principal — so any second
 * event can only be a lowering attempt, and a client-supplied ts must not be
 * able to reorder or dilute the resolved value.
 */
export function isolationRequirementsFor(
  services: IsolationDb,
  handoff_ids: readonly string[],
): Map<string, IsolationRequirement> {
  const out = new Map<string, IsolationRequirement>();
  for (const [handoff_id, metas] of eventMetasByHandoff(
    services,
    ISOLATION_REQUIREMENT_EVENT_KIND,
    handoff_ids,
  )) {
    let strongest: IsolationRequirement | undefined;
    for (const meta of metas) {
      const parsed = IsolationRequirementEventMetaSchema.safeParse(meta);
      if (!parsed.success) continue;
      if (parsed.data.requirement === "t1_required") {
        strongest = "t1_required";
        break;
      }
      strongest ??= parsed.data.requirement;
    }
    if (strongest !== undefined) out.set(handoff_id, strongest);
  }
  return out;
}

/** Records a handoff's isolation requirement beside its row. No-op when unset. */
export function recordIsolationRequirement(
  services: Pick<Services, "dispatchEventLog">,
  handoff_id: string,
  requirement: IsolationRequirement | null,
  ts: string,
): void {
  if (requirement === null) return;
  services.dispatchEventLog.record({
    handoff_id,
    source: "daemon",
    kind: ISOLATION_REQUIREMENT_EVENT_KIND,
    ts,
    meta: { requirement },
  });
}

/**
 * #713: the requirement a worker principal must carry into a chain it starts
 * itself. The no-lowering rule can only compare against a parent, so a root
 * start would let a constrained dispatch's worker open an unconstrained sibling
 * chain. A worker instead inherits the strictest requirement among the handoffs
 * it currently holds.
 *
 * #713 r15: "holds" extends past the dispatched state. Completing, failing or
 * expiring a t1 dispatch must not shed the requirement while the same worker
 * credential lives on: the executed work's instructions are already in the
 * tree, and the worker could immediately open an unconstrained sibling chain
 * carrying them. Orphan-exhausted rows clear worker_id by design
 * (requeueOrphanedDispatch / failOrphanedDispatchExhausted): the system has
 * already declared that worker gone and the restart flow re-issues the
 * dispatches, so they drop out of the hold.
 *
 * #713 r16: the post-resolution hold is a trade-off. While it lasts, every
 * other dispatch the same worker credential serves is treated as t1 too
 * (host-exec routes return 409, chains and hops it starts are raised), which
 * breaks the side-by-side pattern for a worker in steady use. A 24h window
 * did that for a whole day, so the window is now the daemon setting
 * workerHeldCooldownMinutes (PENUMBRA_WORKER_HELD_COOLDOWN_MINUTES, default
 * 15) measured on services.clock(). Fail-closed parts are unchanged:
 * dispatched rows always hold, whatever the window, and a terminal row with
 * no resolved_at holds indefinitely.
 */
export const DEFAULT_WORKER_HELD_COOLDOWN_MINUTES = 15;

/** The read surface workerHeldRequirement needs: db, plus the clock and settings when present. */
export type WorkerHoldDb = IsolationDb & Partial<Pick<Services, "clock" | "settings">>;

export function workerHeldCooldownMs(services: WorkerHoldDb): number {
  const minutes =
    services.settings?.workerHeldCooldownMinutes ?? DEFAULT_WORKER_HELD_COOLDOWN_MINUTES;
  return minutes * 60 * 1000;
}

export function workerHeldRequirement(
  services: WorkerHoldDb,
  worker_id: string,
): IsolationRequirement | null {
  const nowMs = services.clock === undefined ? Date.now() : services.clock().getTime();
  const cooldownCutoff = new Date(nowMs - workerHeldCooldownMs(services)).toISOString();
  const rows = services.db
    .query<{ handoff_id: string }, [string, string]>(
      `SELECT handoff_id FROM handoffs
        WHERE worker_id = ?
          AND (status = 'dispatched'
            OR (status IN ('completed', 'failed', 'expired')
              AND (resolved_at IS NULL OR resolved_at >= ?)))`,
    )
    .all(worker_id, cooldownCutoff);
  let held: IsolationRequirement | null = null;
  for (const row of rows) {
    const requirement = isolationRequirementOf(services, row.handoff_id);
    if (requirement === null) continue;
    if (requirement === "t1_required") return requirement;
    held = requirement;
  }
  return held;
}

/**
 * #713 r9: draft requirements live under their own namespace so a caller
 * cannot pick a draft id that collides with a handoff or task id and stamp a
 * requirement onto it. Only the write that creates the draft records under
 * this key (see observations.ts).
 */
export const DRAFT_REQUIREMENT_ID_PREFIX = "draft:";

/**
 * #713 r15: content provenance for observation sessions. Every t0 event
 * written under a t1 ambient records against its session_id under the
 * "session:" namespace, and the session-summarize filer merges the strongest
 * recorded value onto the drafts it files. That keys a draft's requirement to
 * where its content came from rather than to whoever triggered the summary: a
 * constrained caller planting text into a session it does not own escalates
 * that session's drafts to t1_required instead of letting them flow into an
 * unconstrained orchestrate task.
 *
 * The complementary refuse-the-write fix direction is undeterminable at this
 * boundary: the daemon has no session-to-owner registry, and normalize()
 * rewrites user_id and machine_id to the local machine for every caller, so
 * no stored signal distinguishes a caller's own session from someone else's.
 * The provenance stamp is what makes the planted write harmless.
 */
export const SESSION_REQUIREMENT_ID_PREFIX = "session:";

export function recordSessionContentProvenance(
  services: Pick<Services, "dispatchEventLog" | "db">,
  sessionId: string,
  ts: string,
): void {
  // #713 r16: the stamp is retention-exempt, so a t1 caller looping writes
  // into one session must not grow dispatch_events without bound. The value
  // only ever escalates to t1_required, so once it is there a second stamp
  // adds nothing.
  if (sessionProvenanceRequirement(services, sessionId) === "t1_required") return;
  recordIsolationRequirement(
    services,
    SESSION_REQUIREMENT_ID_PREFIX + sessionId,
    "t1_required",
    ts,
  );
}

/** The provenance requirement recorded for a session, or null. */
export function sessionProvenanceRequirement(
  services: IsolationDb,
  sessionId: string,
): IsolationRequirement | null {
  return isolationRequirementOf(services, SESSION_REQUIREMENT_ID_PREFIX + sessionId);
}

function conversationHandoffIds(services: IsolationDb, conversationId: string): string[] {
  return services.db
    .query<{ handoff_id: string }, [string]>(
      `SELECT handoff_id FROM handoffs WHERE conversation_id = ?`,
    )
    .all(conversationId)
    .map((row) => row.handoff_id);
}

/**
 * #713 r16: the strongest requirement recorded on any handoff whose
 * conversation_id is `conversationId`. A chain's conversation id is also the
 * session id its t0 events land under (chain-start prompts, and the worker's
 * captured agent responses, which carry no ambient declaration), so this keys
 * a session's content to the dispatches that wrote into it even where no
 * provenance stamp was recorded.
 */
export function conversationHandoffsRequirement(
  services: IsolationDb,
  conversationId: string,
): IsolationRequirement | null {
  let strongest: IsolationRequirement | null = null;
  for (const requirement of isolationRequirementsFor(
    services,
    conversationHandoffIds(services, conversationId),
  ).values()) {
    strongest = strongestIsolationRequirement(strongest, requirement);
    if (strongest === "t1_required") break;
  }
  return strongest;
}

/**
 * #713 r16: what the session-summarize filer stamps on a session's drafts:
 * the session's provenance stamp merged strongest-wins with every handoff
 * that names the session as its conversation. The second half is defense in
 * depth for writers that record no stamp.
 */
export function sessionContentRequirement(
  services: IsolationDb,
  sessionId: string,
): IsolationRequirement | null {
  return strongestIsolationRequirement(
    sessionProvenanceRequirement(services, sessionId),
    conversationHandoffsRequirement(services, sessionId),
  );
}

/**
 * #713 r16: a t1 chain start may not join an existing conversation that holds
 * any handoff without t1_required. Joining would put the constrained caller's
 * prompt into an unconstrained chain's session, the same cross-strength
 * injection chain_send_message refuses. A fresh conversation id, or one whose
 * handoffs are all t1, is allowed.
 */
export function conversationJoinIsolationRefusal(
  services: IsolationDb,
  conversationId: string,
): Response | null {
  const ids = conversationHandoffIds(services, conversationId);
  if (ids.length === 0) return null;
  const requirements = isolationRequirementsFor(services, ids);
  if (ids.every((id) => requirements.get(id) === "t1_required")) return null;
  return json(
    {
      error: {
        code: "isolation_required",
        message:
          "a t1_required chain may not join a conversation that holds dispatches without t1 isolation",
        conversation_id: conversationId,
      },
    },
    409,
  );
}

/**
 * #713 r12: the event kind(s) the dispatch retention worker must never prune
 * — durable security state, not telemetry. Every requirement writer, drafts
 * included, records this one kind; the "draft:" namespace lives on the
 * handoff_id of the stamp, never on the kind. Adding a kind here must stay
 * safe: the retention worker builds its NOT IN placeholders from this array's
 * length.
 */
export const ISOLATION_REQUIREMENT_NON_PRUNED_KINDS: readonly string[] = [
  ISOLATION_REQUIREMENT_EVENT_KIND,
];

/**
 * #713: the requirement a task-file filing must record on its own id: the
 * starter's ambient requirement (declared handoff or worker-held) merged
 * strongest-wins with the source draft's recorded requirement, so a
 * refiner-promoted or unconstrained dispatch cannot file an unconstrained
 * orchestrate task that escapes the dispatch it came from.
 */
export function taskFileRequirement(
  req: Request,
  draftId: string | null,
  services: IsolationDb,
): IsolationRequirement | null {
  const ambient = ambientStarterRequirement(req, services);
  const draft =
    draftId === null
      ? null
      : isolationRequirementOf(services, DRAFT_REQUIREMENT_ID_PREFIX + draftId);
  return strongestIsolationRequirement(ambient, draft);
}

/** Ambient can only raise a resolved requirement: t1_required never lowers. */
export function raisedByAmbient(
  requirement: IsolationRequirement | null,
  ambient: IsolationRequirement | null,
): IsolationRequirement | null {
  return ambient === "t1_required" ? "t1_required" : requirement;
}

/** Strongest-wins merge of two resolved requirements: t1_required never lowers. */
export function strongestIsolationRequirement(
  a: IsolationRequirement | null,
  b: IsolationRequirement | null,
): IsolationRequirement | null {
  if (a === "t1_required" || b === "t1_required") return "t1_required";
  return a ?? b;
}

/**
 * #713: the header an MCP server running inside a dispatch declares its
 * ambient handoff in. The daemon authenticates that MCP with the shared
 * config token and has no other identity to inherit from, so the client
 * echoes PENUMBRA_HANDOFF_ID here and the daemon resolves the requirement
 * from the recorded dispatch event. Keep the literal in sync with
 * packages/mcp/src/ambient-handoff.ts.
 */
export const AMBIENT_HANDOFF_ID_HEADER = "x-penumbra-handoff-id";

/** The handoff the caller declared it runs inside, if any. */
export function ambientHandoffIdFromRequest(req: Request): string | undefined {
  const value = req.headers.get(AMBIENT_HANDOFF_ID_HEADER);
  if (typeof value !== "string" || value === "") return undefined;
  return value;
}

/**
 * #713 r10: true when `handoff_id` is a dispatch the worker principal
 * currently holds. Used by the self-approval guard so a worker's other
 * held dispatches count as its own lineage.
 */
export function workerHoldsHandoff(
  services: IsolationDb,
  worker_id: string,
  handoff_id: string,
): boolean {
  const row = services.db
    .query<
      { one: number },
      [string, string]
    >(`SELECT 1 AS one FROM handoffs WHERE worker_id = ? AND handoff_id = ? AND status = 'dispatched'`)
    .get(worker_id, handoff_id);
  return row !== null;
}

/** True when `id` appears anywhere in the parent_handoff_id chain of `start`. */
function isAncestorHandoff(services: IsolationLineageDb, id: string, start: string): boolean {
  const seen = new Set<string>();
  let cursor: string | null = start;
  while (cursor !== null && !seen.has(cursor)) {
    if (cursor === id) return true;
    seen.add(cursor);
    cursor = services.handoffReader.get(cursor)?.parent_handoff_id ?? null;
  }
  return false;
}

/**
 * The root of the parent_handoff_id chain: the last handoff whose parent is
 * null or missing. A cycle stops at the seen set and falls back to the start
 * id rather than looping forever.
 */
function chainRootHandoff(services: IsolationLineageDb, id: string): string {
  const seen = new Set<string>();
  let current = id;
  for (;;) {
    seen.add(current);
    const parent = services.handoffReader.get(current)?.parent_handoff_id ?? null;
    if (parent === null) return current;
    if (seen.has(parent)) return id;
    current = parent;
  }
}

/**
 * #713 r10: two handoff ids share a lineage when one is the other's ancestor
 * (or both are the same). chain_start gives each child a fresh conversation,
 * so a conversation-only self-approval check misses parent/child handoffs;
 * this walks the parent_handoff_id chain in both directions.
 *
 * #713 r11: siblings and cousins share the chain root even though neither is
 * an ancestor of the other, so the root comparison closes the self-approval
 * gap for handoffs in the same dispatch family.
 */
export function handoffsShareLineage(
  services: IsolationLineageDb,
  a: string,
  b: string | null,
): boolean {
  if (b === null) return false;
  if (a === b) return true;
  if (chainRootHandoff(services, a) === chainRootHandoff(services, b)) return true;
  return isAncestorHandoff(services, a, b) || isAncestorHandoff(services, b, a);
}

/**
 * #713: the strongest isolation requirement the starter itself is under:
 * what a worker principal already holds, merged strongest-wins with what the
 * caller's declared ambient handoff records. Every daemon path that starts a
 * chain on behalf of a caller — the workflow-run context, maestro sessions —
 * resolves this once and raises it onto each chain it starts, so a constrained
 * dispatch cannot spawn an unconstrained child through an indirect route the
 * way a root /chains/start cannot.
 */
export function ambientStarterRequirement(
  req: Request,
  services: WorkerHoldDb,
): IsolationRequirement | null {
  const principal = getPrincipal(req);
  const held =
    principal?.kind === "worker" ? workerHeldRequirement(services, principal.worker_id) : null;
  const handoffId = ambientHandoffIdFromRequest(req);
  const ambient = handoffId === undefined ? null : isolationRequirementOf(services, handoffId);
  if (held === "t1_required" || ambient === "t1_required") return "t1_required";
  return held ?? ambient;
}

/**
 * #713 must-block enforcement: a host process spawned on behalf of a
 * handoff (the shell session pool, `/bin/sh -c`) must never run when the
 * target handoff itself or the caller's ambient context records
 * t1_required — a sandbox refusal must never fall back to host execution
 * when isolation is required. Callers must invoke this BEFORE any
 * permission prompt or spawn so an auto-approving agent cannot wave the
 * refusal through.
 *
 * Known trade-off (#713 r10 review, documented, not fixed): the ambient
 * side of this check folds in workerHeldRequirement, so a remote worker
 * principal that holds ANY t1_required dispatch loses shell_run/fs_exec
 * for its other, unconstrained dispatches too — those calls return 409.
 * This fails closed and matches the strongest-wins rule used at
 * chain-start; local fleet MCP traffic is unaffected because it uses the
 * shared config token plus a per-dispatch non-t1 header. Narrowing to the
 * target handoff plus the declared header would only be safe if t1 and
 * unconstrained dispatches never run side by side under one worker.
 */
export function hostExecutionIsolationRefusal(
  req: Request,
  targetHandoffId: string,
  services: IsolationDb,
): Response | null {
  const target = isolationRequirementOf(services, targetHandoffId);
  const ambient = ambientStarterRequirement(req, services);
  if (target !== "t1_required" && ambient !== "t1_required") return null;
  return json(
    {
      error: {
        code: "isolation_required",
        message:
          "this request would run on the daemon host, but the dispatch requires t1 isolation; a sandbox refusal must never fall back to host execution",
      },
    },
    409,
  );
}

/**
 * #713 r15: dispatch_land is the MCP-reachable route by which a constrained
 * dispatch gets its branch merged into the shared checkout, where every later
 * unconstrained dispatch and local heavy command loads it — and force:true
 * skips every verdict gate. Any land initiated by a caller that is itself
 * under a t1 ambient is refused. Operators and the t0 maestro (no t1 ambient)
 * still land t1 branches on the constrained work's behalf, which is how t1
 * work is meant to reach main. The shared config token's ambient header is
 * voluntary by design, so this gate closes the MCP-mediated route, not a raw
 * token holder.
 */
export function dispatchLandIsolationRefusal(req: Request, services: IsolationDb): Response | null {
  if (ambientStarterRequirement(req, services) !== "t1_required") return null;
  return json(
    {
      error: {
        code: "isolation_required",
        message:
          "dispatch_land is refused from a t1_required ambient: a constrained dispatch cannot merge its branch into the shared checkout; an operator must land it",
      },
    },
    409,
  );
}

/**
 * #713 r16: routes that let a caller bind the dispatch graph to work of its
 * choosing are refused from a t1 ambient. A leaseless task completion accepts
 * any pending task and a caller-chosen chain_id, and maestro_session_start
 * then binds a session to that chain's handoff, so plan-runtime could take
 * the t1 caller's branch as the base for unconstrained downstream work.
 */
export function t1AmbientRouteRefusal(
  req: Request,
  services: WorkerHoldDb,
  route: string,
): Response | null {
  if (ambientStarterRequirement(req, services) !== "t1_required") return null;
  return json(
    {
      error: {
        code: "isolation_required",
        message: `${route} is refused from a t1_required ambient; an operator or an unconstrained caller must run it`,
      },
    },
    409,
  );
}

/**
 * The raw chain-start body form of the ambient raise, strongest-wins: an
 * ambient requirement is never weakened by an absent or weaker explicit field.
 * This subsumes the old root-only worker raise and covers parented starts too,
 * where the parent itself may record no requirement.
 */
export function raiseChainStartRequirementForStarter(
  raw: unknown,
  req: Request,
  services: IsolationDb,
): unknown {
  const ambient = ambientStarterRequirement(req, services);
  if (ambient === null || ambient === "none") return raw;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const input = raw as Record<string, unknown>;
  const parsed = IsolationRequirementSchema.safeParse(input["isolation_requirement"]);
  if (parsed.success && parsed.data === ambient) return raw;
  return { ...input, isolation_requirement: ambient };
}

/**
 * The typed-input form of the same raise, for the daemon-internal chain starts
 * (the workflow-run context and maestro sessions) that build a
 * ChainStartRequest before calling chainStartInternal.
 */
export function withAmbientIsolationRequirement<T extends object>(
  input: T & { isolation_requirement?: IsolationRequirement | null },
  ambient: IsolationRequirement | null,
): T {
  if (ambient === null || ambient === "none") return input;
  if (input.isolation_requirement === ambient) return input;
  return { ...input, isolation_requirement: ambient };
}

/**
 * The additive sub-state reported beside `status`: derived from the newest
 * `sandbox.blocked` event a worker posted for the handoff, so nothing stale
 * outlives the event stream and no column tracks it. A blocked command is not a
 * blocked dispatch — the agent carries on and the handoff can still complete —
 * so a dispatch that completed successfully reports no sub-state.
 */
export function isolationStateOf(
  services: Services,
  handoff_id: string,
  status: string,
): IsolationState | null {
  if (status === "completed") return null;
  return isolationStatesFor(services, [handoff_id]).get(handoff_id) ?? null;
}

/** Batch form of isolationStateOf, for rows whose status is not `completed`. */
export function isolationStatesFor(
  services: Services,
  handoff_ids: readonly string[],
): Map<string, IsolationState> {
  const out = new Map<string, IsolationState>();
  for (const [handoff_id, metas] of eventMetasByHandoff(services, "sandbox.blocked", handoff_ids)) {
    const [newest] = metas;
    const parsed = SandboxBlockedEventMetaSchema.safeParse(newest);
    if (!parsed.success) continue;
    const state = IsolationStateSchema.safeParse(parsed.data.state);
    if (state.success) out.set(handoff_id, state.data);
  }
  return out;
}

export interface IsolationContextRow {
  handoff_id: string;
  status?: string;
}

export interface IsolationContextFields {
  isolation_requirement?: IsolationRequirement;
  isolation_state?: IsolationState;
}

function withIsolationFields<T extends IsolationContextRow>(
  row: T,
  requirement: IsolationRequirement | undefined,
  state: IsolationState | undefined,
): T & IsolationContextFields {
  return {
    ...row,
    ...(requirement === undefined ? {} : { isolation_requirement: requirement }),
    ...(state === undefined ? {} : { isolation_state: state }),
  };
}

/**
 * #713: completes handoff rows with the two dispatch-event-derived isolation
 * fields before they leave the daemon. Workers dispatch from GET /handoffs and
 * the /handoffs/events stream — never from GET /handoffs/:id — so all three
 * surfaces share this one helper: a batched pair of event lookups per page,
 * never a per-row query. Fields are attached only when present, keeping the
 * lean row shape elsewhere; a completed dispatch reports no sub-state (see
 * isolationStateOf).
 */
export function attachIsolationContext<T extends IsolationContextRow>(
  services: Services,
  rows: readonly T[],
): (T & IsolationContextFields)[] {
  const ids = [...new Set(rows.map((row) => row.handoff_id))];
  const requirements = isolationRequirementsFor(services, ids);
  const states = isolationStatesFor(services, ids);
  return rows.map((row) =>
    withIsolationFields(
      row,
      requirements.get(row.handoff_id),
      row.status === "completed" ? undefined : states.get(row.handoff_id),
    ),
  );
}

/** Single-row form of attachIsolationContext, for GET /handoffs/:id and the SSE stream. */
export function attachIsolationContextToRow<T extends IsolationContextRow>(
  services: Services,
  row: T,
): T & IsolationContextFields {
  const requirement = isolationRequirementsFor(services, [row.handoff_id]).get(row.handoff_id);
  const state =
    row.status === "completed"
      ? undefined
      : isolationStatesFor(services, [row.handoff_id]).get(row.handoff_id);
  return withIsolationFields(row, requirement, state);
}

export function resolveIsolationRequirementForServices(
  input: { isolation_requirement?: IsolationRequirement | null; parent_handoff_id?: string | null },
  services: Services,
): IsolationRequirementResolution {
  const parentHandoffId =
    typeof input.parent_handoff_id === "string" && input.parent_handoff_id !== ""
      ? input.parent_handoff_id
      : null;
  return resolveIsolationRequirement({
    requested: input.isolation_requirement,
    parentRequirement:
      parentHandoffId === null ? null : isolationRequirementOf(services, parentHandoffId),
    parentHandoffId,
  });
}
