import { CreditPolicyResponseSchema } from "@penumbra/api-contract";
import { PreferExpiringCreditConfigSchema } from "@penumbra/config";
import {
  createLogger,
  loadSqliteVec,
  migrate,
  type Services,
  setRoutingBias,
} from "@penumbra/core";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readCreditStatusFile } from "@src/routes/credit-policy.js";
import { createDaemonFetchHandler } from "@src/serve.js";

if (process.platform === "darwin") {
  try {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  } catch {
    // Optional Homebrew SQLite is unavailable in some CI images.
  }
}

const NOW = "2026-12-20T12:00:00.000Z";
const CUTOFF = "2026-12-26T23:00:00.000Z";

let dir: string;
let statusPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "penumbra-credit-policy-"));
  statusPath = join(dir, "included-credit-status.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeStatus(overrides: Record<string, unknown> = {}): void {
  writeFileSync(
    statusPath,
    JSON.stringify({
      schema_version: 1,
      observed_at: "2026-12-20T11:59:30.000Z",
      pools: [
        {
          pool_id: "review-a",
          available: true,
          usable_nanos: "4000000000",
          held_nanos: "0",
          expires_at: "2026-12-27T00:00:00.000Z",
          admission_cutoff_at: CUTOFF,
          ...overrides,
        },
      ],
    }),
  );
}

function services(policy: Record<string, unknown> | undefined): Services {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  return {
    db,
    clock: () => new Date(NOW),
    uuid: () => "test-uuid",
    machineId: { get: () => "test-machine" },
    log: createLogger({ component: "test", level: "silent" }),
    agentchatConfig: {
      agents: [
        {
          name: "included-review-a",
          roles: ["reviewer"],
          adapter: "stdio-acp",
          pricing_mode: "subscription",
          subscription_provider: "llamactl",
          options: { fsWriteTextFile: false },
        },
      ],
      ...(policy === undefined
        ? {}
        : { prefer_expiring_credit: PreferExpiringCreditConfigSchema.parse(policy) }),
    },
  } as unknown as Services;
}

async function get(svc: Services): Promise<Response> {
  const handler = createDaemonFetchHandler({ services: svc, token: "tok" });
  return await handler(
    new Request("http://x/routing/credit-policy", { headers: { authorization: "Bearer tok" } }),
  );
}

function enabled(): Record<string, unknown> {
  return {
    mode: "capable_roles",
    status_path: statusPath,
    pools: { "review-a": ["included-review-a"] },
  };
}

describe("GET /routing/credit-policy", () => {
  test("reports the policy off when routing.yaml has no block", async () => {
    const res = await get(services(undefined));
    expect(res.status).toBe(200);
    const body = CreditPolicyResponseSchema.parse(await res.json());
    expect(body).toMatchObject({ mode: "off", active: false, status: null, pools: [] });
  });

  test("reports per-pool credit and the boost while the pool is eligible", async () => {
    writeStatus();
    const res = await get(services(enabled()));
    expect(res.status).toBe(200);
    const body = CreditPolicyResponseSchema.parse(await res.json());
    expect(body.active).toBe(true);
    expect(body.status).toMatchObject({ state: "fresh", age_seconds: 30 });
    expect(body.pools).toHaveLength(1);
    expect(body.pools[0]).toMatchObject({
      pool_id: "review-a",
      reason: "expiring_credit",
      boost: 2,
      until: CUTOFF,
      eligible_roles: ["reviewer"],
    });
  });

  test("reports hand-set boost biases on pool seats so the operator can clear them", async () => {
    writeStatus();
    const svc = services(enabled());
    setRoutingBias(svc.db, {
      scope: "agent",
      value: "included-review-a",
      mode: "boost",
      weight: 2,
      reason: "included credit",
      expires_at: "2026-12-31T00:00:00.000Z",
      now: new Date(NOW),
    });
    const body = CreditPolicyResponseSchema.parse(await (await get(svc)).json());
    expect(body.hand_set_boosts).toHaveLength(1);
    expect(body.hand_set_boosts[0]).toMatchObject({
      agent: "included-review-a",
      pool_id: "review-a",
      weight: 2,
      expires_at: "2026-12-31T00:00:00.000Z",
    });
  });

  test("reports credit_status_unknown when the status file is missing", async () => {
    const res = await get(services(enabled()));
    const body = CreditPolicyResponseSchema.parse(await res.json());
    expect(body.status?.state).toBe("missing");
    expect(body.pools[0]).toMatchObject({ reason: "credit_status_unknown", boost: 1 });
    expect(body.active).toBe(false);
  });

  test("requires the daemon token", async () => {
    const handler = createDaemonFetchHandler({ services: services(undefined), token: "tok" });
    const res = await handler(new Request("http://x/routing/credit-policy"));
    expect(res.status).toBe(401);
  });
});

describe("readCreditStatusFile", () => {
  test("absent file reads as undefined, malformed or oversized as null", () => {
    expect(readCreditStatusFile(statusPath)).toBeUndefined();
    writeFileSync(statusPath, "{not json");
    expect(readCreditStatusFile(statusPath)).toBeNull();
    writeFileSync(statusPath, " ".repeat(64 * 1024 + 1));
    expect(readCreditStatusFile(statusPath)).toBeNull();
    writeFileSync(statusPath, "");
    expect(readCreditStatusFile(statusPath)).toBeNull();
    expect(readCreditStatusFile(dir)).toBeUndefined();
  });

  test("returns the parsed document", () => {
    writeStatus();
    expect(readCreditStatusFile(statusPath)).toMatchObject({ schema_version: 1 });
  });
});
