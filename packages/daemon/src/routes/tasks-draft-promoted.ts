import {
  type FileTaskInputSchema,
  type Services,
  TaskDraftPromotedPayloadSchema,
} from "@penumbra/core";
import { z } from "zod";

type TaskDraftPromotedServices = Pick<
  Services,
  "t0Writer" | "uuid" | "clock" | "machineId" | "log"
>;
type FileTaskInput = z.infer<typeof FileTaskInputSchema>;

export function emitTaskDraftPromotedEvent(
  draftId: string,
  task_id: string,
  input: FileTaskInput,
  services: TaskDraftPromotedServices,
): void {
  try {
    const payload = TaskDraftPromotedPayloadSchema.parse({
      draft_id: draftId,
      task_ids: [task_id],
    });
    const now = services.clock().toISOString();
    services.t0Writer.write({
      event_id: services.uuid(),
      ts: now,
      ingest_ts: now,
      source: "daemon",
      source_detail: "task_file:refiner_promoted",
      project_id: input.project_id ?? null,
      user_id: services.machineId.get(),
      machine_id: services.machineId.get(),
      session_id: null,
      event_type: "task_draft_promoted",
      lane: "unknown",
      provider: null,
      model: null,
      tokens_in: null,
      tokens_out: null,
      cost_usd: null,
      latency_ms: null,
      request_id: null,
      payload_json: payload,
      payload_summary: null,
      origin: null,
    });
  } catch (err) {
    services.log.warn(
      { err: String(err), task_id, draft_id: draftId },
      "task_file: failed to emit task_draft_promoted",
    );
  }
}
