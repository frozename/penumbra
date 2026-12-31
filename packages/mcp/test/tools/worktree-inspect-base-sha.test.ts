import { expect, mock, test } from "bun:test";

import { type DaemonClient, DaemonHttpError } from "@src/daemon-client.js";
import { TOOL_REGISTRY } from "@src/tools/registry.js";
import { worktreeInspectHandler } from "@src/tools/worktree-inspect.js";

import { fakeDaemon } from "../helpers.js";

type InspectWorktreeFn = DaemonClient["inspectWorktree"];

const BASE_SHA = "89abcdef0123456789abcdef0123456789abcdef";
const BASE_SHA_256 = `${BASE_SHA}0123456789abcdef01234567`;
const DEADLINE_MESSAGE =
  "worktree inspection deadline expired during diff (git diff) after 5012 ms (budget 5000 ms)";
const PARTIAL = {
  head_sha: "0123456789abcdef0123456789abcdef01234567",
  branch_name: "agent/h1",
  dirty: false,
  base_ref: "main",
  base_scope: "task",
  base_fallback: false,
  base_attempted_ref: "main",
  base_fallback_reason: null,
  verified: false,
};

interface ParsedInspectError {
  error: { code: string; message: string; partial?: Record<string, unknown> };
}

async function inspectRejectedWithPartial(partial: Record<string, unknown>): Promise<string> {
  const inspectWorktree = mock<InspectWorktreeFn>(() =>
    Promise.reject(
      new DaemonHttpError("daemon /worktrees/h1: HTTP 500", 500, {
        error: { code: "inspection_failed", message: DEADLINE_MESSAGE, partial },
      }),
    ),
  );
  const res = await worktreeInspectHandler(fakeDaemon({ inspectWorktree }))({ handoff_id: "h1" });
  expect(res.isError).toBe(true);
  return res.content[0]?.text ?? "";
}

test("worktree.inspect returns the daemon's base_sha on success", async () => {
  const inspection = {
    worktree: {},
    diff_against_main: "",
    branch_log: "",
    base_ref: "main",
    base_sha: BASE_SHA,
    base_scope: "task" as const,
    base_fallback: false,
    base_attempted_ref: "main",
    base_fallback_reason: null,
  };
  const inspectWorktree = mock<InspectWorktreeFn>(() => Promise.resolve(inspection));
  const res = await worktreeInspectHandler(fakeDaemon({ inspectWorktree }))({ handoff_id: "h1" });
  expect(res.isError).toBeUndefined();
  expect(JSON.parse(res.content[0]?.text ?? "null")).toStrictEqual(inspection);
});

test("worktree.inspect passes base_sha in the partial through with the other base fields", async () => {
  for (const baseSha of [BASE_SHA, BASE_SHA_256]) {
    const partial = { ...PARTIAL, base_sha: baseSha };
    const parsed = JSON.parse(await inspectRejectedWithPartial(partial)) as ParsedInspectError;
    expect(parsed).toStrictEqual({
      error: { code: "inspection_failed", message: DEADLINE_MESSAGE, partial },
    });
  }
});

test("worktree.inspect drops a partial whose base_sha is not a full object id", async () => {
  for (const baseSha of ["main", BASE_SHA.slice(0, 12), BASE_SHA.toUpperCase(), 42, null]) {
    const text = await inspectRejectedWithPartial({ ...PARTIAL, base_sha: baseSha });
    expect(text).toBe(
      JSON.stringify({ error: { code: "inspection_failed", message: DEADLINE_MESSAGE } }),
    );
  }
});

test("worktree.inspect does not add base_sha to a partial that has none", async () => {
  const parsed = JSON.parse(await inspectRejectedWithPartial(PARTIAL)) as ParsedInspectError;
  expect(parsed.error.partial).toStrictEqual(PARTIAL);
});

test("worktree_inspect description names base_sha", () => {
  const description = TOOL_REGISTRY.worktree_inspect?.descriptor.description ?? "";
  expect(description).toContain("base_sha");
});
