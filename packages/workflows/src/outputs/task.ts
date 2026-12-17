import {
  type BoundsInput,
  type Eligibility,
  type FileTaskInput,
  type TaskPriority,
} from "@penumbra/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveTemplateVars, type TemplateVarContext } from "../template-vars.js";

export type TaskOutputConfig = {
  kind: "task";
  prompt: string;
  acceptance_criteria?: string;
  expected_artifacts?: FileTaskInput["expected_artifacts"];
  eligibility?: Eligibility;
  task_kind?: FileTaskInput["kind"];
  bounds?: BoundsInput;
  review_eligibility?: Eligibility;
  priority?: TaskPriority;
  requires_review?: boolean;
};

// Structural copy of the api-contract IsolationRequirement: the workflows
// package does not depend on @penumbra/api-contract, and the sink only needs
// to recognize the strongest value.
export type AmbientIsolationRequirement = "none" | "t1_required";

export type TaskOutputCtx = TemplateVarContext & {
  workflow: { name: string; origin?: string | null };
  storageRoot: string;
  /**
   * #713: the run's ambient isolation context. The daemon's task-file route
   * resolves the requirement from the declared ambient handoff header, so an
   * orchestrate task filed from a constrained run must carry the run's
   * declaration; a run under t1_required with no declaration to carry fails
   * closed rather than filing an unconstrained orchestrate task.
   */
  ambientHandoffId?: string;
  ambientIsolationRequirement?: AmbientIsolationRequirement;
};

export type TaskOutputResult = { warnings: string[]; taskId?: string };

function readDaemon(storageRoot: string): { baseUrl: string; token: string } | null {
  const portPath = join(storageRoot, "port");
  const tokenPath = join(storageRoot, "token");
  if (!existsSync(portPath) || !existsSync(tokenPath)) return null;
  const port = readFileSync(portPath, "utf8").trim();
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!port || Number.isNaN(Number(port)) || !token) return null;
  return { baseUrl: `http://127.0.0.1:${port}`, token };
}

function resolveDeepStrings(value: unknown, ctx: TemplateVarContext): unknown {
  if (typeof value === "string") return resolveTemplateVars(value, ctx);
  if (Array.isArray(value)) return value.map((item) => resolveDeepStrings(item, ctx));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = resolveDeepStrings(val, ctx);
    }
    return out;
  }
  return value;
}

function resolveEligibilityStrings(
  value: Eligibility | undefined,
  ctx: TemplateVarContext,
): Eligibility | undefined {
  if (!value) return value;
  return resolveDeepStrings(value, ctx) as Eligibility;
}

export async function taskOutput(
  config: TaskOutputConfig,
  ctx: TaskOutputCtx,
): Promise<TaskOutputResult> {
  const daemon = readDaemon(ctx.storageRoot);
  if (!daemon) {
    return { warnings: [`output task: daemon port/token not found in ${ctx.storageRoot}`] };
  }

  const payload: FileTaskInput = {
    prompt: resolveTemplateVars(config.prompt, ctx),
    acceptance_criteria: config.acceptance_criteria
      ? resolveTemplateVars(config.acceptance_criteria, ctx)
      : undefined,
    expected_artifacts: config.expected_artifacts,
    eligibility: resolveEligibilityStrings(config.eligibility, ctx),
    kind: config.task_kind,
    bounds: config.bounds,
    review_eligibility: resolveEligibilityStrings(config.review_eligibility, ctx),
    priority: config.priority,
    requires_review: config.requires_review,
    created_by_kind: "workflow",
    created_by_id: ctx.workflow.name,
    origin: ctx.workflow.origin ?? undefined,
  };

  // #713 r8: the header can be weak ('none' or an unknown id), so the run's
  // resolved requirement also rides as a raise-only body field; the daemon
  // merges it strongest-wins and it can never lower a requirement.
  if (ctx.ambientIsolationRequirement === "t1_required") {
    payload.isolation_requirement_raise = "t1_required";
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${daemon.token}`,
    "content-type": "application/json",
  };
  if (ctx.ambientHandoffId !== undefined) {
    headers["x-penumbra-handoff-id"] = ctx.ambientHandoffId;
  } else if (
    ctx.ambientIsolationRequirement === "t1_required" &&
    config.task_kind === "orchestrate"
  ) {
    return {
      warnings: [
        "output task: run requires t1_required isolation but carries no ambient handoff declaration to raise the filed task",
      ],
    };
  }

  try {
    const res = await fetch(`${daemon.baseUrl}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      return { warnings: [`output task: daemon responded ${String(res.status)}`] };
    }
    const data = (await res.json().catch(() => null)) as { task_id?: string } | null;
    return { warnings: [], taskId: data?.task_id };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { warnings: [`output task: ${msg}`] };
  }
}
