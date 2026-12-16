import type { execFile as nodeExecFile } from "node:child_process";

import { expect, mock, test } from "bun:test";

import {
  type AutocommitDeps,
  autocommitOnChainEnd,
  autocommitRequiresAgentic,
} from "@src/worker/autocommit-on-chain-end.js";

const HID = "11111111-2222-3333-4444-555555555555";

// Bun's mock() loses the concrete arg tuple across the cast; laundering
// helpers keep each assertion typed (same pattern as
// autocommit-brief-commit-message.test.ts).
function mockCalls<T extends readonly unknown[] = unknown[]>(fn: unknown): T[] {
  return (fn as { mock: { calls: T[] } }).mock.calls;
}

function asExecFile(fn: ReturnType<typeof mock>): typeof nodeExecFile {
  return fn as unknown as typeof nodeExecFile;
}

function makeGitExecFile(): ReturnType<typeof mock> {
  return mock((_cmd: string, args: string[]) => {
    if (args.includes("status")) return Promise.resolve({ stdout: " M src/a.ts\n", stderr: "" });
    if (args.includes("rev-parse")) return Promise.resolve({ stdout: "abc123\n", stderr: "" });
    return Promise.resolve({ stdout: "", stderr: "" });
  });
}

function makeDeps(
  execFile: ReturnType<typeof mock>,
  over: Partial<AutocommitDeps> = {},
): AutocommitDeps {
  return { execFile: asExecFile(execFile), log: { warn: mock(), debug: mock() }, ...over };
}

function commitCallArgs(execFile: ReturnType<typeof mock>): string[] {
  const call = mockCalls<[string, string[]]>(execFile).find((c) => c[1].includes("commit"));
  if (!call) throw new Error("expected a git commit call");
  return call[1];
}

test("agentic autocommit commits with hooks disabled", async () => {
  const execFile = makeGitExecFile();
  const result = await autocommitOnChainEnd(
    { handoff_id: HID, conversation_id: "c1", to_agent: "seat-a" },
    { path: "/wt" },
    makeDeps(execFile, { agentic: true }),
  );

  expect(result.committed).toBe(true);
  const args = commitCallArgs(execFile);
  expect(args).toContain("--no-verify");
  const configIndex = args.indexOf("-c");
  expect(configIndex).toBeGreaterThanOrEqual(0);
  expect(args[configIndex + 1]).toBe("core.hooksPath=/dev/null");
  // The -c override is a global option: it must precede the commit subcommand.
  expect(configIndex).toBeLessThan(args.indexOf("commit"));
});

test("non-agentic autocommit commit argv is unchanged", async () => {
  const execFile = makeGitExecFile();
  await autocommitOnChainEnd(
    { handoff_id: HID, conversation_id: "c1", to_agent: "seat-a" },
    { path: "/wt" },
    makeDeps(execFile),
  );

  const args = commitCallArgs(execFile);
  expect(args).not.toContain("--no-verify");
  expect(args).not.toContain("-c");
  expect(args.slice(0, 4)).toEqual(["-C", "/wt", "commit", "-m"]);
});

test("the autocommit agentic flag is true when either the seat config or the claim requires deny_sensitive", () => {
  expect(autocommitRequiresAgentic("deny_sensitive", undefined)).toBe(true);
  expect(autocommitRequiresAgentic(undefined, "deny_sensitive")).toBe(true);
  expect(autocommitRequiresAgentic("deny_sensitive", "deny_sensitive")).toBe(true);
  expect(autocommitRequiresAgentic(undefined, undefined)).toBe(false);
  expect(autocommitRequiresAgentic(undefined, null)).toBe(false);
});

test("agentic autocommit leaves git add calls unchanged", async () => {
  const execFile = makeGitExecFile();
  await autocommitOnChainEnd(
    { handoff_id: HID, conversation_id: "c1", to_agent: "seat-a" },
    { path: "/wt" },
    makeDeps(execFile, { agentic: true }),
  );

  const calls = mockCalls<[string, string[]]>(execFile);
  const addCall = calls.find((c) => c[1].includes("add"));
  if (!addCall) throw new Error("expected a git add call");
  expect(addCall[1]).toEqual(["-C", "/wt", "add", "--", "src/a.ts"]);
});
