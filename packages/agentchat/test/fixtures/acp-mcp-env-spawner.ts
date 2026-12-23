#!/usr/bin/env bun
/**
 * ACP fixture that does what a real agent does with session/new mcpServers:
 * it starts each stdio MCP server as a child process with exactly the env
 * entries the adapter sent, then answers the prompt with "ok". Paired with
 * mcp-env-dump.ts, a test can read back the environment a real MCP child
 * process received (#714: PENUMBRA_ATTRIBUTION beside PENUMBRA_HANDOFF_ID).
 */
import { createInterface } from "node:readline";

interface AcpEnvEntry {
  name?: unknown;
  value?: unknown;
}
interface AcpMcpServer {
  command?: unknown;
  args?: unknown;
  env?: unknown;
}
interface JsonRpcRequest {
  method?: unknown;
  id?: unknown;
  params?: { sessionId?: unknown; mcpServers?: unknown };
}

const rl = createInterface({ input: process.stdin, terminal: false });
let sessionCounter = 0;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function serverEnv(server: AcpMcpServer): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
  const entries = Array.isArray(server.env) ? (server.env as AcpEnvEntry[]) : [];
  for (const entry of entries) {
    if (typeof entry.name === "string" && typeof entry.value === "string") {
      env[entry.name] = entry.value;
    }
  }
  return env;
}

function startMcpServers(mcpServers: unknown): void {
  const servers = Array.isArray(mcpServers) ? (mcpServers as AcpMcpServer[]) : [];
  for (const server of servers) {
    if (typeof server.command !== "string") continue;
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    Bun.spawnSync([server.command, ...args], { env: serverEnv(server) });
  }
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line) as JsonRpcRequest;
  if (request.method === "initialize") {
    send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, authMethods: [] } });
    return;
  }
  if (request.method === "session/new") {
    startMcpServers(request.params?.mcpServers);
    sessionCounter += 1;
    send({
      jsonrpc: "2.0",
      id: request.id,
      result: { sessionId: `env-spawner-${String(sessionCounter)}` },
    });
    return;
  }
  if (request.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: request.params?.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
      },
    });
    send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
    return;
  }
  send({ jsonrpc: "2.0", id: request.id, result: {} });
});
