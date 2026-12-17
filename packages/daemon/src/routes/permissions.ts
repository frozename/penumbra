import type { PermissionStatus, Services } from "@penumbra/core";

import {
  ApprovePermissionRequestSchema,
  CreatePermissionRequestSchema,
  PermissionStatusSchema,
} from "@penumbra/core";

import { getPrincipal } from "../auth.js";
import { json } from "./_helpers.js";
import {
  ambientHandoffIdFromRequest,
  ambientStarterRequirement,
  handoffsShareLineage,
  isolationRequirementOf,
  workerHoldsHandoff,
} from "./isolation-requirement.js";

const DEFAULT_TTL_SECONDS = 300;

/**
 * #713: a caller under a t1_required ambient must not decide a permission
 * request belonging to its own dispatch family — self-approval would wave
 * through the very commands isolation enforcement exists to block. The
 * family covers the same handoff, the same conversation, the parent
 * handoff_id lineage in either direction (chain_start children get a fresh
 * conversation, so the conversation check alone misses them), and any
 * handoff the worker principal holds. The constraint also counts a
 * worker-held requirement, not just the declared ambient handoff's.
 * Operators (no ambient declaration, no held dispatch) still decide freely.
 *
 * #713 r12: chain_start.parent_handoff_id is caller-chosen, so a t1 ambient
 * could unlink its own child and approve its permission through the side
 * door. The check now also refuses whenever the permission row's own handoff
 * records a t1 requirement, whatever the lineage: an operator (no ambient
 * declaration) and a t0 ambient — the maestro approving its fleet — still
 * decide t1 rows.
 */
function selfPermissionDecisionRefusal(
  req: Request,
  permission_id: string,
  services: Services,
): Response | null {
  if (ambientStarterRequirement(req, services) !== "t1_required") return null;
  const row = services.permissionReader.get(permission_id);
  if (row === null) return null;
  const ambientId = ambientHandoffIdFromRequest(req);
  const rowHandoffRequirement =
    row.parent_handoff_id === null ? null : isolationRequirementOf(services, row.parent_handoff_id);
  if (rowHandoffRequirement === "t1_required") {
    return json(
      {
        error: {
          code: "isolation_required",
          message:
            "a t1_required ambient caller cannot decide a permission row whose handoff requires t1 isolation",
        },
      },
      409,
    );
  }
  const ambientHandoff = ambientId === undefined ? null : services.handoffReader.get(ambientId);
  const principal = getPrincipal(req);
  const workerId = principal?.kind === "worker" ? principal.worker_id : null;
  const sameHandoff = ambientId !== undefined && row.parent_handoff_id === ambientId;
  const sameConversation =
    ambientHandoff !== null && row.conversation_id === ambientHandoff.conversation_id;
  const sameLineage =
    ambientId !== undefined && handoffsShareLineage(services, ambientId, row.parent_handoff_id);
  const workerHoldsRow =
    workerId !== null && workerHoldsHandoff(services, workerId, row.parent_handoff_id);
  if (!sameHandoff && !sameConversation && !sameLineage && !workerHoldsRow) return null;
  return json(
    {
      error: {
        code: "isolation_required",
        message:
          "a t1_required ambient caller cannot approve permissions for its own handoff, conversation or handoff lineage",
      },
    },
    409,
  );
}

interface PermissionAbortRegistry {
  isPermissionAborted(permissionId: string): boolean;
}

function permissionAbortRegistry(services: Services): PermissionAbortRegistry | undefined {
  return (services as Services & { permissionService?: PermissionAbortRegistry }).permissionService;
}

async function safeJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

export async function permissionsCreateRoute(req: Request, services: Services): Promise<Response> {
  const raw = await safeJson(req);
  if (raw === null)
    return json(
      { error: { code: "invalid_json", message: "request body was not valid JSON" } },
      400,
    );

  const parsed = CreatePermissionRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return json(
      {
        error: {
          code: "validation_error",
          message: "body failed schema validation",
          field_errors: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })),
        },
      },
      400,
    );
  }

  const ttl_seconds = parsed.data.ttl_seconds ?? DEFAULT_TTL_SECONDS;
  const now = services.clock();

  const { row, created: isFreshCreate } = services.permissionWriter.create({
    permission_id: parsed.data.permission_id,
    parent_handoff_id: parsed.data.parent_handoff_id,
    conversation_id: parsed.data.conversation_id,
    agent_name: parsed.data.agent_name,
    tool_name: parsed.data.tool_name,
    raw_input: parsed.data.raw_input,
    ttl_seconds,
    now,
  });

  // Audit + bus emission only when this call genuinely created the row
  // (idempotent re-POST returns the existing row unchanged — no event fanned out).
  if (isFreshCreate) {
    services.permissionEvents.emit({
      kind: "permission.created",
      permission_id: row.permission_id,
      ts: row.created_at,
      payload: {
        permission_id: row.permission_id,
        parent_handoff_id: row.parent_handoff_id,
        conversation_id: row.conversation_id,
        agent_name: row.agent_name,
        tool_name: row.tool_name,
        ttl_at: row.ttl_at,
        created_at: row.created_at,
      },
    });
    services.t0Writer.write({
      event_id: services.uuid(),
      ts: row.created_at,
      ingest_ts: row.created_at,
      source: "mcp",
      source_detail: "permission-audit",
      project_id: null,
      user_id: services.machineId.get(),
      machine_id: services.machineId.get(),
      session_id: row.conversation_id,
      event_type: "permission-requested",
      lane: "unknown",
      provider: null,
      model: null,
      tokens_in: null,
      tokens_out: null,
      cost_usd: null,
      latency_ms: null,
      request_id: null,
      origin: null,
      payload_json: {
        permission_id: row.permission_id,
        parent_handoff_id: row.parent_handoff_id,
        agent_name: row.agent_name,
        tool_name: row.tool_name,
        raw_input: JSON.parse(row.raw_input_json),
      },
      payload_summary: `${row.agent_name} requested ${row.tool_name}`,
    });
  }

  return json({
    permission_id: row.permission_id,
    status: row.status,
    ttl_at: row.ttl_at,
  });
}

const VALID_STATUSES = new Set<string>(PermissionStatusSchema.options);

export function permissionsGetRoute(
  _req: Request,
  permission_id: string,
  services: Services,
): Response {
  const row = services.permissionReader.get(permission_id);
  if (!row) {
    return json(
      { error: { code: "not_found", message: `permission ${permission_id} not found` } },
      404,
    );
  }
  return json({ permission: row });
}

function isPermissionStatus(s: string): s is PermissionStatus {
  return VALID_STATUSES.has(s);
}

export function permissionsListRoute(req: Request, services: Services): Response {
  const url = new URL(req.url);
  const conv = url.searchParams.get("conversation_id") ?? undefined;
  const parent = url.searchParams.get("parent_handoff_id") ?? undefined;
  const statusParam = url.searchParams.get("status");

  let statuses: PermissionStatus[];
  if (statusParam !== null) {
    const raw = statusParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (raw.length === 0) {
      return json({ error: { code: "validation_error", message: "status is empty" } }, 400);
    }
    const narrowed: PermissionStatus[] = [];
    for (const s of raw) {
      if (!isPermissionStatus(s)) {
        return json({ error: { code: "validation_error", message: `unknown status: ${s}` } }, 400);
      }
      narrowed.push(s);
    }
    statuses = narrowed;
  } else {
    statuses = ["pending"];
  }

  const abortRegistry = permissionAbortRegistry(services);
  const permissions = services.permissionReader
    .listByStatus({
      statuses,
      conversation_id: conv,
      parent_handoff_id: parent,
    })
    .filter((row) => !abortRegistry?.isPermissionAborted(row.permission_id));
  return json({ permissions });
}

export async function permissionsDecideRoute(
  req: Request,
  permission_id: string,
  services: Services,
): Promise<Response> {
  const raw = await safeJson(req);
  if (raw === null)
    return json(
      { error: { code: "invalid_json", message: "request body was not valid JSON" } },
      400,
    );

  const parsed = ApprovePermissionRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return json(
      {
        error: {
          code: "validation_error",
          message: "body failed schema validation",
          field_errors: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })),
        },
      },
      400,
    );
  }

  const selfApprovalRefusal = selfPermissionDecisionRefusal(req, permission_id, services);
  if (selfApprovalRefusal !== null) return selfApprovalRefusal;

  const decided_at = services.clock().toISOString();
  const decided_by = parsed.data.resolved_by ?? services.machineId.get();

  if (permissionAbortRegistry(services)?.isPermissionAborted(permission_id)) {
    return json(
      {
        error: {
          code: "conflict",
          message: `permission ${permission_id} was aborted`,
        },
        current_status: "rejected",
      },
      409,
    );
  }

  const row = services.permissionWriter.decide(permission_id, {
    decision: parsed.data.decision,
    remember: parsed.data.remember,
    decided_by,
    decided_at,
    reason: parsed.data.reason ?? null,
  });

  if (!row) {
    const cur = services.permissionReader.get(permission_id);
    if (!cur) {
      return json(
        { error: { code: "not_found", message: `permission ${permission_id} does not exist` } },
        404,
      );
    }
    return json(
      {
        error: {
          code: "conflict",
          message: `permission ${permission_id} is ${cur.status}, not pending`,
        },
        current_status: cur.status,
      },
      409,
    );
  }

  services.permissionEvents.emit({
    kind: "permission.decided",
    permission_id: row.permission_id,
    ts: decided_at,
    payload: {
      permission_id: row.permission_id,
      parent_handoff_id: row.parent_handoff_id,
      conversation_id: row.conversation_id,
      agent_name: row.agent_name,
      tool_name: row.tool_name,
      decision: parsed.data.decision,
      remember: parsed.data.remember ?? null,
      decided_by,
      decided_at,
      reason: parsed.data.reason ?? null,
    },
  });

  services.t0Writer.write({
    event_id: services.uuid(),
    ts: decided_at,
    ingest_ts: decided_at,
    source: "mcp",
    source_detail: "permission-audit",
    project_id: null,
    user_id: services.machineId.get(),
    machine_id: services.machineId.get(),
    session_id: row.conversation_id,
    event_type: "permission-decided",
    lane: "unknown",
    provider: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    latency_ms: null,
    request_id: null,
    origin: null,
    payload_json: {
      permission_id: row.permission_id,
      tool_name: row.tool_name,
      decision: parsed.data.decision,
      remember: parsed.data.remember ?? null,
      decided_by,
      reason: parsed.data.reason ?? null,
    },
    payload_summary: `${parsed.data.decision} ${row.tool_name}`,
  });

  return json({
    permission_id: row.permission_id,
    status: row.status,
    decided_at,
  });
}
