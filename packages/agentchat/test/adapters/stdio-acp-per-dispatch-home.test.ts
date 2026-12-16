import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAcpWarmPool } from "@src/adapters/acp-warm-pool.js";
import { createStdioAcpAdapter } from "@src/adapters/registry.js";
import { StdioAcpClient } from "@src/adapters/stdio-acp-client.js";
import type { StartStdioAcpServerOptions, StdioAcpHandle } from "@src/adapters/stdio-acp-server.js";
import { StdioAcpAdapter } from "@src/adapters/stdio-acp.js";
import { AgentConfigSchema } from "@src/config/types.js";
import type { Adapter, DispatchInput } from "@src/sdk/adapter.js";

import {
  makeMockAcpHandle,
  makeStandardClientRequest,
  type MockAcpHandle,
} from "../helpers/stdio-acp-fixtures.js";

/**
 * Included-inference seat concurrency proof. A fake ACP child speaks the
 * newline JSON-RPC wire over stdio and, per prompt turn, records where it
 * wrote: an activity log in the child cwd and a session-state line under
 * $HOME/sessions — the two seat-HOME locations a real Pi child mutates.
 * Two dispatches on one seat config must never share either location once
 * per_dispatch_home is on, and the default (off) behaviour stays byte-
 * identical to the shared seat home.
 */

const FAKE_ACP_CHILD = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const reportDir = process.env.FAKE_ACP_REPORT_DIR ?? "";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const reply = createInterface({ input: process.stdin });
for await (const line of reply) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if (msg.id === undefined || typeof msg.method !== "string") continue;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + crypto.randomUUID() } });
  } else if (msg.method === "session/prompt") {
    const tag = msg.params?.prompt?.[0]?.text ?? "untagged";
    await new Promise((resolve) => setTimeout(resolve, 200));
    const home = process.env.HOME ?? process.cwd();
    appendFileSync(join(process.cwd(), "activity.log"), tag + "\\n");
    appendFileSync(join(home, "sessions", "session-state.jsonl"), tag + "\\n");
    // Snapshot the writes into the report: the per-dispatch home is removed
    // when the dispatch ends, before the test can inspect it.
    writeFileSync(
      join(reportDir, tag + ".json"),
      JSON.stringify({
        cwd: process.cwd(),
        home,
        activity: readFileSync(join(process.cwd(), "activity.log"), "utf8"),
        sessionState: readFileSync(join(home, "sessions", "session-state.jsonl"), "utf8"),
      }),
    );
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
}
`;

interface ChildReport {
  cwd: string;
  home: string;
  activity: string;
  sessionState: string;
}

function setupSeatHome(): { root: string; script: string } {
  const root = mkdtempSync(join(tmpdir(), "pdh-seat-"));
  const script = join(root, "fake-acp-child.ts");
  writeFileSync(script, FAKE_ACP_CHILD);
  for (const dir of ["work", "sessions", "profile", "reports"]) {
    mkdirSync(join(root, dir));
  }
  return { root, script };
}

function seatOptions(root: string, script: string): Record<string, unknown> {
  return {
    binary: process.execPath,
    args: [script],
    cwd: join(root, "work"),
    env: {
      HOME: root,
      PATH: "/usr/bin:/bin",
      FAKE_ACP_REPORT_DIR: join(root, "reports"),
    },
  };
}

async function runDispatch(adapter: Adapter, tag: string, handoffPrefix = "pdh"): Promise<void> {
  const input: DispatchInput = {
    prompt: tag,
    conversation: { id: "conv-" + tag, project_id: null },
    config: {},
    signal: new AbortController().signal,
    handoff_id: handoffPrefix + "-" + tag,
  };
  const output = await adapter.dispatch(input);
  expect(output.text).toBe("");
}

function readReport(root: string, tag: string): ChildReport {
  return JSON.parse(readFileSync(join(root, "reports", tag + ".json"), "utf8")) as ChildReport;
}

describe("stdio-acp per_dispatch_home (#included-inference concurrency)", () => {
  test("off (default): two concurrent sessions write the same shared seat-home files", async () => {
    const { root, script } = setupSeatHome();
    try {
      const adapter = createStdioAcpAdapter(seatOptions(root, script));
      await Promise.all([runDispatch(adapter, "alpha"), runDispatch(adapter, "beta")]);

      const a = readReport(root, "alpha");
      const b = readReport(root, "beta");
      // Both children ran in the same cwd under the same HOME: one shared
      // mutable activity log and one shared session-state file.
      expect(a.cwd).toBe(b.cwd);
      expect(a.home).toBe(b.home);
      const activity = readFileSync(join(root, "work", "activity.log"), "utf8")
        .trim()
        .split("\n")
        .sort();
      expect(activity).toEqual(["alpha", "beta"]);
      const sessionState = readFileSync(
        join(root, "sessions", "session-state.jsonl"),
        "utf8",
      ).trim();
      expect(sessionState.split("\n").sort()).toEqual(["alpha", "beta"]);
      expect(readdirSync(root).filter((name) => name.startsWith("dispatch-home-"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("on: per-dispatch homes isolate every child write and are removed afterwards", async () => {
    const { root, script } = setupSeatHome();
    try {
      const adapter = createStdioAcpAdapter({
        ...seatOptions(root, script),
        per_dispatch_home: true,
      });
      await Promise.all([runDispatch(adapter, "alpha"), runDispatch(adapter, "beta")]);

      const a = readReport(root, "alpha");
      const b = readReport(root, "beta");
      expect(a.home).not.toBe(b.home);
      expect(a.cwd).not.toBe(b.cwd);
      for (const [tag, report] of [
        ["alpha", a],
        ["beta", b],
      ] as const) {
        // Each dispatch home is a unique subdirectory of the seat home, and
        // the child cwd sits inside that dispatch's own home.
        expect(a.home.startsWith(root)).toBe(true);
        expect(report.home).toMatch(/dispatch-home-[^/]+$/u);
        // The homes are already removed by assertion time, so tie the child's
        // (realpath'd) cwd to this dispatch's home by the unique mkdtemp suffix.
        const homeBase = report.home.slice(report.home.lastIndexOf("/") + 1);
        expect(report.cwd).toContain("/" + homeBase + "/");
        // Only this session's writes landed in its own home and cwd.
        expect(report.sessionState.trim()).toBe(tag);
        expect(report.activity.trim()).toBe(tag);
      }
      // The shared seat-home state stayed untouched.
      expect(existsSync(join(root, "work", "activity.log"))).toBe(false);
      expect(existsSync(join(root, "sessions", "session-state.jsonl"))).toBe(false);
      // Both per-dispatch homes were cleaned up at the end of the dispatches.
      expect(readdirSync(root).filter((name) => name.startsWith("dispatch-home-"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("on: the warm pool never reuses a process frozen to one dispatch home", async () => {
    const { root } = setupSeatHome();
    const spawns: (Record<string, string> | undefined)[] = [];
    const handles: MockAcpHandle[] = [];
    const startServer = (opts: StartStdioAcpServerOptions): Promise<StdioAcpHandle> => {
      spawns.push(opts.env);
      const handle = makeMockAcpHandle();
      handles.push(handle);
      return Promise.resolve(handle);
    };
    try {
      const adapter = createWarmGatedAdapter(root, startServer);
      await runDispatch(adapter, "alpha", "pdh-warm");
      await runDispatch(adapter, "beta", "pdh-warm");
      expect(spawns).toHaveLength(2);
      expect(handles).toHaveLength(2);
      expect(spawns[0]?.HOME).not.toBe(spawns[1]?.HOME);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AgentConfigSchema accepts per_dispatch_home on stdio-acp seats", () => {
    const seat = AgentConfigSchema.parse({
      name: "included-fixture",
      adapter: "stdio-acp",
      options: { binary: "/usr/bin/true", per_dispatch_home: true },
    });
    expect(seat.options.per_dispatch_home).toBe(true);
  });
});

function createWarmGatedAdapter(
  root: string,
  startServer: (opts: StartStdioAcpServerOptions) => Promise<StdioAcpHandle>,
): StdioAcpAdapter {
  // Constructed directly (not via the registry) to inject the warm pool plus
  // a stubbed spawn; the registry always wires the real one.
  return new StdioAcpAdapter(
    {
      binary: process.execPath,
      cwd: join(root, "work"),
      env: { HOME: root, FAKE_ACP_REPORT_DIR: join(root, "reports") },
      warmPool: true,
      perDispatchHome: true,
    },
    {
      startServer,
      createClient: (handle: StdioAcpHandle): StdioAcpClient => {
        const client = new StdioAcpClient({ stdin: handle.stdin, stdout: handle.stdout });
        client.request = makeStandardClientRequest();
        return client;
      },
      pool: createAcpWarmPool(),
    },
  );
}
