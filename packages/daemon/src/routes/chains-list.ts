import { HandoffStatusSchema, type Services } from "@penumbra/core";
import { z } from "zod";

import { json } from "./_helpers.js";
import { attributionListFilterFields, readAttributionListFilter } from "./start-attribution.js";

const ChainsListQuerySchema = z
  .object({
    status: HandoffStatusSchema.optional(),
    project_id: z.string().min(1).optional(),
    limit: z.coerce.number().int().positive().max(500).optional(),
    offset: z.coerce.number().int().nonnegative().optional(),
  })
  .strict();

export function chainsListRoute(req: Request, services: Services): Response {
  const url = new URL(req.url);
  const parsed = ChainsListQuerySchema.safeParse({
    status: url.searchParams.get("status") ?? undefined,
    project_id: url.searchParams.get("project_id") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    offset: url.searchParams.get("offset") ?? undefined,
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
  // #714: chains whose handoffs carry the caller's session or run.
  const attribution = readAttributionListFilter(url);
  if (!attribution.ok) return attribution.response;
  const limit = parsed.data.limit ?? 100;
  const offset = parsed.data.offset ?? 0;
  const chains = services.chainReader.listChains({
    status: parsed.data.status,
    project_id: parsed.data.project_id,
    ...attributionListFilterFields(attribution.filter),
    limit,
    offset,
  });
  return json({ chains, limit, offset });
}
