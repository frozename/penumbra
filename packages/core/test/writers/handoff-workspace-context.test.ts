import type { WorkspaceContext } from "@penumbra/api-contract";

import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";

import { migrate } from "@src/db/migrations.js";
import { loadSqliteVec } from "@src/db/sqlite-vec.js";
import { HandoffReader } from "@src/readers/handoff.js";
import { HandoffRowSchema } from "@src/schemas/handoff.js";
import { HandoffWriter } from "@src/writers/handoff.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // already loaded by a sibling test file
  }
}

const CONTEXT: WorkspaceContext = {
  v: 1,
  kind: "scratch",
  project_id: "notes",
  source_root: null,
  workspaces_root: "/srv/workspaces",
  expected_outputs: ["report.md"],
  seed_limits: { max_bytes: 1073741824, max_files: 10000 },
  reconcile: "outputs",
  verify_sha256: null,
};

let db: Database;
let writer: HandoffWriter;
let reader: HandoffReader;

beforeEach(() => {
  db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  writer = new HandoffWriter({ db });
  reader = new HandoffReader({ db });
});

const base = {
  ts: "2027-01-01T00:00:00Z",
  from: "a",
  to: "b",
  to_role: null,
  message: "m",
  project_id: "notes",
  triggered_by_event_id: "e-1",
};

function approved(handoff_id: string, workspace_context?: WorkspaceContext | null): void {
  writer.createApproved({
    ...base,
    handoff_id,
    conversation_id: `c-${handoff_id}`,
    resolved_by: "u",
    resolved_at: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: null,
    use_worktree: true,
    parent_handoff_id: null,
    ...(workspace_context === undefined ? {} : { workspace_context }),
  });
}

test("create stores the workspace context and the reader returns it", () => {
  writer.create({
    ...base,
    handoff_id: "h-pending",
    conversation_id: "c-pending",
    workspace_context: CONTEXT,
  });
  const row = reader.get("h-pending");
  expect(row?.workspace_context_json).toBe(JSON.stringify(CONTEXT));
  expect(reader.getWorkspaceContext("h-pending")).toEqual(CONTEXT);
  expect(HandoffRowSchema.parse(row).workspace_context_json).toBe(JSON.stringify(CONTEXT));
});

test("createApproved stores the workspace context", () => {
  approved("h-approved", CONTEXT);
  expect(reader.getWorkspaceContext("h-approved")).toEqual(CONTEXT);
});

test("a handoff written without a context reads NULL", () => {
  approved("h-git");
  approved("h-null", null);
  expect(reader.get("h-git")?.workspace_context_json).toBeNull();
  expect(reader.getWorkspaceContext("h-git")).toBeNull();
  expect(reader.getWorkspaceContext("h-null")).toBeNull();
  expect(reader.getWorkspaceContext("absent")).toBeNull();
});

test("the writer refuses a context that fails the strict schema and writes nothing", () => {
  const bad = { ...CONTEXT, extra: true } as unknown as WorkspaceContext;
  expect(() => {
    approved("h-bad", bad);
  }).toThrow();
  expect(reader.get("h-bad")).toBeNull();
});

test("a corrupt stored context fails the read instead of reading as no context", () => {
  approved("h-corrupt", CONTEXT);
  db.run("UPDATE handoffs SET workspace_context_json='{}' WHERE handoff_id='h-corrupt'");
  expect(() => reader.getWorkspaceContext("h-corrupt")).toThrow(/h-corrupt/);
});
