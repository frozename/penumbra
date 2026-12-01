import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
  createFleetReceiptAuthority,
  type FleetReceiptAuthority,
  verifyFleetRequestReceipt,
} from "@src/services/fleet-request-receipts.js";

const now = 1_700_000_000_000;
const worker = { workerId: "worker-a", tokenHash: "a".repeat(64) };
const route = {
  seat: "seat-a",
  owner: "owner-a",
  model: "model-a",
  url: "http://127.0.0.1:7947/v1/chat/completions",
};
const claim = {
  handoff_id: "handoff-1",
  project_id: "project-a",
  conversation_id: "conversation-1",
  status: "dispatched",
  worker_id: worker.workerId,
  cancel_requested_at: null as string | null,
  dispatch_attempts: 1,
  last_dispatch_started_at: new Date(now - 1_000).toISOString(),
  to_agent: route.seat,
} as const;
const body = Buffer.from(JSON.stringify({ model: route.model, messages: [] }));
const call = { method: "POST", url: route.url, body, requestId: "logical-request-1" };

type ClaimChange = Partial<Omit<typeof claim, "dispatch_attempts"> & { dispatch_attempts: number }>;

function fixture(): {
  authority: FleetReceiptAuthority;
  setClaim: (change: ClaimChange) => void;
  verify: (
    token: string,
    overrides?: Partial<Parameters<typeof verifyFleetRequestReceipt>[0]>,
  ) => ReturnType<typeof verifyFleetRequestReceipt>;
} {
  const key = generateKeyPairSync("ed25519");
  let current = { ...claim, dispatch_attempts: 1 };
  const authority = createFleetReceiptAuthority({
    privateKey: key.privateKey,
    readClaim: (id) => (id === claim.handoff_id ? current : undefined),
    authorizeRoute: (principal, seat) =>
      principal.workerId === worker.workerId &&
      principal.tokenHash === worker.tokenHash &&
      seat === route.seat
        ? route
        : undefined,
  });
  authority.noteClaim(worker, claim.handoff_id, claim.dispatch_attempts);
  return {
    authority,
    setClaim: (change: Partial<typeof current>): void => {
      current = { ...current, ...change };
    },
    verify: (
      token: string,
      overrides: Partial<Parameters<typeof verifyFleetRequestReceipt>[0]> = {},
    ) =>
      verifyFleetRequestReceipt({
        token,
        publicKey: key.publicKey,
        route,
        now,
        request: call,
        isClaimCurrent: authority.isClaimCurrent,
        ...overrides,
      }),
  };
}

test("binds a verified worker claim to exact bytes, route, logical ID and a serialized sequence", () => {
  const { authority, verify } = fixture();
  const first = authority.issue(worker, claim.handoff_id, call, now);
  expect(first).not.toBeNull();
  const proof = verify(first!);
  expect(proof).toMatchObject({
    ordering: "serialized",
    requestId: call.requestId,
    owner: route.owner,
  });
  expect(verify(first!)).toEqual(proof);
  const followingCall = { ...call, requestId: "logical-request-2" };
  const second = authority.issue(worker, claim.handoff_id, followingCall, now);
  expect(verify(second!, { request: followingCall })).toMatchObject({
    sequence: proof?.sequence,
    requestId: followingCall.requestId,
  });
  expect(verify(first!, { request: followingCall })).toBeNull();
});

test("rejects foreign credentials, route substitutions, malformed claims and model changes", () => {
  const { authority } = fixture();
  const issue = authority.issue;
  expect(issue({ ...worker, tokenHash: "b".repeat(64) }, claim.handoff_id, call, now)).toBeNull();
  expect(issue({ ...worker, workerId: "worker-b" }, claim.handoff_id, call, now)).toBeNull();
  expect(issue(worker, "other-handoff", call, now)).toBeNull();
  expect(issue(worker, claim.handoff_id, { ...call, url: route.url + "?copy=1" }, now)).toBeNull();
  expect(issue(worker, claim.handoff_id, { ...call, method: "GET" }, now)).toBeNull();
  expect(
    issue(worker, claim.handoff_id, { ...call, body: Buffer.from('{"model":"model-b"}') }, now),
  ).toBeNull();
});

test("rejects exact-byte changes, expiry, signature changes, cancellation and reassignment", () => {
  const { authority, verify, setClaim } = fixture();
  const receipt = authority.issue(worker, claim.handoff_id, call, now)!;
  expect(verify(receipt, { now: now + 30_001 })).toBeNull();
  expect(verify(receipt, { route: { ...route, owner: "different-owner" } })).toBeNull();
  expect(
    verify(receipt, { request: { ...call, body: Buffer.concat([body, Buffer.from(" ")]) } }),
  ).toBeNull();
  expect(verify("x" + receipt)).toBeNull();
  setClaim({ dispatch_attempts: 2 });
  expect(verify(receipt)).toBeNull();
  setClaim({ dispatch_attempts: 1, cancel_requested_at: new Date(now).toISOString() });
  expect(verify(receipt)).toBeNull();
  expect(authority.issue(worker, claim.handoff_id, call, now)).toBeNull();
});
