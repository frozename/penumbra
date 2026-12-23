import { loadSqliteVec, migrate } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import {
  ApproveHandoffRequestSchema,
  CreateHandoffRequestSchema,
  HandoffRowSchema,
  HandoffStatusSchema,
} from "@src/schemas/handoff.js";

test("HandoffStatusSchema accepts valid statuses", () => {
  for (const s of [
    "pending",
    "approved",
    "redirected",
    "rejected",
    "dispatched",
    "completed",
    "failed",
  ]) {
    expect(HandoffStatusSchema.safeParse(s).success).toBe(true);
  }
  expect(HandoffStatusSchema.safeParse("unknown").success).toBe(false);
});

test("HandoffRowSchema validates a complete row", () => {
  const row = {
    handoff_id: "h-1",
    ts: "2026-04-25T20:00:00.000Z",
    project_id: "auth-svc",
    conversation_id: "conv-7",
    from_agent: "claude",
    to_agent: "gemini",
    to_role: "executor",
    message: "Run the plan",
    status: "pending",
    resolved_by: null,
    resolved_at: null,
    redirected_to: null,
    resolution_reason: null,
    triggered_by_event_id: "evt-42",
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    error_message: null,
    cancel_requested_at: null,
    worker_id: null,
    parent_handoff_id: null,
  };
  expect(HandoffRowSchema.safeParse(row).success).toBe(true);
});

test("CreateHandoffRequestSchema requires from/to/message/conversation_id/triggered_by_event_id", () => {
  expect(
    CreateHandoffRequestSchema.safeParse({
      from: "claude",
      to: "gemini",
      message: "go",
      conversation_id: "c",
      triggered_by_event_id: "e",
    }).success,
  ).toBe(true);
  expect(
    CreateHandoffRequestSchema.safeParse({
      from: "claude",
      to: "gemini",
    }).success,
  ).toBe(false);
});

test("CreateHandoffRequestSchema accepts optional chain_max_hops", () => {
  const withCap = CreateHandoffRequestSchema.safeParse({
    from: "claude",
    to: "gemini",
    message: "go",
    conversation_id: "c",
    triggered_by_event_id: "e",
    chain_max_hops: 4,
  });
  expect(withCap.success).toBe(true);
  expect(withCap.data?.chain_max_hops).toBe(4);
  expect(
    CreateHandoffRequestSchema.safeParse({
      from: "claude",
      to: "gemini",
      message: "go",
      conversation_id: "c",
      triggered_by_event_id: "e",
    }).success,
  ).toBe(true);
});

test("ApproveHandoffRequestSchema accepts plain, redirect, reject", () => {
  expect(ApproveHandoffRequestSchema.safeParse({}).success).toBe(true);
  expect(ApproveHandoffRequestSchema.safeParse({ redirect_to: "codex" }).success).toBe(true);
  expect(ApproveHandoffRequestSchema.safeParse({ reject: true, reason: "dup" }).success).toBe(true);
  expect(
    ApproveHandoffRequestSchema.safeParse({ redirect_to: "codex", reject: true }).success,
  ).toBe(false);
});

test("migration adds error_message and cancel_requested_at columns to handoffs", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const cols = db
    .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('handoffs')`)
    .all()
    .map((r) => r.name);
  expect(cols).toContain("error_message");
  expect(cols).toContain("cancel_requested_at");
});

test("migration adds chain_max_hops and chain_trust_mode columns to handoffs", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const cols = db
    .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('handoffs')`)
    .all()
    .map((r) => r.name);
  expect(cols).toContain("chain_max_hops");
  expect(cols).toContain("chain_trust_mode");
  expect(cols).toContain("open_pr_on_review");
});

test("migration backfills error_message and cancel_requested_at onto legacy handoffs tables idempotently", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  db.run(`CREATE TABLE handoffs (
    handoff_id TEXT PRIMARY KEY, ts TEXT NOT NULL, project_id TEXT,
    conversation_id TEXT NOT NULL, from_agent TEXT NOT NULL, to_agent TEXT NOT NULL,
    to_role TEXT, message TEXT NOT NULL, status TEXT NOT NULL,
    resolved_by TEXT, resolved_at TEXT, redirected_to TEXT, triggered_by_event_id TEXT
  )`);
  db.run(`INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status)
           VALUES ('legacy', '2026-04-25T00:00:00Z', 'c0', 'a', 'b', 'old', 'pending')`);

  migrate(db, { embeddingDim: 384 });
  migrate(db, { embeddingDim: 384 });

  const cols = db
    .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('handoffs')`)
    .all()
    .map((r) => r.name);
  expect(cols).toContain("error_message");
  expect(cols).toContain("cancel_requested_at");

  const row = db
    .query<
      { error_message: string | null; cancel_requested_at: string | null },
      [string]
    >(`SELECT error_message, cancel_requested_at FROM handoffs WHERE handoff_id=?`)
    .get("legacy");
  expect(row?.error_message).toBeNull();
  expect(row?.cancel_requested_at).toBeNull();
});

test("migration is genuinely additive: handoffs created in a pre-existing DB without chain_* columns gain them on re-migrate", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  // Simulate a v0 database that predates the chain_* columns.
  db.run(`CREATE TABLE handoffs (
    handoff_id TEXT PRIMARY KEY, ts TEXT NOT NULL, project_id TEXT,
    conversation_id TEXT NOT NULL, from_agent TEXT NOT NULL, to_agent TEXT NOT NULL,
    to_role TEXT, message TEXT NOT NULL, status TEXT NOT NULL,
    resolved_by TEXT, resolved_at TEXT, redirected_to TEXT, triggered_by_event_id TEXT
  )`);
  db.run(`INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status)
           VALUES ('legacy', '2026-04-25T00:00:00Z', 'c0', 'a', 'b', 'old', 'pending')`);

  migrate(db, { embeddingDim: 384 });

  const cols = db
    .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('handoffs')`)
    .all()
    .map((r) => r.name);
  expect(cols).toContain("chain_max_hops");
  expect(cols).toContain("chain_trust_mode");
  expect(cols).toContain("chain_task_type");

  const row = db
    .query<
      {
        chain_max_hops: number | null;
        chain_trust_mode: string | null;
        chain_task_type: string | null;
      },
      [string]
    >(`SELECT chain_max_hops, chain_trust_mode, chain_task_type FROM handoffs WHERE handoff_id=?`)
    .get("legacy");
  expect(row?.chain_max_hops).toBeNull();
  expect(row?.chain_trust_mode).toBeNull();
  expect(row?.chain_task_type).toBeNull();

  // Re-run migrate to confirm idempotency (must not throw on second pass).
  migrate(db, { embeddingDim: 384 });
});

test("inserts with chain_max_hops + chain_trust_mode succeed; existing inserts still work", () => {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  db.run(`
    INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status,
                          chain_max_hops, chain_trust_mode, chain_task_type)
    VALUES ('h1', '2026-04-26T00:00:00Z', 'c1', 'user', 'planner', 'go', 'approved', 5, 'all', 'implement_small')
  `);
  db.run(`
    INSERT INTO handoffs (handoff_id, ts, conversation_id, from_agent, to_agent, message, status)
    VALUES ('h2', '2026-04-26T00:00:00Z', 'c1', 'a', 'b', 'msg', 'pending')
  `);
  const row = db
    .query<
      {
        chain_max_hops: number | null;
        chain_trust_mode: string | null;
        chain_task_type: string | null;
      },
      [string]
    >(`SELECT chain_max_hops, chain_trust_mode, chain_task_type FROM handoffs WHERE handoff_id=?`)
    .get("h1");
  expect(row?.chain_max_hops).toBe(5);
  expect(row?.chain_trust_mode).toBe("all");
  expect(row?.chain_task_type).toBe("implement_small");
  const row2 = db
    .query<
      {
        chain_max_hops: number | null;
        chain_trust_mode: string | null;
        chain_task_type: string | null;
      },
      [string]
    >(`SELECT chain_max_hops, chain_trust_mode, chain_task_type FROM handoffs WHERE handoff_id=?`)
    .get("h2");
  expect(row2?.chain_max_hops).toBeNull();
  expect(row2?.chain_trust_mode).toBeNull();
  expect(row2?.chain_task_type).toBeNull();
});

test("HandoffRowSchema accepts parent_handoff_id", () => {
  const row = {
    handoff_id: "h-1",
    ts: "2026-04-25T20:00:00.000Z",
    project_id: null,
    conversation_id: "c-1",
    from_agent: "a",
    to_agent: "b",
    to_role: null,
    message: "hi",
    status: "pending" as const,
    resolved_by: null,
    resolved_at: null,
    redirected_to: null,
    resolution_reason: null,
    triggered_by_event_id: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    error_message: null,
    cancel_requested_at: null,
    worker_id: null,
    parent_handoff_id: "parent-h-id",
  };
  expect(HandoffRowSchema.safeParse(row).success).toBe(true);
});

test("HandoffRowSchema accepts null parent_handoff_id", () => {
  const row = {
    handoff_id: "h-1",
    ts: "2026-04-25T20:00:00.000Z",
    project_id: null,
    conversation_id: "c-1",
    from_agent: "a",
    to_agent: "b",
    to_role: null,
    message: "hi",
    status: "pending" as const,
    resolved_by: null,
    resolved_at: null,
    redirected_to: null,
    resolution_reason: null,
    triggered_by_event_id: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    error_message: null,
    cancel_requested_at: null,
    worker_id: null,
    parent_handoff_id: null,
  };
  expect(HandoffRowSchema.safeParse(row).success).toBe(true);
});

test("CreateHandoffRequestSchema accepts optional parent_handoff_id", () => {
  const ok = CreateHandoffRequestSchema.safeParse({
    from: "a",
    to: "b",
    message: "go",
    conversation_id: "c",
    triggered_by_event_id: "e",
    parent_handoff_id: "parent-h-id",
  });
  expect(ok.success).toBe(true);

  const okOmitted = CreateHandoffRequestSchema.safeParse({
    from: "a",
    to: "b",
    message: "go",
    conversation_id: "c",
    triggered_by_event_id: "e",
  });
  expect(okOmitted.success).toBe(true);
});

test("HandoffRowSchema accepts permission_profile 'review_readonly' and rejects unknown values", () => {
  const base = {
    handoff_id: "h-1",
    ts: "2026-04-25T20:00:00.000Z",
    project_id: null,
    conversation_id: "conv-7",
    from_agent: "claude",
    to_agent: "opencode-acp-seat",
    to_role: null,
    message: "Run the plan",
    status: "pending",
    resolved_by: null,
    resolved_at: null,
    redirected_to: null,
    resolution_reason: null,
    triggered_by_event_id: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    error_message: null,
    cancel_requested_at: null,
    worker_id: null,
    parent_handoff_id: null,
  };
  const withProfile = HandoffRowSchema.safeParse({
    ...base,
    permission_profile: "review_readonly",
  });
  expect(withProfile.success).toBe(true);
  if (withProfile.success) expect(withProfile.data.permission_profile).toBe("review_readonly");
  expect(HandoffRowSchema.safeParse({ ...base, permission_profile: null }).success).toBe(true);
  expect(HandoffRowSchema.safeParse({ ...base, permission_profile: "bogus" }).success).toBe(false);
});

test("CreateHandoffRequestSchema accepts optional permission_profile and rejects unknown values", () => {
  const base = {
    from: "claude",
    to: "opencode-acp-seat",
    message: "go",
    conversation_id: "conv-1",
    triggered_by_event_id: "evt-1",
  };
  const ok = CreateHandoffRequestSchema.safeParse({
    ...base,
    permission_profile: "review_readonly",
  });
  expect(ok.success).toBe(true);
  if (ok.success) expect(ok.data.permission_profile).toBe("review_readonly");
  expect(CreateHandoffRequestSchema.safeParse(base).success).toBe(true);
  expect(
    CreateHandoffRequestSchema.safeParse({ ...base, permission_profile: "bogus" }).success,
  ).toBe(false);
});

test("HandoffRowSchema accepts a presented continuation and rejects a malformed one", () => {
  const base = {
    handoff_id: "h-2",
    ts: "2026-12-01T00:00:00.000Z",
    project_id: null,
    conversation_id: "conv-8",
    from_agent: "user",
    to_agent: "planner",
    to_role: null,
    message: "and now the tests",
    status: "approved",
    resolved_by: null,
    resolved_at: null,
    redirected_to: null,
    resolution_reason: null,
    triggered_by_event_id: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: null,
    error_message: null,
    cancel_requested_at: null,
    worker_id: null,
    parent_handoff_id: null,
  };
  const continuation = {
    v: 1,
    continues_handoff_id: "h-1",
    resume: "prefer",
    agent: "planner",
    agent_session_id: "sess-1",
    planned: "resume",
    reason: null,
    replay: { turns: [{ speaker: "user", text: "first" }], omitted_turns: 0 },
  };
  const ok = HandoffRowSchema.safeParse({ ...base, continuation });
  expect(ok.success).toBe(true);
  if (ok.success) expect(ok.data.continuation?.planned).toBe("resume");
  expect(HandoffRowSchema.safeParse({ ...base, continuation: null }).success).toBe(true);
  expect(
    HandoffRowSchema.safeParse({ ...base, continuation: { ...continuation, planned: "warm" } })
      .success,
  ).toBe(false);
});
