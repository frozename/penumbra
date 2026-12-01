import { Buffer } from "node:buffer";

import { getPrincipal } from "@src/auth.js";
import type { FleetReceiptAuthority } from "@src/services/fleet-request-receipts.js";
import { MAX_FLEET_REQUEST_BODY_BYTES } from "@src/services/fleet-request-receipts.js";

async function readRequestBytes(body: ReadableStream<Uint8Array>): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      bytes += value.byteLength;
      if (bytes > MAX_FLEET_REQUEST_BODY_BYTES) {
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
