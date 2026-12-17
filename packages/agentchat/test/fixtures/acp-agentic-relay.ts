#!/usr/bin/env bun
// Fake ACP agent for the agentic-seat tests. On session/prompt it runs a
// small sequential tool loop against a fake relay: every turn POSTs a body
// whose first user message is the prompt text exactly as the adapter sent it,
// reports the relay's token usage as an ACP usage_update, pauses, and POSTs
// again. argv: <relay url> <turns> <pause ms between turns>.
import { createInterface } from "node:readline";

interface JsonRpcRequest {
  method?: unknown;
  id?: unknown;
  params?: { sessionId?: unknown; prompt?: { type?: string; text?: string }[] } | undefined;
}

const relayUrl = process.argv[2] ?? "";
const turns = Number(process.argv[3] ?? "1");
const pauseMs = Number(process.argv[4] ?? "0");

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function update(sessionId: unknown, body: Record<string, unknown>): void {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } });
}

async function runLoop(request: JsonRpcRequest): Promise<void> {
  const sessionId = request.params?.sessionId;
  const promptText = (request.params?.prompt ?? []).map((block) => block.text ?? "").join("");
  const messages: { role: string; content: string }[] = [{ role: "user", content: promptText }];
  for (let turn = 0; turn < turns; turn++) {
    const response = await fetch(relayUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages }),
    });
    const reply = (await response.json()) as {
      text?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    const input = reply.usage?.input_tokens ?? 0;
    const output = reply.usage?.output_tokens ?? 0;
    update(sessionId, {
      sessionUpdate: "usage_update",
      used: input + output,
      size: 200_000,
      _meta: { penumbra: { input_tokens: input, output_tokens: output } },
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: reply.text ?? `turn-${String(turn)}` },
    });
    messages.push({ role: "assistant", content: reply.text ?? "" });
    if (turn + 1 < turns && pauseMs > 0) await Bun.sleep(pauseMs);
  }
  send({ jsonrpc: "2.0", id: request.id, result: { stopReason: "end_turn" } });
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line) as JsonRpcRequest;
  if (request.method === "initialize") {
    send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: 1, authMethods: [] } });
    return;
  }
  if (request.method === "session/new") {
    send({ jsonrpc: "2.0", id: request.id, result: { sessionId: "agentic-relay-session" } });
    return;
  }
  if (request.method === "session/prompt") {
    void runLoop(request).catch((err: unknown) => {
      send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: String(err) } });
    });
    return;
  }
  if (request.id !== undefined) send({ jsonrpc: "2.0", id: request.id, result: {} });
});
