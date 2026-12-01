import { buildServices, loadSqliteVec, migrate, WorkerTokenStore } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { createDaemonFetchHandler } from "@src/serve.js";
import {
  createFleetReceiptAuthority,
  verifyFleetRequestReceipt,
} from "@src/services/fleet-request-receipts.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // A different test in the same process may already have loaded SQLite.
}

test("only a registered trusted producer can bind a live dispatched claim through the daemon", async () => {
  const db = new Database(":memory:");
  try {
    loadSqliteVec(db);
    migrate(db, { embeddingDim: 384 });
    const now = Date.now();
    const services = buildServices({
      env: {},
      input: {},
      storageRoot: "/tmp/penumbra-receipt-route-tests",
      db,
      embedder: new TestEmbedder({ dim: 384 }),
      clock: () => new Date(now),
    });
    const workers = new WorkerTokenStore(db);
    const primary = workers.issue({ worker_id: "worker-a" }, now);
    const foreign = workers.issue({ worker_id: "worker-b" }, now);
    const sameWorkerOtherToken = workers.issue({ worker_id: "worker-a" }, now);
    const token = "shared-fixture-token";
    const ts = new Date(now).toISOString();
    const approved = {
      handoff_id: "handoff-a",
      ts,
      project_id: null,
      conversation_id: "conversation-a",
      from: "operator",
      to: "seat-a",
      to_role: null,
      message: "fixture",
      triggered_by_event_id: null,
      resolved_by: "operator",
      resolved_at: ts,
      chain_max_hops: null,
      chain_trust_mode: null,
      chain_task_type: null,
      use_worktree: null,
      parent_handoff_id: null,
    } as const;
    services.handoffWriter.createApproved(approved);
    services.handoffWriter.createApproved({
      ...approved,
      handoff_id: "other-claim",
      conversation_id: "conversation-b",
    });
    const model = "test-alias";
    const route = {
      seat: "seat-a",
      owner: "owner-a",
      model,
      url: "http://127.0.0.1:7947/v1/chat/completions",
    };
    const keys = generateKeyPairSync("ed25519");
    const authority = createFleetReceiptAuthority({
      privateKey: keys.privateKey,
      readClaim: (handoff) => services.handoffReader.get(handoff) ?? undefined,
      authorizeRoute: (principal, seat) =>
        principal.workerId === "worker-a" &&
        principal.tokenHash === primary.token_hash &&
        seat === route.seat
          ? route
          : undefined,
    });
    const enabled = createDaemonFetchHandler({ services, token, fleetReceiptAuthority: authority });
    const disabled = createDaemonFetchHandler({ services, token });
    const raw = JSON.stringify({ model, messages: [] });
    const requestId = "logical-1";
    const requestReceipt = (bearer: string, handoff = "handoff-a"): Request =>
      new Request("http://127.0.0.1/handoffs/" + handoff + "/fleet-request-receipt", {
        method: "POST",
        headers: {
          authorization: "Bearer " + bearer,
          "x-penumbra-fleet-request-id": requestId,
          "x-penumbra-fleet-request-url": route.url,
        },
        body: raw,
      });
    expect((await enabled(requestReceipt(primary.token))).status).toBe(403);
    const otherClaim = await enabled(
      new Request("http://127.0.0.1/handoffs/other-claim/claim", {
        method: "POST",
        headers: { authorization: "Bearer " + sameWorkerOtherToken.token },
        body: JSON.stringify({ worker_id: "worker-a" }),
      }),
    );
    expect(otherClaim.status).toBe(200);
    expect((await enabled(requestReceipt(primary.token, "other-claim"))).status).toBe(403);
    const claim = await enabled(
      new Request("http://127.0.0.1/handoffs/handoff-a/claim", {
        method: "POST",
        headers: { authorization: "Bearer " + primary.token },
        body: JSON.stringify({ worker_id: "worker-a" }),
      }),
    );
    expect(claim.status).toBe(200);
    expect((await disabled(requestReceipt(primary.token))).status).toBe(404);
    expect((await enabled(requestReceipt(token))).status).toBe(403);
    expect((await enabled(requestReceipt(foreign.token))).status).toBe(403);
    expect((await enabled(requestReceipt(sameWorkerOtherToken.token))).status).toBe(403);
    const issued = await enabled(requestReceipt(primary.token));
    expect(issued.status).toBe(200);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const value = (await issued.json()) as { receipt: string };
    const verify = (): ReturnType<typeof verifyFleetRequestReceipt> =>
      verifyFleetRequestReceipt({
        now,
        token: value.receipt,
        publicKey: keys.publicKey,
        route,
        request: { method: "POST", url: route.url, requestId, body: new TextEncoder().encode(raw) },
        isClaimCurrent: authority.isClaimCurrent,
      });
    expect(verify()).toMatchObject({ ordering: "serialized", requestId });
    expect(services.handoffWriter.requestCancellation("conversation-a", ts)).toBe(true);
    expect(verify()).toBeNull();
    expect((await enabled(requestReceipt(primary.token))).status).toBe(403);
  } finally {
    db.close();
  }
});
