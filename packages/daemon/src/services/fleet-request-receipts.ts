import type { HandoffRow } from "@penumbra/core";
import type { KeyObject } from "node:crypto";

import { Buffer } from "node:buffer";
import { createHash, createHmac, randomBytes, sign, verify } from "node:crypto";
import { z } from "zod";

export const MAX_FLEET_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const lifetimeMs = 30_000;
const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const wireSchema = z.strictObject({
  version: z.literal(1),
  ordering: z.literal("serialized"),
  handoff: id,
  claim: digest,
  sequence: digest,
  seat: id,
  owner: id,
  model: z.string().min(1).max(512),
  url: z.string().min(1).max(1024),
  bodyDigest: digest,
  requestId: id,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});

type Receipt = z.infer<typeof wireSchema>;
type Claim = Pick<
  HandoffRow,
  | "handoff_id"
  | "project_id"
  | "conversation_id"
  | "status"
  | "worker_id"
  | "cancel_requested_at"
  | "dispatch_attempts"
  | "last_dispatch_started_at"
  | "to_agent"
>;
export type FleetReceiptPrincipal = { workerId: string; tokenHash: string };
export type FleetReceiptRoute = Pick<Receipt, "seat" | "owner" | "model" | "url">;
export type FleetReceiptRequest = {
  method: string;
  url: string;
  requestId: string;
  body: Uint8Array;
};

function bodyModel(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength > MAX_FLEET_REQUEST_BODY_BYTES) return undefined;
  try {
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const parsed = z.object({ model: z.string() }).safeParse(payload);
    return parsed.success ? parsed.data.model : undefined;
  } catch {
    return undefined;
  }
}

function matchesRequest(request: FleetReceiptRequest, route: FleetReceiptRoute): boolean {
  return (
    request.method === "POST" &&
    request.url === route.url &&
    id.safeParse(request.requestId).success &&
    bodyModel(request.body) === route.model
  );
}

function validRoute(route: FleetReceiptRoute): boolean {
  if (!URL.canParse(route.url)) return false;
  const url = new URL(route.url);
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.pathname === "/v1/chat/completions" &&
    url.href === route.url &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

function liveClaim(claim: Claim | undefined): claim is Claim {
  return (
    claim?.status === "dispatched" &&
    claim.cancel_requested_at === null &&
    claim.worker_id !== null &&
    claim.dispatch_attempts > 0 &&
    typeof claim.last_dispatch_started_at === "string" &&
    Number.isFinite(Date.parse(claim.last_dispatch_started_at))
  );
}

function hashBody(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function signatureInput(encoded: string): Buffer {
  return Buffer.from("penumbra-fleet-request-v1." + encoded);
}

export interface FleetReceiptAuthority {
  noteClaim: (principal: FleetReceiptPrincipal, handoff: string, attempt: number) => void;
  issue: (
    principal: FleetReceiptPrincipal,
    handoff: string,
    request: FleetReceiptRequest,
    now: number,
  ) => string | null;
  isClaimCurrent: (proof: Pick<Receipt, "handoff" | "claim">) => boolean;
}

type Grant = {
  principal: FleetReceiptPrincipal;
  route: FleetReceiptRoute;
  claim: string;
  sequence: string;
};

function sameRoute(left: FleetReceiptRoute, right: FleetReceiptRoute): boolean {
  return (
    left.seat === right.seat &&
    left.owner === right.owner &&
    left.model === right.model &&
    left.url === right.url
  );
}

export function createFleetReceiptAuthority(options: {
  privateKey: KeyObject;
  readClaim: (handoff: string) => Claim | undefined;
  authorizeRoute: (principal: FleetReceiptPrincipal, seat: string) => FleetReceiptRoute | undefined;
}): FleetReceiptAuthority {
  if (options.privateKey.type !== "private" || options.privateKey.asymmetricKeyType !== "ed25519")
    throw new Error("fleet receipts require an Ed25519 signing key");

  const scopeKey = randomBytes(32);
  const scopeDigest = (value: unknown[]): string =>
    createHmac("sha256", scopeKey).update(JSON.stringify(value)).digest("hex");
  const claimDigest = (claim: Claim, principal: FleetReceiptPrincipal): string =>
    scopeDigest([
      "claim",
      claim.handoff_id,
      claim.worker_id,
      principal.tokenHash,
      claim.dispatch_attempts,
      claim.last_dispatch_started_at,
      claim.to_agent,
      claim.project_id,
      claim.conversation_id,
    ]);

  // A worker ID can own multiple tokens. Only the credential that won the
  // current dispatch CAS can request a signed statement for that attempt.
  const grants = new Map<string, Grant>();
  const maxGrants = 1_024;
  function currentGrant(handoff: string): Grant | undefined {
    const grant = grants.get(handoff);
    if (!grant) return undefined;
    const claim = options.readClaim(handoff);
    const route = options.authorizeRoute(grant.principal, grant.route.seat);
    if (
      !liveClaim(claim) ||
      claimDigest(claim, grant.principal) !== grant.claim ||
      !route ||
      !sameRoute(grant.route, route)
    ) {
      grants.delete(handoff);
      return undefined;
    }
    return grant;
  }

  return {
    noteClaim(principal, handoff, attempt): void {
      const claim = options.readClaim(handoff);
      if (
        !liveClaim(claim) ||
        claim.handoff_id !== handoff ||
        claim.worker_id !== principal.workerId ||
        claim.dispatch_attempts !== attempt
      )
        return;
      const route = options.authorizeRoute(principal, claim.to_agent);
      if (route?.seat !== claim.to_agent || !validRoute(route)) return;

      if (grants.size >= maxGrants && !grants.has(handoff)) {
        for (const key of grants.keys()) currentGrant(key);
        if (grants.size >= maxGrants) return;
      }
      grants.set(handoff, {
        principal: { ...principal },
        route: { ...route },
        claim: claimDigest(claim, principal),
        sequence: scopeDigest(["conversation", claim.project_id, claim.conversation_id]),
      });
    },
    issue(principal, handoff, request, now): string | null {
      const grant = currentGrant(handoff);
      if (
        grant?.principal.workerId !== principal.workerId ||
        grant.principal.tokenHash !== principal.tokenHash ||
        !matchesRequest(request, grant.route)
      )
        return null;

      const receipt = wireSchema.safeParse({
        version: 1,
        ordering: "serialized",
        handoff,
        claim: grant.claim,
        sequence: grant.sequence,
        ...grant.route,
        bodyDigest: hashBody(request.body),
        requestId: request.requestId,
        issuedAt: now,
        expiresAt: now + lifetimeMs,
      });
      if (!receipt.success) return null;
      const encoded = Buffer.from(JSON.stringify(receipt.data)).toString("base64url");
      return (
        encoded +
        "." +
        sign(null, signatureInput(encoded), options.privateKey).toString("base64url")
      );
    },
    isClaimCurrent({ handoff, claim }): boolean {
      return currentGrant(handoff)?.claim === claim;
    },
  };
}

export function verifyFleetRequestReceipt(input: {
  token: string;
  publicKey: KeyObject;
  route: FleetReceiptRoute;
  request: FleetReceiptRequest;
  now: number;
  isClaimCurrent: (claim: Pick<Receipt, "handoff" | "claim">) => boolean;
}): Receipt | null {
  if (
    input.publicKey.type !== "public" ||
    input.publicKey.asymmetricKeyType !== "ed25519" ||
    input.token.length > 4096 ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/u.test(input.token)
  )
    return null;
  const [encoded, signature] = input.token.split(".") as [string, string];
  try {
    const bytes = Buffer.from(signature, "base64url");
    if (
      bytes.toString("base64url") !== signature ||
      !verify(null, signatureInput(encoded), input.publicKey, bytes)
    )
      return null;
    const parsed = wireSchema.safeParse(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
    if (!parsed.success) return null;
    const receipt = parsed.data;
    if (
      !Number.isSafeInteger(input.now) ||
      receipt.issuedAt > input.now ||
      receipt.expiresAt <= input.now ||
      receipt.expiresAt - receipt.issuedAt !== lifetimeMs ||
      receipt.seat !== input.route.seat ||
      receipt.owner !== input.route.owner ||
      receipt.url !== input.route.url ||
      receipt.model !== input.route.model ||
      receipt.requestId !== input.request.requestId ||
      !validRoute(input.route) ||
      !matchesRequest(input.request, input.route) ||
      receipt.bodyDigest !== hashBody(input.request.body) ||
      !input.isClaimCurrent({ handoff: receipt.handoff, claim: receipt.claim })
    )
      return null;
    return receipt;
  } catch {
    return null;
  }
}
