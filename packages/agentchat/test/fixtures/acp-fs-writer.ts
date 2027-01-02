#!/usr/bin/env bun
// Fake ACP agent that writes files through the client. On session/prompt it sends one
// fs/write_text_file request per path in argv, waits for each response, and reports each
// outcome ("ok <path>" or "error <path>: <message>") as one agent message line.
import { createInterface } from "node:readline";

interface JsonRpcMessage {
  method?: unknown;
  id?: unknown;
  params?: { sessionId?: unknown } | undefined;
  error?: { message?: string };
}

const paths = process.argv.slice(2);
const pending = new Map<string, (message: JsonRpcMessage) => void>();
let nextId = 0;

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function request(method: string, params: unknown): Promise<JsonRpcMessage> {
  const id = `fixture-${String(nextId++)}`;
  const reply = new Promise<JsonRpcMessage>((resolve) => pending.set(id, resolve));
  send({ jsonrpc: "2.0", id, method, params });
  return reply;
}

async function prompt(message: JsonRpcMessage): Promise<void> {
  const sessionId = message.params?.sessionId;
  const lines: string[] = [];
  for (const target of paths) {
    const reply = await request("fs/write_text_file", { sessionId, path: target, content: "x\n" });
    lines.push(reply.error ? `error ${target}: ${reply.error.message ?? ""}` : `ok ${target}`);
  }
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: lines.join("\n") },
      },
    },
  });
  send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
}

createInterface({ input: process.stdin, terminal: false }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line) as JsonRpcMessage;
  if (message.method === undefined && typeof message.id === "string" && pending.has(message.id)) {
    pending.get(message.id)?.(message);
    pending.delete(message.id);
    return;
  }
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, authMethods: [] } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "writer-session" } });
  } else if (message.method === "session/prompt") {
    void prompt(message);
  } else if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
