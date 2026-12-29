import type { ExpiringCredit } from "@penumbra/api-contract";
import type { Services } from "@penumbra/core";

import {
  conversationWithholdsCredit,
  handoffWithholdsCredit,
  resolveExpiringCredit,
  taskWithholdsCredit,
} from "@penumbra/core/expiring-credit";

import { ambientHandoffIdFromRequest } from "./isolation-requirement.js";

/**
 * A caller's `expiring_credit: "withhold"` on a chain start or an orchestrate
 * task filing. The chain's role routes then rank as with prefer_expiring_credit
 * off, and every later hop keeps the withhold: it is stored on each row and
 * inherited from the parent handoff, from any earlier hop of the conversation,
 * from the parent task, and from the ambient dispatch the caller runs inside.
 * Nothing a child sends can clear it; the field has no other value.
 */
export const CALLER_WITHHELD_CREDIT_REASON = "caller withheld: project policy";

type WithholdDb = Pick<Services, "db">;

function ambientWithholds(req: Request, services: WithholdDb): boolean {
  const handoffId = ambientHandoffIdFromRequest(req);
  return handoffId !== undefined && handoffWithholdsCredit(services.db, handoffId);
}

/**
 * The raw start body with the ambient dispatch's withhold raised onto it. A
 * body that already names a value is left for the schema to accept or refuse.
 */
export function raiseExpiringCreditForStarter(
  raw: unknown,
  req: Request,
  services: WithholdDb,
): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  if (Object.hasOwn(raw, "expiring_credit")) return raw;
  return ambientWithholds(req, services) ? { ...raw, expiring_credit: "withhold" } : raw;
}

/** What a new handoff stores: supplied, or inherited from its lineage or the ambient dispatch. */
export function resolveHandoffExpiringCredit(
  services: WithholdDb,
  hop: { parent_handoff_id?: string | null; conversation_id?: string | null },
  supplied: ExpiringCredit | null | undefined,
  req?: Request,
): ExpiringCredit | null {
  const parent = hop.parent_handoff_id ?? null;
  const conversation = hop.conversation_id ?? null;
  return resolveExpiringCredit(
    supplied,
    () => req !== undefined && ambientWithholds(req, services),
    () => parent !== null && handoffWithholdsCredit(services.db, parent),
    () => conversation !== null && conversationWithholdsCredit(services.db, conversation),
  );
}

/** What a new task stores: supplied, or inherited from its parent task or the ambient dispatch. */
export function resolveTaskExpiringCredit(
  services: WithholdDb,
  parentTaskId: string | null | undefined,
  supplied: ExpiringCredit | null | undefined,
  req: Request,
): ExpiringCredit | null {
  return resolveExpiringCredit(
    supplied,
    () => ambientWithholds(req, services),
    () => typeof parentTaskId === "string" && taskWithholdsCredit(services.db, parentTaskId),
  );
}

/** The routing hint for a resolved withhold; undefined leaves the route unchanged. */
export function withheldCreditReason(
  expiringCredit: ExpiringCredit | null | undefined,
): string | undefined {
  return expiringCredit === "withhold" ? CALLER_WITHHELD_CREDIT_REASON : undefined;
}

/** The chain start an orchestrate task issues carries the task's withhold. */
export function taskExpiringCreditField(
  db: Services["db"],
  taskId: string,
): { expiring_credit?: ExpiringCredit } {
  return taskWithholdsCredit(db, taskId) ? { expiring_credit: "withhold" } : {};
}
