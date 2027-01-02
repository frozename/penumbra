import {
  type Attribution,
  type WorkspaceContext,
  WorkspaceContextSchema,
} from "@penumbra/api-contract";

import { attributionColumns } from "../attribution/schema.js";

/** SQLite has no boolean: true is 1, false is 0, anything else is NULL. */
export function boolColumn(value: boolean | null | undefined): number | null {
  if (value === true) return 1;
  if (value === false) return 0;
  return null;
}

export function attributionValues(
  attribution: Attribution | null | undefined,
): [string | null, string | null, string | null] {
  const columns = attributionColumns(attribution);
  return [columns.attribution_json, columns.attribution_session, columns.attribution_run];
}

/**
 * workspace_context_json for a new row. The context is checked against the strict
 * schema first, so a malformed context fails the insert instead of reaching a worker.
 */
export function workspaceContextValue(context: WorkspaceContext | null | undefined): string | null {
  if (context === null || context === undefined) return null;
  return JSON.stringify(WorkspaceContextSchema.parse(context));
}
