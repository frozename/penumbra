import type { Attribution } from "@penumbra/api-contract";

import { describe, expect, it, vi } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { McpServerStdio } from "@src/adapters/acp-types.js";
import { StdioAcpClient } from "@src/adapters/stdio-acp-client.js";
import {
  startStdioAcpServer,
  type StartStdioAcpServerOptions,
  type StdioAcpHandle,
} from "@src/adapters/stdio-acp-server.js";
import { StdioAcpAdapter } from "@src/adapters/stdio-acp.js";
import type { DispatchInput } from "@src/sdk/adapter.js";

import {
  asCapturedSessionParams,
  type CapturedSessionParams,
  makeMockAcpHandle,
  makePenumbraMcpServer,
  makeStandardClientRequest,
  mutableRef,
} from "../helpers/stdio-acp-fixtures.js";

const testDir = dirname(fileURLToPath(import.meta.url));

const ATTRIBUTION: Attribution = {
  v: 1,
  workspace: "wsp_1",
  project: "prj_1",
  session: "ses_1",
  run: "run_1",
  task: "tsk_1",
  attempt: null,
};

function baseInput(overrides: Partial<DispatchInput>): DispatchInput {
  return {
    prompt: "hi",
    conversation: { id: "c1", project_id: null },
    config: {},
    signal: new AbortController().signal,
    ...overrides,
  };
}

/** Dispatches through a mock ACP client and returns the env each MCP server got. */
async function sessionNewEnv(
  mcpServers: McpServerStdio[],
  input: Partial<DispatchInput>,
): Promise<McpServerStdio["env"][]> {
  const captured = mutableRef<CapturedSessionParams | null>(null);
  const request = makeStandardClientRequest({
    onSessionNew: (params: unknown): void => {
      captured.value = asCapturedSessionParams(params);
    },
  });
  const adapter = new StdioAcpAdapter(
    { binary: "mock-acp", mcpServers },
    {
      startServer: vi.fn(
        (_opts: StartStdioAcpServerOptions): Promise<StdioAcpHandle> =>
          Promise.resolve(makeMockAcpHandle()),
      ),
      createClient: (handle: StdioAcpHandle): StdioAcpClient => {
        const client = new StdioAcpClient({ stdin: handle.stdin, stdout: handle.stdout });
        client.request = request;
        return client;
      },
    },
  );
  await adapter.dispatch(baseInput(input));
  return (captured.value?.mcpServers ?? []).map((server) => server.env);
}

describe("stdio-acp PENUMBRA_ATTRIBUTION export", () => {
  it("sets PENUMBRA_ATTRIBUTION beside PENUMBRA_HANDOFF_ID for an attributed handoff", async () => {
    const [penumbraEnv, otherEnv] = await sessionNewEnv(
      [
        makePenumbraMcpServer(),
        { name: "github-mcp", command: "/bin/github-mcp", args: [], env: [] },
      ],
      { handoff_id: "H1", attribution: ATTRIBUTION },
    );
    const names = (penumbraEnv ?? []).map((entry) => entry.name);
    expect(names.indexOf("PENUMBRA_ATTRIBUTION")).toBe(names.indexOf("PENUMBRA_HANDOFF_ID") + 1);
    const exported = penumbraEnv?.find((entry) => entry.name === "PENUMBRA_ATTRIBUTION");
    expect(JSON.parse(exported?.value ?? "null")).toEqual(ATTRIBUTION);
    // Only the penumbra MCP server is a dispatch-env target.
    expect(otherEnv).toEqual([]);
  });

  it("leaves PENUMBRA_ATTRIBUTION absent for an unattributed handoff", async () => {
    for (const attribution of [undefined, null]) {
      const [env] = await sessionNewEnv([makePenumbraMcpServer()], {
        handoff_id: "H2",
        ...(attribution === undefined ? {} : { attribution }),
      });
      const names = (env ?? []).map((entry) => entry.name);
      expect(names).toContain("PENUMBRA_HANDOFF_ID");
      expect(names).not.toContain("PENUMBRA_ATTRIBUTION");
    }
  });

  it("strips a stale configured PENUMBRA_ATTRIBUTION instead of passing it through", async () => {
    const stale = {
      name: "PENUMBRA_ATTRIBUTION",
      value: '{"v":1,"workspace":"old","session":"old"}',
    };
    const [unattributed] = await sessionNewEnv([makePenumbraMcpServer({ env: [stale] })], {
      handoff_id: "H3",
    });
    expect((unattributed ?? []).map((entry) => entry.name)).not.toContain("PENUMBRA_ATTRIBUTION");

    const [attributed] = await sessionNewEnv([makePenumbraMcpServer({ env: [stale] })], {
      handoff_id: "H4",
      attribution: ATTRIBUTION,
    });
    const exported = (attributed ?? []).filter((entry) => entry.name === "PENUMBRA_ATTRIBUTION");
    expect(exported).toHaveLength(1);
    expect(JSON.parse(exported[0]?.value ?? "null")).toEqual(ATTRIBUTION);
  });

  it("the value reaches a real MCP child process started by a real ACP agent process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-attribution-env-"));
    const dumpFile = join(dir, "mcp-env.jsonl");
    try {
      const adapter = new StdioAcpAdapter(
        {
          binary: "bun",
          args: [join(testDir, "../fixtures/acp-mcp-env-spawner.ts")],
          cwd: dir,
          mcpServers: [
            {
              name: "penumbra-mcp",
              command: "bun",
              args: [join(testDir, "../fixtures/mcp-env-dump.ts")],
              env: [{ name: "MCP_ENV_DUMP_FILE", value: dumpFile }],
            },
          ],
        },
        {
          startServer: (opts: StartStdioAcpServerOptions): Promise<StdioAcpHandle> =>
            startStdioAcpServer(opts),
          createClient: (handle: StdioAcpHandle): StdioAcpClient =>
            new StdioAcpClient({ stdin: handle.stdin, stdout: handle.stdout }),
        },
      );
      const attributed = await adapter.dispatch(
        baseInput({ handoff_id: "H-real-1", attribution: ATTRIBUTION }),
      );
      const plain = await adapter.dispatch(baseInput({ handoff_id: "H-real-2" }));
      expect(attributed.text).toBe("ok");
      expect(plain.text).toBe("ok");

      const records = readFileSync(dumpFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { handoff_id: string; attribution: string | null });
      expect(records.map((record) => record.handoff_id)).toEqual(["H-real-1", "H-real-2"]);
      expect(JSON.parse(records[0]?.attribution ?? "null")).toEqual(ATTRIBUTION);
      expect(records[1]?.attribution).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
