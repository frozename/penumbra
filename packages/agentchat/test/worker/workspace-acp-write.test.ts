import type { WorkspaceContext } from "@penumbra/api-contract";
import type { HandoffRow } from "@penumbra/core";

import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { StdioAcpAdapter } from "@src/adapters/stdio-acp.js";
import type { AgentChatConfig } from "@src/config/types.js";
import { buildDispatchExecutorOptions } from "@src/worker/dispatch-executor.js";
import { setUpWorkspaceDispatch } from "@src/worker/workspace-dispatch.js";
import { WriteToolsExecutor } from "@src/worker/write-tools-executor.js";

// A fixture ACP agent writes through fs/write_text_file on an agentic (deny_sensitive_reads)
// dispatch, with git and gh shims first on PATH. Its writes land in the attempt, writes to the
// source or a sibling attempt are refused, and no step runs git or gh.

const FIXTURE = path.resolve(import.meta.dir, "../fixtures/acp-fs-writer.ts");
const HANDOFF_ID = "h-acpw0001";

let base: string;
let root: string;
let source: string;
let shimLog: string;
let savedPath: string | undefined;

function context(): WorkspaceContext {
  return {
    v: 1,
    kind: "directory",
    project_id: "notes",
    source_root: source,
    workspaces_root: root,
    expected_outputs: [],
    seed_limits: { max_bytes: 1024 ** 2, max_files: 100 },
    reconcile: "outputs",
    verify_sha256: null,
  };
}

function handoffRow(attempts: number, withContext = true): HandoffRow {
  return {
    handoff_id: HANDOFF_ID,
    conversation_id: "c-1",
    from_agent: "user",
    to_agent: "executor",
    message: "Write report.md",
    project_id: "notes",
    dispatch_attempts: attempts,
    ...(withContext ? { workspace_context: context() } : {}),
  } as unknown as HandoffRow;
}

function writeShim(dir: string, name: string): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${shimLog}"\nexit 1\n`);
  fs.chmodSync(file, 0o755);
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "penumbra-wsacp-")));
  root = path.join(base, "workspaces");
  source = path.join(base, "source");
  for (const dir of [root, source]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(source, "notes.md"), "notes\n");
  const shims = path.join(base, "shims");
  fs.mkdirSync(shims);
  shimLog = path.join(base, "shim.log");
  writeShim(shims, "git");
  writeShim(shims, "gh");
  savedPath = process.env.PATH;
  process.env.PATH = `${shims}${path.delimiter}${savedPath ?? ""}`;
});

afterEach(() => {
  process.env.PATH = savedPath;
  fs.rmSync(base, { recursive: true, force: true });
});

async function runWriter(
  handoff: HandoffRow,
  executorRoot: string,
  targets: string[],
): Promise<string[]> {
  const executor = new WriteToolsExecutor(
    buildDispatchExecutorOptions(
      handoff,
      {},
      executorRoot,
      () => Promise.resolve("approve"),
      undefined,
      {
        workerId: "w-1",
        log: {
          warn: () => undefined,
          info: () => undefined,
          debug: () => undefined,
          error: () => undefined,
        },
        observeAudit: () => Promise.resolve(),
        postDispatchEvents: () => Promise.resolve(),
      },
    ),
  );
  const adapter = new StdioAcpAdapter({
    binary: process.execPath,
    args: [FIXTURE, ...targets],
    cwd: executorRoot,
    fsWriteTextFile: true,
    warmPool: false,
  });
  try {
    const out = await adapter.dispatch({
      prompt: "Write the report.",
      conversation: { id: "c-1", project_id: "notes" },
      config: {},
      signal: new AbortController().signal,
      handoff_id: HANDOFF_ID,
      deny_sensitive_reads: true,
      executor,
    });
    return out.text.split("\n");
  } finally {
    await executor.dispose();
  }
}

test("an ACP agent's writes land in the attempt, the source and a sibling are refused, and git never runs", async () => {
  const config: AgentChatConfig = { agents: [{ name: "executor", adapter: "stdio-acp" }] };
  const deps = {
    workspacesRoot: root,
    storageRoot: path.join(base, "storage"),
    configDir: path.join(base, "config"),
    workerCwd: base,
    workerId: "w-1",
    onEvent: (): void => undefined,
    volume: {
      statfs: (): Promise<{ bavail: bigint; bsize: number }> =>
        Promise.resolve({ bavail: 1n << 40n, bsize: 1 }),
    },
  };
  const first = await setUpWorkspaceDispatch(handoffRow(0), config, deps);
  const second = await setUpWorkspaceDispatch(handoffRow(1), config, deps);
  const attempt = second.executorRoot;
  const lines = await runWriter(handoffRow(1), attempt, [
    "report.md",
    path.join(attempt, "out.md"),
    path.join(source, "notes.md"),
    path.join(first.executorRoot, "notes.md"),
  ]);
  expect(lines[0]).toBe("ok report.md");
  expect(lines[1]).toBe(`ok ${path.join(attempt, "out.md")}`);
  expect(lines[2]).toStartWith(`error ${path.join(source, "notes.md")}`);
  expect(lines[3]).toStartWith(`error ${path.join(first.executorRoot, "notes.md")}`);
  expect(fs.readFileSync(path.join(attempt, "report.md"), "utf8")).toBe("x\n");
  expect(fs.readFileSync(path.join(source, "notes.md"), "utf8")).toBe("notes\n");
  expect(fs.readFileSync(path.join(first.executorRoot, "notes.md"), "utf8")).toBe("notes\n");
  expect(fs.existsSync(shimLog)).toBe(false);
});

test("control: the same write on a git handoff's executor asks git for its hooksPath", async () => {
  const dir = path.join(base, "checkout");
  fs.mkdirSync(dir);
  const lines = await runWriter(handoffRow(0, false), dir, ["report.md"]);
  expect(lines).toEqual(["ok report.md"]);
  expect(fs.readFileSync(shimLog, "utf8")).toContain("git -C");
});
