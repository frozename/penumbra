import { findStartKey } from "@penumbra/core/idempotency";
import { afterEach, expect, test } from "bun:test";

import {
  type AttributionDaemon,
  MAESTRO_AGENT,
  startAttributionDaemon,
} from "../helpers/attribution-daemon.js";

const KEY = "adhoc-7b1f0c2e94a34d68b5c3";
const ADHOC = {
  message: "summarize the release",
  agent_id: MAESTRO_AGENT,
  wall_clock_budget_ms: 600_000,
  cost_budget_cents: 50,
  sub_dispatch_budget: 5,
};

let daemon: AttributionDaemon | undefined;

afterEach(() => {
  daemon?.stop();
  daemon = undefined;
});

function open(mode: "off" | "on"): AttributionDaemon {
  daemon = startAttributionDaemon({ flag: false, env: { PENUMBRA_START_IDEMPOTENCY: mode } });
  return daemon;
}

async function startAdhoc(
  d: AttributionDaemon,
  body: Record<string, unknown> = ADHOC,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await d.call("POST", "/maestro/sessions/adhoc", body, undefined, {
    "Idempotency-Key": KEY,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function counts(d: AttributionDaemon): Record<string, number> {
  const n = (sql: string): number => d.services.db.query<{ n: number }, []>(sql).get()?.n ?? 0;
  return {
    tasks: n("SELECT COUNT(*) AS n FROM tasks"),
    sessions: n("SELECT COUNT(*) AS n FROM maestro_sessions"),
    handoffs: n("SELECT COUNT(*) AS n FROM handoffs"),
    task_events: n("SELECT COUNT(*) AS n FROM task_events"),
  };
}

test("adhoc replay files no second task", async () => {
  const d = open("on");
  const first = await startAdhoc(d);
  expect(first.status).toBe(201);
  expect(first.body.status).toBe("dispatched");
  const afterFirst = counts(d);
  expect(afterFirst).toMatchObject({ tasks: 1, sessions: 1, handoffs: 1 });
  const taskId = (first.body.session as { task_id: string }).task_id;
  expect(findStartKey(d.services.db, "task_file", KEY)?.id).toBe(taskId);
  // The key names the filed task, not the chain started for it.
  expect(findStartKey(d.services.db, "chain_start", KEY)).toBeNull();

  const replay = await startAdhoc(d);
  expect(replay.status).toBe(200);
  expect(replay.body).toEqual({ ...first.body, idempotent: true });
  expect(counts(d)).toEqual(afterFirst);

  const reused = await startAdhoc(d, { ...ADHOC, message: "something else" });
  expect(reused.status).toBe(409);
  expect((reused.body.error as { code: string }).code).toBe("idempotency_key_reuse");
  expect(counts(d)).toEqual(afterFirst);
});

test("a refused ad-hoc chain start releases the key so a retry runs", async () => {
  const d = open("on");
  // The seat may not serve this project, so the chain start the route makes
  // after filing its task is refused.
  Object.assign(d.services, {
    agentchatConfig: {
      agents: [
        {
          name: MAESTRO_AGENT,
          adapter: "noop",
          options: {},
          roles: [],
          maestro_capable: true,
          allowed_project_ids: ["only-this"],
        },
      ],
      default_roles: {},
    },
  });
  const body = { ...ADHOC, project_id: "other-project" };
  const refused = await startAdhoc(d, body);
  expect(refused.status).toBe(502);
  expect(findStartKey(d.services.db, "task_file", KEY)).toBeNull();

  const retried = await startAdhoc(d, body);
  expect(retried.status).toBe(502);
  expect(retried.body.idempotent).toBeUndefined();
  expect(retried.body.task_id).not.toBe(refused.body.task_id);
});

test("with the flag off the ad-hoc route ignores the header", async () => {
  const d = open("off");
  expect((await startAdhoc(d)).status).toBe(201);
  expect((await startAdhoc(d)).status).toBe(201);
  expect(counts(d)).toMatchObject({ tasks: 2, sessions: 2, handoffs: 2 });
});
