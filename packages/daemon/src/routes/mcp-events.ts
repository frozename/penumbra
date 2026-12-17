import type { Services } from "@penumbra/core";

import { z } from "zod";

import { getMcpEventBus } from "../events/mcp-event-bus.js";
import { json } from "./_helpers.js";
import { ambientIsolationTickRefusal } from "./long-lived.js";
const PublishBody = z.object({
  server: z.string().min(1),
  event: z.string().min(1),
  payload: z.unknown(),
});

export async function mcpEventsPublishRoute(req: Request, services: Services): Promise<Response> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  const parsed = PublishBody.safeParse(raw);
  if (!parsed.success) return json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  // #713: an event-subscribed long-lived agent gets a tick whose chain start
  // is unconstrained, so a t1_required ambient caller is refused here too —
  // consistent with the tick, inject-goal and approve routes.
  const refusal = ambientIsolationTickRefusal(req, services);
  if (refusal) return refusal;
  const bus = getMcpEventBus();
  bus.publish({ ...parsed.data, published_at: Date.now() });
  return json({ ok: true }, 202);
}
