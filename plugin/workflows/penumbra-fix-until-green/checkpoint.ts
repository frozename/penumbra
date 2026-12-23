import type { WorkflowCtx } from "@penumbra/workflows";

import { compactLastError, renderLastErrorSection } from "@penumbra/core/dispatch/capsule";
import { createHash } from "node:crypto";

import type { FanoutTaskResult } from "../_shared/fanout.js";
import type { FixUntilGreenInput } from "./input.js";

import { classifyDispatch, type DispatchOutcome } from "./progress.js";
import { inspectBoundWorktree } from "./worktree-binding.js";

export type RepairCheckpoint = {
  schema_version: 1;
  project_id: string;
  contract_sha256: string;
  initial_base_sha: string;
  base_sha: string;
  head_sha: string;
  remaining_rounds: number;
};

export async function inspectDispatch(
  ctx: WorkflowCtx,
  result: FanoutTaskResult | null,
  input: FixUntilGreenInput,
  expectedBase: string | undefined,
  projectId: string,
  round: number,
): Promise<DispatchOutcome> {
  const dispatch = classifyDispatch(result);
  if (!dispatch.ok || !input.repair_checkpoints) return dispatch;
  const { candidate } = dispatch;
  const bound = await inspectBoundWorktree(ctx, {
    projectId,
    handoffId: candidate.handoffId,
    branchName: candidate.branch,
  });
  if (!bound.ok) return { ok: false, reason: bound.reason };
  const { inspection, headSha } = bound;
  if (
    !expectedBase ||
    inspection.worktree.projectId !== projectId ||
    dispatch.result.branch_base !== expectedBase ||
    inspection.base_ref !== expectedBase ||
    inspection.base_scope !== "task" ||
    !Object.is(inspection.base_fallback, false) ||
    inspection.base_attempted_ref !== expectedBase ||
    inspection.base_fallback_reason !== null
  )
    return { ok: false, reason: "checkpoint_base_mismatch" };
  const checkpoint: RepairCheckpoint = {
    schema_version: 1,
    project_id: projectId,
    contract_sha256: createHash("sha256")
      .update(JSON.stringify([projectId, input]))
      .digest("hex"),
    initial_base_sha: input.base,
    base_sha: expectedBase,
    head_sha: headSha,
    remaining_rounds: input.max_rounds - round,
  };
  return { ...dispatch, candidate: { ...candidate, checkpoint } };
}

export function compactRepairFailure(log: string | null): string | null {
  if (!log) return null;
  return renderLastErrorSection(
    compactLastError({
      category: /\berror TS\d+/.test(log) ? "compiler" : "test",
      log,
    }),
  );
}
