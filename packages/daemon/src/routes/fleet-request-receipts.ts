import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { getPrincipal } from "../auth.js";
import {
  type FleetReceiptAuthority,
  MAX_FLEET_REQUEST_BODY_BYTES,
} from "../services/fleet-request-receipts.js";

async function readRequestBytes(
  body: ReadableStream<Uint8Array>,
  limit = MAX_FLEET_REQUEST_BODY_BYTES,
): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function fleetRequestReceiptRoute(
  req: Request,
  handoff: string,
  authority: FleetReceiptAuthority | undefined,
  now: () => number,
): Promise<Response> {
  if (authority === undefined) return new Response(null, { status: 404 });
  const principal = getPrincipal(req);
  if (principal?.kind !== "worker") return new Response(null, { status: 403 });

  const requestId = req.headers.get("x-penumbra-fleet-request-id");
  const url = req.headers.get("x-penumbra-fleet-request-url");
  if (!requestId || requestId.length > 128 || !url || url.length > 1024 || !req.body)
    return new Response(null, { status: 400 });

  const body = await readRequestBytes(req.body).catch(() => undefined);
  if (body === undefined) return new Response(null, { status: 400 });
  if (body === null) return new Response(null, { status: 413 });

  const receipt = authority.issue(
    { workerId: principal.worker_id, tokenHash: principal.token_hash },
    handoff,
    { method: "POST", url, requestId, body },
    now(),
  );
  if (receipt === null) return new Response(null, { status: 403 });
  return Response.json({ receipt }, { headers: { "cache-control": "no-store" } });
}

export const FLEET_RECEIPT_READBACK_PATH = "/fleet/request-receipt/current";
const readbackPayload = z.strictObject({
  handoff: z.string().min(1).max(128),
  claim: z.string().regex(/^[a-f0-9]{64}$/u),
});
const readerDigest = /^[a-f0-9]{64}$/u;
const readerBearer = /^Bearer pfr_[A-Za-z0-9_-]{43}$/u;
const readerBodyLimit = 1024;

export interface FleetReceiptReadbackOptions {
  readerTokenHash: string;
}

export function createFleetReceiptReadback(opts: {
  authority: FleetReceiptAuthority;
  config: FleetReceiptReadbackOptions;
  sharedDaemonToken: string;
}): (request: Request) => Promise<Response> {
  const { authority, config } = opts;
  if (
    !readerDigest.test(config.readerTokenHash) ||
    createHash("sha256").update(opts.sharedDaemonToken).digest("hex") === config.readerTokenHash
  ) {
    throw new Error("fleet receipt readback requires a distinct scoped credential");
  }
  const expected = Buffer.from(config.readerTokenHash, "hex");
  return async (req) => {
    if (req.method !== "POST" || req.headers.has("origin") || new URL(req.url).search !== "")
      return new Response(null, { status: 404 });
    const bearer = req.headers.get("authorization") ?? "";
    if (
      !readerBearer.test(bearer) ||
      !timingSafeEqual(expected, createHash("sha256").update(bearer.slice(7)).digest())
    ) {
      return new Response(null, { status: 401 });
    }
    const mime = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (req.body === null || mime !== "application/json")
      return new Response(null, { status: 400 });
    const bytes = await readRequestBytes(req.body, readerBodyLimit).catch(() => undefined);
    if (bytes === null) return new Response(null, { status: 413 });
    if (bytes === undefined) return new Response(null, { status: 400 });
    let proof: z.infer<typeof readbackPayload>;
    try {
      proof = readbackPayload.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
    } catch {
      return new Response(null, { status: 400 });
    }
    try {
      return Response.json(
        { current: authority.isClaimCurrent(proof) },
        {
          headers: { "cache-control": "no-store" },
        },
      );
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
