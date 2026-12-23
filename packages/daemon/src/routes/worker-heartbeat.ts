import type { Services } from "@penumbra/core";

import { WorkerAdmissionSchema } from "@penumbra/api-contract";
import { WorkerTokenStore } from "@penumbra/core";
import { z } from "zod";

import type { Principal } from "../auth.js";

import { getPrincipal, requireWorkerPrincipalMatch } from "../auth.js";
import { json } from "./_helpers.js";
import { readWorkerTelemetryJson, workerShadowPairsRoute } from "./worker-shadow-pairs.js";

/**
 * POST /worker/heartbeat
 * Invoked by workers every ~15s to maintain liveness.
 */
export async function workerHeartbeatRoute(req: Request, services: Services): Promise<Response> {
  const raw = await readWorkerTelemetryJson(req);
  if (raw !== null && typeof raw === "object" && ("shadow_probe" in raw || "shadow_pair" in raw)) {
    return workerShadowPairsRoute(req, services, raw);
  }
  if (raw === null) {
    return json(
      { error: { code: "invalid_json", message: "request body was not valid JSON" } },
      400,
    );
  }

  const body = z
    .object({ worker_id: z.string().min(1), admission: WorkerAdmissionSchema.optional() })
    .safeParse(raw);
  if (!body.success) {
    return json(
      {
        error: {
          code: "validation_error",
          message: "body failed schema validation",
          field_errors: body.error.issues.map((i) => ({ path: i.path, message: i.message })),
        },
      },
      400,
    );
  }

  const denied = requireWorkerPrincipalMatch(req, body.data.worker_id);
  if (denied !== null) {
    const principal = getPrincipal(req);
    if (principal?.kind !== "worker") {
      services.log.warn(
        { worker_id: body.data.worker_id },
        "heartbeat rejected: caller did not present a worker token",
      );
    }
    return denied;
  }

  const workerPrincipal = getPrincipal(req) as Extract<Principal, { kind: "worker" }>;
  new WorkerTokenStore(services.db).touch(workerPrincipal.token_hash, Date.now());

  // Update liveness timestamp for this worker
  services.watchdog.recordHeartbeat(body.data.worker_id, body.data.admission);
  services.dispatchEventLog.record({
    handoff_id: "",
    worker_id: body.data.worker_id,
    source: "daemon",
    kind: "heartbeat.received",
    ts: new Date().toISOString(),
  });

  // The live cancel event is fire-and-forget; re-send it while this worker
  // still holds a cancel-requested dispatch so a missed event cannot strand it.
  const cancels = services.handoffReader.listDispatchedCancellationsForWorker(body.data.worker_id, {
    tokenHash: workerPrincipal.token_hash,
    now: services.clock(),
  });
  for (const { conversation_id, handoff_id } of cancels) {
    services.workerControl.emit({ type: "cancel", conversation_id, handoff_id });
  }

  return json({ ok: true });
}
