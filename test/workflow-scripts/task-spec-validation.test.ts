import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { ChainStartInputShape } from "../../packages/mcp/src/tools/chain-start.js";
import {
  readNamedArray,
  readRuntimeBody,
  runWorkflow,
  runWorkflowCapturingPrompts,
} from "./harness.js";

const WORKFLOWS = [
  {
    path: ".claude/workflows/penumbra-fanout.js",
    name: "penumbra-fanout",
    topLevelAllowedKeys: ["tasks", "defaults", "agentType", "dispatcherModel", "repo"],
    defaultsAllowedKeys: [
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "task_name",
      "branch_type",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskAllowedKeys: [
      "label",
      "name",
      "title",
      "task_name",
      "branch_type",
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "message",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskRequiredKeys: ["message"],
    validInput: { tasks: [{ message: "do the work" }] },
  },
  {
    path: ".claude/workflows/penumbra-fleet-verify.js",
    name: "penumbra-fleet-verify",
    topLevelAllowedKeys: ["tasks", "defaults", "repo"],
    defaultsAllowedKeys: [
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "task_name",
      "branch_type",
      "branch_base",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskAllowedKeys: [
      "name",
      "dispatchPrompt",
      "agent",
      "taskClass",
      "task_type",
      "verifyChecklist",
      "branchBase",
      "task_name",
      "label",
      "title",
      "branch_type",
      "isolated_install",
    ],
    taskRequiredKeys: ["name", "dispatchPrompt"],
    validInput: { tasks: [{ name: "one", dispatchPrompt: "do the work" }] },
  },
  {
    path: ".claude/workflows/penumbra-swarm.js",
    name: "penumbra-swarm",
    topLevelAllowedKeys: [
      "goal",
      "maxTasks",
      "defaults",
      "agentType",
      "plannerModel",
      "dispatcherModel",
      "project_id",
      "caller_cwd",
      "repo",
    ],
    defaultsAllowedKeys: [
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "task_name",
      "branch_type",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskAllowedKeys: [
      "label",
      "task_name",
      "branch_type",
      "initial_agent",
      "task_class",
      "task_type",
      "message",
      "rationale",
    ],
    taskRequiredKeys: ["task_class", "task_type", "message"],
    validInput: { goal: "ship it", defaults: { task_class: "STANDARD" } },
    validTasks: [{ task_class: "STANDARD", task_type: "implement_small", message: "do the work" }],
    taskLocationPrefix: "plan.tasks",
  },
  {
    path: ".claude/workflows/penumbra-fix-until-green.js",
    name: "penumbra-fix-until-green",
    topLevelAllowedKeys: [
      "task",
      "check",
      "parityCheck",
      "rubric",
      "agent",
      "escalateTo",
      "verifyCheck",
      "maxRounds",
      "base",
      "defaults",
      "dispatcherModel",
      "agentType",
      "graderModel",
      "verifierModel",
      "project_id",
      "caller_cwd",
      "repo",
    ],
    defaultsAllowedKeys: [
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "task_name",
      "branch_type",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskAllowedKeys: [
      "message",
      "task_name",
      "label",
      "name",
      "title",
      "branch_type",
      "task_class",
      "task_type",
      "response_mode",
    ],
    taskRequiredKeys: ["message"],
    validInput: { task: { message: "do the work" }, check: "bun test" },
    taskLocationPrefix: "task",
  },
  {
    path: ".claude/workflows/penumbra-loop-discover-to-green.js",
    name: "penumbra-loop-discover-to-green",
    topLevelAllowedKeys: [
      "scope",
      "exclude",
      "base",
      "candidates",
      "fixAgent",
      "maxFixRounds",
      "dryRunPlan",
      "dispatcherModel",
      "agentType",
      "finderModel",
      "plannerModel",
      "graderModel",
      "seedCandidates",
      "repo",
      "project_id",
      "caller_cwd",
      "defaults",
    ],
    defaultsAllowedKeys: [
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "task_name",
      "branch_type",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskAllowedKeys: [
      "label",
      "name",
      "title",
      "task_name",
      "branch_type",
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "message",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskRequiredKeys: ["message"],
    validInput: { repo: "/tmp/pen-loop" },
    validTasks: [{ message: "do the work" }],
    taskLocationPrefix: "task",
  },
  {
    path: ".claude/workflows/penumbra-tournament.js",
    name: "penumbra-tournament",
    topLevelAllowedKeys: [
      "task",
      "agents",
      "defaults",
      "dispatcherModel",
      "agentType",
      "judgeModel",
      "project_id",
      "caller_cwd",
      "repo",
    ],
    defaultsAllowedKeys: [
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "task_name",
      "branch_type",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskAllowedKeys: [
      "label",
      "name",
      "title",
      "task_name",
      "branch_type",
      "initial_agent",
      "task_class",
      "task_type",
      "trust_mode",
      "use_worktree",
      "max_hops",
      "timeout_ms",
      "message",
      "branch_base",
      "response_mode",
      "project_id",
      "caller_cwd",
      "isolated_install",
    ],
    taskRequiredKeys: ["message"],
    validInput: {
      task: { message: "do the work" },
      agents: ["executor"],
      repo: "/tmp/pen-tournament",
    },
    validTasks: [{ message: "do the work" }],
    taskLocationPrefix: "task",
  },
];

function readValidatorBlock(path: string): string {
  const source = readFileSync(resolve(path), "utf8");
  const match = source.match(
    /\/\/ task-spec-validation:begin\n([\s\S]*?)\/\/ task-spec-validation:end/,
  );
  expect(match, `${path} should include the task-spec validator block`).not.toBeNull();
  const block = match?.[1];
  if (block === undefined) throw new Error(`${path} task-spec validator block is empty`);
  return block;
}

function parseDispatchSpec(prompt: string): Record<string, unknown> {
  const m = prompt.match(/```dispatch\n([\s\S]*?)\n```/);
  if (!m || m[1] === undefined) throw new Error("no ```dispatch fence in prompt");
  return JSON.parse(m[1]) as Record<string, unknown>;
}

async function invokeWorkflow(path: string, args: unknown): Promise<{ agentCalls: number }> {
  const result = await runWorkflow(path, args);
  if (result.error) throw result.error;
  return { agentCalls: result.agentCalls };
}

const blocks = WORKFLOWS.map((workflow) => readValidatorBlock(workflow.path));
const validateSpec = new Function(`${blocks[0]}\nreturn validateSpec`)() as (
  spec: Record<string, unknown>,
) => void;

describe("workflow task-spec validation block", () => {
  test("is textually identical in every guarded workflow", () => {
    expect(new Set(blocks).size).toBe(1);
  });

  for (const workflow of WORKFLOWS) {
    test(`${workflow.name} rejects unknown task keys`, () => {
      const tasks = workflow.validTasks ?? [
        { ...workflow.validInput.task, typo_agent: "codex-acp-fast" },
      ];
      const invalidTasks = workflow.validTasks
        ? [{ ...workflow.validTasks[0], typo_agent: "codex-acp-fast" }]
        : tasks;

      expect(() =>
        validateSpec({
          workflowName: workflow.name,
          input: workflow.validInput,
          topLevelAllowedKeys: workflow.topLevelAllowedKeys,
          defaultsAllowedKeys: workflow.defaultsAllowedKeys,
          taskAllowedKeys: workflow.taskAllowedKeys,
          taskRequiredKeys: workflow.taskRequiredKeys,
          tasks: invalidTasks,
          taskLocationPrefix: workflow.taskLocationPrefix,
        }),
      ).toThrow(
        new RegExp(
          `${workflow.name}: unknown key "typo_agent".*allowed keys:.*${workflow.taskAllowedKeys.at(-1)}`,
        ),
      );
    });

    test(`${workflow.name} accepts a valid spec`, () => {
      validateSpec({
        workflowName: workflow.name,
        input: workflow.validInput,
        topLevelAllowedKeys: workflow.topLevelAllowedKeys,
        defaultsAllowedKeys: workflow.defaultsAllowedKeys,
        taskAllowedKeys: workflow.taskAllowedKeys,
        taskRequiredKeys: workflow.taskRequiredKeys,
        tasks: workflow.validTasks ?? [workflow.validInput.task ?? workflow.validInput.tasks[0]],
        taskLocationPrefix: workflow.taskLocationPrefix,
      });
    });

    test(`${workflow.name} rejects missing required task keys`, () => {
      const missingKey = workflow.taskRequiredKeys[0];
      if (missingKey === undefined) throw new Error(`${workflow.name} has no required task keys`);
      const validTask =
        workflow.validTasks?.[0] ?? workflow.validInput.task ?? workflow.validInput.tasks?.[0];
      const invalidTask: Record<string, unknown> = { ...validTask };
      delete invalidTask[missingKey];

      expect(() =>
        validateSpec({
          workflowName: workflow.name,
          input: workflow.validInput,
          topLevelAllowedKeys: workflow.topLevelAllowedKeys,
          defaultsAllowedKeys: workflow.defaultsAllowedKeys,
          taskAllowedKeys: workflow.taskAllowedKeys,
          taskRequiredKeys: workflow.taskRequiredKeys,
          tasks: [invalidTask],
          taskLocationPrefix: workflow.taskLocationPrefix,
        }),
      ).toThrow(new RegExp(`${workflow.name}: missing required key "${missingKey}"`));
    });
  }

  test("fix-until-green rejects unknown top-level args keys", () => {
    const workflow = WORKFLOWS.find((item) => item.name === "penumbra-fix-until-green")!;

    expect(() =>
      validateSpec({
        workflowName: workflow.name,
        input: { ...workflow.validInput, unknown_base: "main" },
        topLevelAllowedKeys: workflow.topLevelAllowedKeys,
        defaultsAllowedKeys: workflow.defaultsAllowedKeys,
        taskAllowedKeys: workflow.taskAllowedKeys,
        taskRequiredKeys: workflow.taskRequiredKeys,
        tasks: [workflow.validInput.task],
        taskLocationPrefix: workflow.taskLocationPrefix,
      }),
    ).toThrow(/penumbra-fix-until-green: unknown key "unknown_base" at args/);
  });

  for (const workflow of WORKFLOWS) {
    test(`${workflow.name} invokes validation before agent dispatch`, async () => {
      const result = await runWorkflow(workflow.path, {
        ...workflow.validInput,
        unknown_top_key: true,
      });

      expect(result.error).toBeDefined();
      expect(String(result.error)).toMatch(
        new RegExp(`${workflow.name}: unknown key "unknown_top_key" at args`),
      );
      expect(result.agentCalls).toBe(0);
    });
  }

  test("harness invokes parallel thunks before validation", async () => {
    const source = readFileSync(resolve(".claude/workflows/penumbra-fanout.js"), "utf8");
    const spliced = source.replace(
      "validateSpec({",
      "await parallel([() => agent('PROBE')]);\nvalidateSpec({",
    );
    const root = mkdtempSync(resolve(tmpdir(), "penumbra-harness-probe-"));
    const splicedPath = resolve(root, "probe-fanout.js");
    writeFileSync(splicedPath, spliced);
    const result = await runWorkflow(splicedPath, {});
    rmSync(root, { recursive: true, force: true });
    expect(result.agentCalls).toBeGreaterThan(0);
  });

  for (const workflowName of ["penumbra-fanout", "penumbra-fleet-verify"]) {
    test(`${workflowName} requires top-level tasks during runtime invocation`, async () => {
      const workflow = WORKFLOWS.find((item) => item.name === workflowName)!;

      await expect(invokeWorkflow(workflow.path, {})).rejects.toThrow(
        new RegExp(`${workflowName}: missing required key "tasks" at args; allowed keys:.*tasks`),
      );
    });
  }

  test("penumbra-fanout rejects a scope-less dispatch before any agent call", async () => {
    const result = await runWorkflow(".claude/workflows/penumbra-fanout.js", {
      tasks: [{ message: "do the work" }],
    });

    expect(result.error).toBeDefined();
    expect(String(result.error)).toMatch(/no project scope resolved/);
    expect(result.agentCalls).toBe(0);
  });

  test("penumbra-fanout proceeds once project scope resolves", async () => {
    const scopedInputs = [
      { tasks: [{ message: "do the work" }], repo: "/tmp/penumbra-scope-pin" },
      { tasks: [{ message: "do the work" }], defaults: { project_id: "penumbra" } },
    ];

    for (const scopedInput of scopedInputs) {
      const result = await runWorkflow(".claude/workflows/penumbra-fanout.js", scopedInput);
      expect(result.error).toBeUndefined();
    }
  });

  test("checker parses workflow metadata without invoking constructed functions", () => {
    const source = readFileSync(resolve("scripts/check-workflow-scripts.ts"), "utf8");

    expect(source.split("\n").filter((line) => /new Function\(.*\)\s*\(\)/.test(line))).toEqual([]);
  });

  test("checker requires top-level metadata strings", () => {
    const root = mkdtempSync(resolve(tmpdir(), "penumbra-workflow-check-"));
    const workflowDir = resolve(root, ".claude/workflows");
    mkdirSync(workflowDir, { recursive: true });
    writeFileSync(
      resolve(workflowDir, "invalid.js"),
      `export const meta = {
  phases: [{ name: "nested" }],
  description: "valid description",
};
`,
    );

    const result = Bun.spawnSync({
      cmd: ["bun", resolve("scripts/check-workflow-scripts.ts")],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    rmSync(root, { recursive: true, force: true });

    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("meta.name must be a non-empty string");
  });

  test("checker accepts valid top-level metadata strings", () => {
    const root = mkdtempSync(resolve(tmpdir(), "penumbra-workflow-check-"));
    const workflowDir = resolve(root, ".claude/workflows");
    mkdirSync(workflowDir, { recursive: true });
    writeFileSync(
      resolve(workflowDir, "valid.js"),
      `export const meta = {
  name: "valid workflow",
  description: "valid description",
  phases: [{ name: "nested" }],
};
`,
    );

    const result = Bun.spawnSync({
      cmd: ["bun", resolve("scripts/check-workflow-scripts.ts")],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    rmSync(root, { recursive: true, force: true });

    expect(result.exitCode).toBe(0);
  });

  test("checker passes the current workflow scripts", () => {
    const result = Bun.spawnSync({
      cmd: ["bun", "scripts/check-workflow-scripts.ts"],
      stdout: "pipe",
      stderr: "pipe",
    });

    expect(result.exitCode).toBe(0);
  });
});

describe("isolated_install threading", () => {
  const FANOUT = ".claude/workflows/penumbra-fanout.js";
  const scopedArgs = {
    tasks: [{ message: "do the work" }],
    defaults: { project_id: "penumbra", isolated_install: false },
  };

  test("penumbra-fanout accepts isolated_install in defaults", async () => {
    const result = await runWorkflow(FANOUT, scopedArgs);

    expect(result.error).toBeUndefined();
  });

  test("penumbra-fanout dispatch spec carries isolated_install literal false", async () => {
    const { prompts } = await runWorkflowCapturingPrompts(FANOUT, scopedArgs);

    expect(parseDispatchSpec(prompts[0] ?? "").isolated_install).toBe(false);
  });

  test("penumbra-fanout protocol step 2 names isolated_install for the dispatch proxy", async () => {
    const { prompts } = await runWorkflowCapturingPrompts(FANOUT, scopedArgs);

    const step2 = String(prompts[0] ?? "")
      .split("\n")
      .find((line) => line.startsWith("2. Call mcp__penumbra__chain_start"));
    expect(step2 ?? "").toContain("isolated_install");
  });

  test("penumbra-fix-until-green forwards defaults.isolated_install to penumbra-fanout", async () => {
    const { workflowCalls, error } = await runWorkflowCapturingPrompts(
      ".claude/workflows/penumbra-fix-until-green.js",
      {
        task: { message: "do the work" },
        check: "true",
        defaults: { isolated_install: false, caller_cwd: "/abs/path" },
      },
    );

    expect(error).toBeUndefined();
    const fanout = workflowCalls.find((call) => call.name === "penumbra-fanout");
    expect(fanout).toBeDefined();
    expect(
      (fanout!.args as { defaults?: Record<string, unknown> }).defaults?.isolated_install,
    ).toBe(false);
  });

  test("penumbra-swarm forwards defaults.isolated_install to penumbra-fanout", async () => {
    const { workflowCalls, error } = await runWorkflowCapturingPrompts(
      ".claude/workflows/penumbra-swarm.js",
      { goal: "ship it", defaults: { isolated_install: false, project_id: "penumbra" } },
    );

    expect(error).toBeUndefined();
    const fanout = workflowCalls.find((call) => call.name === "penumbra-fanout");
    expect(fanout).toBeDefined();
    expect(
      (fanout!.args as { defaults?: Record<string, unknown> }).defaults?.isolated_install,
    ).toBe(false);
  });

  test("penumbra-fix-until-green still rejects isolated_install at task level", async () => {
    const result = await runWorkflow(".claude/workflows/penumbra-fix-until-green.js", {
      task: { message: "do the work", isolated_install: false },
      check: "true",
    });

    // fix-until-green's per-round dispatch task is a literal object that never
    // spreads `task`, so accepting the key here would silently drop it — the
    // loud rejection is the contract, not a gap.
    expect(result.error).toBeDefined();
    expect(String(result.error)).toMatch(
      /penumbra-fix-until-green: unknown key "isolated_install" at task/,
    );
    expect(result.agentCalls).toBe(0);
  });

  test("penumbra-fleet-verify interpolates isolated_install=false into the dispatch prompt", async () => {
    const { prompts, error } = await runWorkflowCapturingPrompts(
      ".claude/workflows/penumbra-fleet-verify.js",
      {
        tasks: [{ name: "one", dispatchPrompt: "do the work", isolated_install: false }],
        repo: "/abs/repo",
      },
    );

    expect(error).toBeUndefined();
    expect(prompts[0] ?? "").toContain("isolated_install=false");
  });

  test("penumbra-fleet-verify omits isolated_install from the prompt when not passed", async () => {
    const { prompts, error } = await runWorkflowCapturingPrompts(
      ".claude/workflows/penumbra-fleet-verify.js",
      { tasks: [{ name: "one", dispatchPrompt: "do the work" }], repo: "/abs/repo" },
    );

    expect(error).toBeUndefined();
    expect(prompts[0] ?? "").not.toContain("isolated_install");
  });
});

// Workflow-local vocabulary that is legal in an allowlist but is not a
// chain_start param name. A key absent from ChainStartInputShape AND from this
// set (after alias resolution) is a typo that chain_start would silently ignore.
const WORKFLOW_LOCAL_KEYS = new Set([
  // orchestration args consumed by the script itself, never forwarded
  "tasks",
  "task",
  "agents",
  "defaults",
  "repo",
  "goal",
  "maxTasks",
  "check",
  "rubric",
  "parityCheck",
  "escalateTo",
  "verifyCheck",
  "maxRounds",
  "base",
  "agentType",
  "dispatcherModel",
  "plannerModel",
  "graderModel",
  "verifierModel",
  "judgeModel",
  "scope",
  "exclude",
  "candidates",
  "fixAgent",
  "maxFixRounds",
  "dryRunPlan",
  "finderModel",
  "seedCandidates",
  // display-name fallbacks resolved to task_name before dispatch
  "label",
  "name",
  "title",
  // swarm planner justification, stripped before the fanout call
  "rationale",
  // proxy-behavior keys: consumed by the dispatch prompt, not chain_start params
  "timeout_ms",
  "response_mode",
  // message is a real chain_start param but also the swarm planner field name
  "message",
  // fleet-verify: verifier checklist text, never dispatched
  "verifyChecklist",
]);

// camelCase (or otherwise divergent) workflow vocabulary mapped onto the real
// chain_start param it is interpolated as. penumbra-fleet-verify's public arg
// shape is documented camelCase and must not be renamed.
const KEY_ALIASES: Record<string, string> = {
  dispatchPrompt: "message",
  taskClass: "task_class",
  branchBase: "branch_base",
  agent: "initial_agent",
};

// The exact set of chain_start params no workflow expresses, each with a reason.
const NOT_EXPOSED: Record<string, string> = {
  open_pr_on_review: "outward action; a maxRounds loop would open N PRs; no blocked caller",
  tool_free: "no blocked caller — add on evidence",
  conversation_id:
    "every script starts a NEW chain and polls by the returned id; a caller-supplied id fuses N fanout tasks into one conversation and makes chain_get_response attribute another worker's answer to this task",
  parent_handoff_id:
    "inherits isolated_install: true per chains.ts resolveIsolatedInstall — re-introduces this very trap",
  workload: "alias for task_type; one spelling only",
  dispatch_kind: "self-written telemetry; a caller-stamped kind corrupts agent_performance",
  workflow_run_id: "server-issued exemption token per chain-start.ts — never allowlist",
  long_lived_agent_id: "server-issued identity",
  long_lived_tick_id: "server-issued identity",
  permission_profile:
    "native workflows set it via ctx.dispatch internally; no script caller — add on evidence",
  isolation_requirement:
    "daemon-side contract: chain_start derives it from the caller's ambient handoff; a script that self-assigns it would break the isolation raise-only guarantee",
  expiring_credit:
    "a platform project-policy withhold; no script caller, and hops under a withheld dispatch inherit it daemon-side — add on evidence",
};
const NOT_EXPOSED_EXPECTED_SIZE = 12;

const ALLOWLIST_NAMES = ["topLevelAllowedKeys", "defaultsAllowedKeys", "taskAllowedKeys"] as const;

function allowlistKeysFromSource(): Array<{ workflow: string; name: string; key: string }> {
  const rows: Array<{ workflow: string; name: string; key: string }> = [];
  for (const workflow of WORKFLOWS) {
    for (const name of ALLOWLIST_NAMES) {
      for (const key of readNamedArray(workflow.path, name) ?? []) {
        rows.push({ workflow: workflow.name, name, key });
      }
    }
  }
  return rows;
}

describe("workflow allowlists vs chain_start schema", () => {
  const CHAIN_START_KEYS = new Set(Object.keys(ChainStartInputShape));

  for (const workflow of WORKFLOWS) {
    test(`${workflow.name} fixture allowlists match the script source verbatim`, () => {
      for (const name of ALLOWLIST_NAMES) {
        const source = readNamedArray(workflow.path, name);
        const fixture = workflow[name] as string[] | undefined;
        if (fixture === undefined) {
          expect(
            source,
            `${workflow.name} declares ${name} in source but the WORKFLOWS fixture lacks it`,
          ).toBeNull();
          continue;
        }
        expect(
          source,
          `${workflow.name} fixture lists ${name} but the script does not declare it`,
        ).not.toBeNull();
        expect(source).toEqual(fixture);
      }
    });
  }

  test("KEY_ALIASES targets are real chain_start params", () => {
    for (const [alias, target] of Object.entries(KEY_ALIASES)) {
      expect(CHAIN_START_KEYS.has(target), `KEY_ALIASES.${alias} -> ${target}`).toBe(true);
    }
  });

  test("every allowlist key resolves to a chain_start param, an alias, or a declared local key", () => {
    const unknown: string[] = [];
    for (const row of allowlistKeysFromSource()) {
      if (CHAIN_START_KEYS.has(row.key)) continue;
      if (Object.hasOwn(KEY_ALIASES, row.key)) continue;
      if (WORKFLOW_LOCAL_KEYS.has(row.key)) continue;
      unknown.push(
        `${row.workflow} ${row.name} key "${row.key}" is not a chain_start param, a KEY_ALIASES alias, or a WORKFLOW_LOCAL_KEYS member — a typo here is silently ignored by chain_start`,
      );
    }
    expect(unknown).toEqual([]);
  });

  test("every chain_start param is exposed by a workflow or ledgered in NOT_EXPOSED", () => {
    const exposed = new Set<string>();
    for (const row of allowlistKeysFromSource()) {
      exposed.add(Object.hasOwn(KEY_ALIASES, row.key) ? KEY_ALIASES[row.key]! : row.key);
    }

    const problems: string[] = [];
    for (const key of CHAIN_START_KEYS) {
      if (!exposed.has(key) && !Object.hasOwn(NOT_EXPOSED, key)) {
        problems.push(
          `chain_start param '${key}' is neither exposed by any workflow nor in NOT_EXPOSED — expose it, or add it with a one-line reason and bump NOT_EXPOSED_EXPECTED_SIZE.`,
        );
      }
    }
    for (const key of Object.keys(NOT_EXPOSED)) {
      if (!CHAIN_START_KEYS.has(key)) {
        problems.push(
          `NOT_EXPOSED entry '${key}' is no longer a chain_start param — remove it and shrink NOT_EXPOSED_EXPECTED_SIZE.`,
        );
      } else if (exposed.has(key)) {
        problems.push(
          `NOT_EXPOSED entry '${key}' is now exposed by a workflow — remove it and shrink NOT_EXPOSED_EXPECTED_SIZE.`,
        );
      }
    }
    expect(problems).toEqual([]);
    expect(Object.keys(NOT_EXPOSED).length).toBe(NOT_EXPOSED_EXPECTED_SIZE);
  });
});

describe("task key forwarding", () => {
  const TASK_KEY_IGNORED: Record<string, Record<string, string>> = {
    "penumbra-fanout": {
      label: "display-name fallback resolved to task_name before dispatch",
      name: "display-name fallback resolved to task_name before dispatch",
      title: "display-name fallback resolved to task_name before dispatch",
      caller_cwd:
        "fanout resolves project scope from project_id in preference to caller_cwd; when a task carries project_id, caller_cwd is intentionally omitted from the dispatch spec",
    },
    "penumbra-fleet-verify": {
      label: "display-name fallback resolved to task_name in the dispatch STEP-1 line",
      name: "display-name fallback resolved to task_name in the dispatch STEP-1 line",
      title: "display-name fallback resolved to task_name in the dispatch STEP-1 line",
      verifyChecklist:
        "verifier checklist text consumed in the stage-2 verify prompt, not the dispatch STEP-1",
    },
    "penumbra-fix-until-green": {
      label: "display-name fallback resolved to task_name before the fanout call",
      name: "display-name fallback resolved to task_name before the fanout call",
      title: "display-name fallback resolved to task_name before the fanout call",
    },
    "penumbra-loop-discover-to-green": {
      label: "loop hardcodes the implementation task label; not a caller-supplied value",
      name: "display-name fallback on a generated task; the generated task uses title for task_name",
      title:
        "display-name fallback on a generated task; the generated task uses title for task_name",
    },
    "penumbra-swarm": {
      rationale: "planner justification, stripped before the fanout call",
    },
    "penumbra-tournament": {},
  };
  const TASK_KEY_IGNORED_EXPECTED_SIZE = 15;

  function forwardingValue(key: string): unknown {
    switch (key) {
      case "message":
      case "dispatchPrompt":
        return "fwd-message";
      case "label":
        return "fwd-label";
      case "name":
        return "fwd-name";
      case "title":
        return "fwd-title";
      case "task_name":
        return "fwd-task_name";
      case "branch_type":
        return "fwd-branch";
      case "initial_agent":
      case "agent":
        return "fwd-initial_agent";
      case "task_class":
      case "taskClass":
        return "TRIVIAL";
      case "task_type":
        return "health_check";
      case "trust_mode":
        return "config";
      case "use_worktree":
        return true;
      case "max_hops":
        return 99;
      case "timeout_ms":
        return 12345;
      case "branch_base":
      case "branchBase":
        return "fwd-branch_base";
      case "response_mode":
        return "none";
      case "project_id":
        return "fwd-project_id";
      case "caller_cwd":
        return "/tmp/fwd-caller_cwd";
      case "isolated_install":
        return false;
      case "rationale":
        return "fwd-rationale";
      case "verifyChecklist":
        return "fwd-verifyChecklist";
      default:
        throw new Error(`no forwarding value defined for key "${key}"`);
    }
  }

  function buildAllKeysTask(keys: string[]): Record<string, unknown> {
    const task: Record<string, unknown> = {};
    for (const key of keys) {
      task[key] = forwardingValue(key);
    }
    return task;
  }

  function fanoutCall(calls: Array<{ name: string; args: unknown }>) {
    return calls.find((c) => c.name === "penumbra-fanout");
  }

  function dispatchSpecFromPrompt(prompt: string): Record<string, unknown> {
    const m = prompt.match(/```dispatch\n([\s\S]*?)\n```/);
    if (!m || !m[1]) throw new Error("no ```dispatch fence in prompt");
    return JSON.parse(m[1]) as Record<string, unknown>;
  }

  function messageFromFanoutPrompt(prompt: string): string | undefined {
    const m = prompt.match(/## Task message[\s\S]*?\n([\s\S]*?)\n\nProtocol:/);
    return m ? m[1] : undefined;
  }

  function assertValueInOutput(
    workflow: (typeof WORKFLOWS)[number],
    key: string,
    value: unknown,
    prompts: string[],
    workflowCalls: Array<{ name: string; args: unknown }>,
  ) {
    if (workflow.name === "penumbra-fanout") {
      const spec = dispatchSpecFromPrompt(prompts[0] ?? "");
      if (key === "message") {
        const message = messageFromFanoutPrompt(prompts[0] ?? "");
        expect(message ?? "").toContain(String(value));
        return;
      }
      expect(spec[key]).toEqual(value);
      return;
    }

    if (workflow.name === "penumbra-fleet-verify") {
      const prompt = prompts[0] ?? "";
      if (key === "dispatchPrompt") {
        const contract = prompt.match(
          /--- CONTRACT \(verbatim\) ---\n([\s\S]*?)\n--- END CONTRACT ---/,
        );
        expect(contract?.[1] ?? "").toBe(value as string);
        return;
      }
      if (key === "isolated_install") {
        expect(prompt).toContain(`isolated_install=${value}`);
        return;
      }
      expect(prompt).toContain(String(value));
      return;
    }

    const fanout = fanoutCall(workflowCalls);
    expect(fanout, `${workflow.name} should call penumbra-fanout`).toBeDefined();
    const args = fanout!.args as {
      tasks?: Array<Record<string, unknown>>;
      defaults?: Record<string, unknown>;
    };
    const haystack = JSON.stringify(args);

    if (key === "message") {
      const taskMessage = args.tasks?.[0]?.message;
      expect(typeof taskMessage).toBe("string");
      expect(String(taskMessage)).toContain(String(value));
      return;
    }
    if (key === "use_worktree") {
      expect(args.tasks?.[0]?.use_worktree ?? args.defaults?.use_worktree).toBe(value);
      return;
    }
    if (key === "isolated_install") {
      expect(args.tasks?.[0]?.isolated_install ?? args.defaults?.isolated_install).toBe(value);
      return;
    }

    const jsonValue = JSON.stringify(value);
    const keyValue = `"${key}":${jsonValue}`;
    expect(haystack).toContain(keyValue);
  }

  function buildForwardingInput(
    workflow: (typeof WORKFLOWS)[number],
    task: Record<string, unknown>,
    agentStub: (prompt: string, options?: Record<string, unknown>) => Promise<unknown>,
  ): { args: unknown; agentStub: typeof agentStub } {
    if (workflow.name === "penumbra-fanout") {
      return { args: { tasks: [task], repo: "/tmp/pen" }, agentStub };
    }
    if (workflow.name === "penumbra-fleet-verify") {
      return { args: { tasks: [task], repo: "/tmp/pen" }, agentStub };
    }
    if (workflow.name === "penumbra-fix-until-green") {
      return { args: { task, check: "true", repo: "/tmp/pen" }, agentStub };
    }
    if (workflow.name === "penumbra-tournament") {
      const agent = String(task.initial_agent ?? "executor");
      task.label = `compete:${agent}`;
      return { args: { task, agents: [agent], repo: "/tmp/pen" }, agentStub };
    }
    if (workflow.name === "penumbra-swarm") {
      const stub: typeof agentStub = async (_prompt, options) => {
        if (options?.label === "plan") return { tasks: [task] };
        return {
          tasks: [{ task_class: "STANDARD", task_type: "implement_small", message: "stub" }],
        };
      };
      return {
        args: {
          goal: "ship it",
          defaults: { project_id: "fwd-project_id", caller_cwd: "/tmp/fwd-caller_cwd" },
        },
        agentStub: stub,
      };
    }
    if (workflow.name === "penumbra-loop-discover-to-green") {
      const defaults: Record<string, unknown> = {};
      for (const k of Object.keys(task)) {
        if (
          k !== "label" &&
          k !== "name" &&
          k !== "title" &&
          k !== "task_name" &&
          k !== "initial_agent" &&
          k !== "branch_base" &&
          k !== "message"
        ) {
          defaults[k] = task[k];
        }
      }
      const stub: typeof agentStub = async (_prompt, options) => {
        if (options?.label === "plan") {
          return {
            summary: "summary",
            files: "files",
            check_command: "bun test",
            spec: task.message,
          };
        }
        return {
          tasks: [{ task_class: "STANDARD", task_type: "implement_small", message: "stub" }],
        };
      };
      return {
        args: {
          repo: "/tmp/pen",
          seedCandidates: [
            {
              title: task.task_name,
              severity: "MEDIUM",
              file: "src/x.ts:1",
              why_real: "it breaks",
              fix_sketch: "fix it",
              suggested_check: "bun test",
              confidence: "high",
            },
          ],
          fixAgent: task.initial_agent,
          base: task.branch_base,
          defaults,
        },
        agentStub: stub,
      };
    }
    throw new Error(`no forwarding input builder for ${workflow.name}`);
  }

  for (const workflow of WORKFLOWS) {
    test(`${workflow.name} forwards every taskAllowedKey or documents why it is ignored`, async () => {
      const keys = readNamedArray(workflow.path, "taskAllowedKeys") ?? [];
      const task = buildAllKeysTask(keys);
      const { args, agentStub } = buildForwardingInput(workflow, task, async () => ({
        tasks: [{ task_class: "STANDARD", task_type: "implement_small", message: "stub" }],
      }));

      const { prompts, workflowCalls, error } = await runWorkflowCapturingPrompts(
        workflow.path,
        args,
        agentStub,
      );
      expect(error).toBeUndefined();

      const ignored = TASK_KEY_IGNORED[workflow.name] ?? {};
      for (const key of keys) {
        if (Object.hasOwn(ignored, key)) continue;
        assertValueInOutput(workflow, key, task[key], prompts, workflowCalls);
      }
    });
  }

  test("TASK_KEY_IGNORED size matches expected", () => {
    const total = Object.values(TASK_KEY_IGNORED).reduce(
      (sum, map) => sum + Object.keys(map).length,
      0,
    );
    expect(total).toBe(TASK_KEY_IGNORED_EXPECTED_SIZE);
  });
});
