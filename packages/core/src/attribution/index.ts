import type { Attribution } from "@penumbra/api-contract";
import type { Database } from "bun:sqlite";

export function inheritHandoffAttribution(
  _db: Database,
  _hop: { parent_handoff_id: string | null; conversation_id: string },
  _supplied: Attribution | null,
): Attribution | null {
  return null;
}

export function inheritTaskAttribution(
  _db: Database,
  _parentTaskId: string | null,
  _supplied: Attribution | null,
): Attribution | null {
  return null;
}

export function readHandoffAttribution(_db: Database, _handoffId: string): Attribution | null {
  return null;
}

export function readTaskAttribution(_db: Database, _taskId: string): Attribution | null {
  return null;
}
