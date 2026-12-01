import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";

import type { FleetReceiptIssuerRequest } from "../penumbra-client.js";
import type { StdioAcpClient } from "./stdio-acp-client.js";

const METHOD = "_penumbra/fleet_request_receipt";
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REQUESTS = 256;
const Payload = z.strictObject({
  sessionId: z.string().min(1).max(256),
  url: z.string().min(1).max(1024),
  requestId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u),
  bodyBase64: z
    .string()
    .min(1)
    .max(Math.ceil(MAX_BYTES / 3) * 4),
});

export interface StdioAcpFleetReceiptBroker {
  /** Only an operator-owned fresh ACP child may be given this capability. */
  launchEnv: Readonly<Record<string, string>>;
  url: string;
  issue(
    handoff: string,
    request: FleetReceiptIssuerRequest,
    signal: AbortSignal,
  ): Promise<string | null>;
}

function invalidRequest(): Error {
  return Object.assign(new Error("invalid fleet request receipt scope"), { code: -32602 });
}

function unavailable(): Error {
  return new Error("fleet request receipt unavailable");
}

function assertReceiptLive(signal: AbortSignal): void {
  if (signal.aborted) throw unavailable();
}

function parseRequest(raw: unknown, sessionId: string, url: string): FleetReceiptIssuerRequest {
  const parsed = Payload.safeParse(raw);
  if (!parsed.success || parsed.data.sessionId !== sessionId || parsed.data.url !== url) {
    throw invalidRequest();
  }
  const body = Buffer.from(parsed.data.bodyBase64, "base64");
  if (body.length > MAX_BYTES || body.toString("base64") !== parsed.data.bodyBase64) {
    throw invalidRequest();
  }
  return { requestId: parsed.data.requestId, url, body };
}

export function bindStdioAcpFleetReceiptBroker(args: {
  broker: StdioAcpFleetReceiptBroker;
  client: StdioAcpClient;
  sessionId: string;
  handoff: string;
  signal: AbortSignal;
}): () => void {
  const { broker, client, sessionId, handoff } = args;
  const scope = new AbortController();
  const signal = AbortSignal.any([args.signal, scope.signal]);
  const issued = new Map<string, { digest: string; result: Promise<string | null> }>();
  let issuing = false;

  async function issue(request: FleetReceiptIssuerRequest): Promise<string | null> {
    issuing = true;
    try {
      return await broker.issue(handoff, request, signal);
    } catch {
      return null;
    } finally {
      issuing = false;
    }
  }

  client.onRequest(METHOD, async (raw: unknown) => {
    assertReceiptLive(signal);
    const request = parseRequest(raw, sessionId, broker.url);
    const digest = createHash("sha256").update(request.body).digest("hex");
    let entry = issued.get(request.requestId);
    if (entry && entry.digest !== digest) throw invalidRequest();
    if (!entry) {
      if (issuing || issued.size >= MAX_REQUESTS) throw unavailable();
      entry = { digest, result: issue(request) };
      issued.set(request.requestId, entry);
    }
    const receipt = await entry.result;
    assertReceiptLive(signal);
    if (!receipt) throw unavailable();
    return { receipt };
  });

  return () => {
    scope.abort();
    issued.clear();
    client.offRequest(METHOD);
  };
}
