import { expect, test } from "bun:test";

import {
  isExecutionGroupFencedErrorMessage,
  isNonRetryableStructuralErrorMessage,
} from "@src/cli/structural-dispatch-errors.js";

test("guard_refusal_loop is a non-retryable structural dispatch error", () => {
  expect(isNonRetryableStructuralErrorMessage("guard_refusal_loop: repeated refusals")).toBe(true);
});

test("no_progress_loop is a non-retryable structural dispatch error", () => {
  expect(isNonRetryableStructuralErrorMessage("no_progress_loop: repeated empty replies")).toBe(
    true,
  );
});

test("execution_group_fenced in a child stderr tail does not classify the primary error", () => {
  const message =
    "stdio-acp: no wire activity (session/update or onRequest) for 900000ms — agent stalled mid-turn" +
    '\n[child stderr tail]\nupstream failed: 503 {"error":{"code":"execution_group_fenced"}}';

  expect(isExecutionGroupFencedErrorMessage(message)).toBe(false);
  expect(isNonRetryableStructuralErrorMessage(message)).toBe(false);
});

test("execution_group_fenced before the child stderr tail still classifies as fenced", () => {
  const message =
    'stdio-acp-client: Internal error: 503 {"error":{"code":"execution_group_fenced"}} (code: -32603)' +
    "\n[child stderr tail]\nordinary child noise";

  expect(isExecutionGroupFencedErrorMessage(message)).toBe(true);
  expect(isNonRetryableStructuralErrorMessage(message)).toBe(true);
});

test("resume_unsupported is a non-retryable structural dispatch error", () => {
  expect(
    isNonRetryableStructuralErrorMessage(
      "resume_unsupported: the prior agent session cannot be resumed",
    ),
  ).toBe(true);
});
