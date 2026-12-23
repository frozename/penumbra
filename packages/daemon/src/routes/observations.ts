import type { IsolationRequirement } from "@penumbra/api-contract";

import {
  LONG_LIVED_TICK_STATUS_EVENT_TYPE,
  normalize,
  parseTaskDraftLifecyclePayload,
  type Services,
  type T0EventInput,
  T0EventInputSchema,
  TASK_DRAFT_LIFECYCLE_EVENT_TYPES,
  type TaskDraftLifecycleEventType,
  TaskDraftPayloadSchema,
} from "@penumbra/core";
import { canonicalizeTaskDraftId } from "@penumbra/core/schemas/task-draft";
import { ZodError } from "zod";

import { json } from "./_helpers.js";
import {
  ambientStarterRequirement,
  DRAFT_REQUIREMENT_ID_PREFIX,
  isolationRequirementOf,
  recordIsolationRequirement,
  recordSessionContentProvenance,
} from "./isolation-requirement.js";
export async function observationsRoute(req: Request, services: Services): Promise<Response> {
  const raw = await safeJson(req);
  if (raw === null) {
    return json(
      { error: { code: "invalid_json", message: "request body was not valid JSON" } },
      400,
    );
  }
  const parsed = T0EventInputSchema.safeParse(raw);
  if (!parsed.success) {
    return json(
      {
        error: {
          code: "validation_error",
          message: "body failed schema validation",
          field_errors: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })),
        },
      },
      400,
    );
  }
  const rewritten = rewriteOrValidateObservation(parsed.data);
  if (!rewritten.ok) {
    return json(
      {
        error: {
          code: "validation_error",
          message: "task draft payload failed schema validation",
          field_errors: rewritten.error.issues.map((i) => ({
            path: ["payload_json", ...i.path],
            message: i.message,
          })),
        },
      },
      400,
    );
  }
  const ctx = {
    userId: services.machineId.get(),
    machineId: services.machineId.get(),
    now: services.clock,
    uuid: services.uuid,
    redactor: services.redactor,
  };
  const event = normalize({ ...rewritten.data, ingest_ts: undefined }, ctx);
  // #713 r15: resolve the caller's ambient once per write — it drives both
  // the task-draft stamping below and the session content provenance record.
  const ambient = ambientStarterRequirement(req, services);
  const draftHandling = taskDraftAmbientHandling(event, ambient, services);
  if (draftHandling.kind === "refuse") return draftHandling.response;
  try {
    // #713 r16: the t0 write and its stamps commit together. A stamp that
    // fails rolls the event back and fails the request, so planted content
    // can never persist without its provenance.
    const eventId = services.db.transaction((): string => {
      const written = services.t0Writer.write(event);
      if (draftHandling.kind === "stamp") {
        recordIsolationRequirement(
          services,
          DRAFT_REQUIREMENT_ID_PREFIX + draftHandling.draftId,
          "t1_required",
          services.clock().toISOString(),
        );
      }
      maybeRecordSessionProvenance(event, ambient, services);
      return written;
    })();
    return json({ event_id: eventId });
  } catch (err) {
    if (isSqliteError(err)) {
      if (isSqliteBusy(err)) {
        return json(
          {
            error: {
              code: "sqlite_busy",
              message: "t0_events write contended; retry shortly",
            },
          },
          503,
        );
      }
      return json(
        {
          error: {
            code: "sqlite_write_failed",
            message: err.message,
          },
        },
        500,
      );
    }
    throw err;
  }
}

// #713 r15: record content provenance for the session so the
// session-summarize filer stamps drafts with where the content came from,
// not with whoever triggered the summary. Session ownership is not
// enforceable at this boundary (see SESSION_REQUIREMENT_ID_PREFIX), so
// the record is what makes a planted write fail closed — it escalates the
// victim session's drafts to t1_required instead of refusing the write.
function maybeRecordSessionProvenance(
  event: T0EventInput,
  ambient: IsolationRequirement | null,
  services: Services,
): void {
  if (ambient === "t1_required" && event.session_id) {
    recordSessionContentProvenance(services, event.session_id, services.clock().toISOString());
  }
}

/**
 * #713 r8: the draft-side requirement inheritance was dead in production —
 * nothing recorded a requirement on a draft id, so a task_draft born inside a
 * t1_required dispatch promoted by a header-less caller became an
 * unconstrained task. Record the ambient requirement at the draft-write
 * boundary; the merge is raise-only, so it never lowers.
 *
 * #713 r9: the stamp goes under the "draft:" namespace and only the write
 * that CREATES the draft may carry it — a caller re-posting an existing
 * draft id, or choosing a draft id that collides with a victim handoff, must
 * not be able to mint or raise requirements. The stamp itself is recorded
 * only after the t0 write succeeds.
 *
 * #713 r10: create-only stamping alone left a takeover hole: listPending
 * returns the LATEST task_draft payload per draft id, so a t1_required
 * caller re-posting an existing pending draft replaced its prompt while the
 * draft:<id> stamp was skipped, and a header-less refiner promotion then
 * filed an unconstrained orchestrate task running the t1 agent's prompt.
 * The fix refuses the overwrite instead of stamping it: refusing fails
 * closed against both the prompt-content takeover and the promotion
 * bypass, while stamp-on-overwrite would still let a constrained caller
 * rewrite what an unconstrained refiner later reads and files.
 */
type TaskDraftAmbientHandling =
  | { kind: "no_stamp" }
  | { kind: "stamp"; draftId: string }
  | { kind: "refuse"; response: Response };

function taskDraftAmbientHandling(
  event: T0EventInput,
  ambient: IsolationRequirement | null,
  services: Services,
): TaskDraftAmbientHandling {
  if (event.event_type !== "task_draft") return { kind: "no_stamp" };
  const payload = TaskDraftPayloadSchema.safeParse(event.payload_json);
  if (!payload.success) return { kind: "no_stamp" };
  if (ambient !== "t1_required") return { kind: "no_stamp" };
  const draftId = payload.data.draft_id;
  if (services.taskDraftReader.getPromotionInfo(draftId).exists) {
    // #713 r11 nit: a draft whose <draft:> stamp is already t1_required
    // cannot escape t1 through a promotion no matter what prompt it carries
    // (taskFileRequirement merges the stamp strongest-wins), so a t1 ambient
    // overwriting it is safe and allowed; every other existing draft stays
    // refused.
    const stamped = isolationRequirementOf(services, DRAFT_REQUIREMENT_ID_PREFIX + draftId);
    if (stamped !== "t1_required") {
      return {
        kind: "refuse",
        response: json(
          {
            error: {
              code: "isolation_required",
              message:
                "a t1_required ambient caller cannot overwrite an existing task draft; re-posting an already-filed draft id would replace its prompt without carrying the draft's requirement",
            },
          },
          409,
        ),
      };
    }
  }
  return { kind: "stamp", draftId };
}

function isTaskDraftLifecycleEventType(
  eventType: string,
): eventType is TaskDraftLifecycleEventType {
  return (TASK_DRAFT_LIFECYCLE_EVENT_TYPES as readonly string[]).includes(eventType);
}

function isLongLivedTickStatusPayload(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  return typeof record.tick_id === "string" && typeof record.status === "string";
}

function rewriteOrValidateObservation(
  event: T0EventInput,
): { ok: true; data: T0EventInput } | { ok: false; error: ZodError } {
  if (!isTaskDraftLifecycleEventType(event.event_type)) {
    return { ok: true, data: event };
  }
  if (isLongLivedTickStatusPayload(event.payload_json)) {
    return {
      ok: true,
      data: {
        ...event,
        event_type: LONG_LIVED_TICK_STATUS_EVENT_TYPE,
      },
    };
  }
  try {
    parseTaskDraftLifecyclePayload(event.event_type, event.payload_json);
    return { ok: true, data: canonicalizeTaskDraftIdPayload(event) };
  } catch (error) {
    if (error instanceof ZodError) return { ok: false, error };
    throw error;
  }
}

/**
 * #713 r11: z.uuid() accepts uppercase, but every draft lookup compares
 * json_extract(...) case-sensitively, so an uppercase variant of a pending
 * draft id used to skip the existence check and the <draft:> stamp alike.
 * Canonicalize the ids in the payload before the t0 write so every caller —
 * not just t1 ambients — stores the one canonical form.
 */
function canonicalizeTaskDraftIdPayload(event: T0EventInput): T0EventInput {
  const payload = event.payload_json;
  const draftId = payload["draft_id"];
  const parentId = payload["parent_draft_id"];
  let changed = false;
  const next: Record<string, unknown> = { ...payload };
  if (typeof draftId === "string") {
    const canonical = canonicalizeTaskDraftId(draftId);
    if (canonical !== draftId) {
      next["draft_id"] = canonical;
      changed = true;
    }
  }
  if (typeof parentId === "string") {
    const canonical = canonicalizeTaskDraftId(parentId);
    if (canonical !== parentId) {
      next["parent_draft_id"] = canonical;
      changed = true;
    }
  }
  return changed ? { ...event, payload_json: next } : event;
}

async function safeJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

function isSqliteError(err: unknown): err is Error & { code?: string } {
  return err instanceof Error && err.name === "SQLiteError";
}

function isSqliteBusy(err: Error & { code?: string }): boolean {
  if (err.code === "SQLITE_BUSY" || err.code === "SQLITE_LOCKED") return true;
  const msg = err.message.toLowerCase();
  return msg.includes("database is locked") || msg.includes("database is busy");
}
