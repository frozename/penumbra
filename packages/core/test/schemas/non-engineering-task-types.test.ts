import { describe, expect, test } from "bun:test";

import { profileTaskDeterministic } from "@src/routing/task-profile.js";
import {
  type AgentTaskType,
  AgentTaskTypeSchema,
  inferAgentTaskType,
  NON_MUTATING_TASK_TYPES,
  TEXT_ONLY_TASK_TYPES,
} from "@src/schemas/agent-performance.js";

const NEW_TASK_TYPES: AgentTaskType[] = ["research", "analysis", "document", "ask"];

describe("non-engineering task types", () => {
  test.each(NEW_TASK_TYPES)("%s parses as an agent task type", (taskType) => {
    expect(AgentTaskTypeSchema.parse(taskType)).toBe(taskType);
  });

  test("only ask joins the non-mutating task types", () => {
    expect(NON_MUTATING_TASK_TYPES).toContain("ask");
    for (const taskType of ["research", "analysis", "document"]) {
      expect(NON_MUTATING_TASK_TYPES as readonly string[]).not.toContain(taskType);
    }
  });

  test("the existing non-mutating task types are unchanged", () => {
    expect(NON_MUTATING_TASK_TYPES).toEqual([
      "review_adversarial",
      "debug_diagnose",
      "health_check",
      "smoke_test",
      "plan_refine",
      "ask",
    ]);
  });

  test("ask is text-only, alongside the existing text-only task types", () => {
    expect(TEXT_ONLY_TASK_TYPES).toEqual(["smoke_test", "health_check", "plan_refine", "ask"]);
  });

  test.each([
    ["research", "research"],
    ["analysis", "analysis"],
    ["document", "writing"],
    ["ask", "other"],
  ] as const)("a %s hint maps to the %s routing task type", (taskType, routingTaskType) => {
    const profile = profileTaskDeterministic("hello there", undefined, { taskType });
    expect(profile.taskTypes).toEqual([routingTaskType]);
  });

  test.each(NEW_TASK_TYPES)("an explicit Task type line selects %s", (taskType) => {
    expect(inferAgentTaskType(`Task type: ${taskType}\nhello`)).toBe(taskType);
  });
});
