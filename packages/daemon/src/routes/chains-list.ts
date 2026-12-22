import { HandoffStatusSchema, type Services } from "@penumbra/core";
import { z } from "zod";

import { json } from "./_helpers.js";
import {
  attributionListFilterFields,
  attributionListQueryShape,
  attributionListQueryValues,
  splitAttributionListQuery,
} from "./start-attribution.js";

const ChainsListQuerySchema = z
  .object({
    status: HandoffStatusSchema.optional(),
    project_id: z.string().min(1).optional(),
    limit: z.coerce.number().int().positive().max(500).optional(),
    offset: z.coerce.number().int().nonnegative().optional(),
    // #714: chains whose handoffs carry the caller's session or run.
    ...attributionListQueryShape,
  })
  .strict();

export function chainsListRoute(req: Request, services: Services): Response {
  const url = new URL(req.url);
  const parsed = ChainsListQuerySchema.safeParse({
    status: url.searchParams.get("status") ?? undefined,
    project_id: url.searchParams.get("project_id") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    offset: url.searchParams.get("offset") ?? undefined,
    ...attributionListQueryValues(url),
  });
  if (!parsed.success) {
    return json(
      {
        error: {
          code: "invalid_input",
          details: parsed.error.issues,
        },
      },
      400,
    );
  }
  const { rest, filter } = splitAttributionListQuery(parsed.data);
  const limit = rest.limit ?? 100;
  const offset = rest.offset ?? 0;
  const chains = services.chainReader.listChains({
    status: rest.status,
    project_id: rest.project_id,
    ...attributionListFilterFields(filter),
    limit,
    offset,
  });
  return json({ chains, limit, offset });
}
