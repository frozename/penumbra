import { buildServices, loadSqliteVec, migrate, type Services, TaskEventBus } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDaemonFetchHandler } from "@src/serve.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* ignored: best-effort darwin sqlite hint */
}

const noop = (): void => undefined;

interface TestAgentchatAgent {
  name: string;
  tags?: string[];
  tier?: string;
  cost_cents_per_run?: number;
}
interface TestAgentchatConfig {
  agents: TestAgentchatAgent[];
}
function setAgentchatConfig(services: Services, config: TestAgentchatConfig): void {
  // Test fixtures inject agent shapes (tags, tier) outside the strict daemon
  // agentchatConfig schema. Object.assign widens at runtime without changing
  // the static Services type at call sites.
  Object.assign(services, { agentchatConfig: config });
}

interface SseEvent {
  id?: number;
  frameId?: string;
  task_id: string;
  kind: string;
  actor: string | null;
  at: number;
  payload?: { test?: boolean } & Record<string, unknown>;
}

function startTestDaemon(): {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  services: Services;
  token: string;
  taskEvents: TaskEventBus;
  stop: () => void;
} {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });

  const root = mkdtempSync(join(tmpdir(), "tasks-events-route-"));
  const worktreeRootDir = join(root, "worktrees");
  const mainRepoDir = join(root, "main");
  mkdirSync(worktreeRootDir, { recursive: true });
  mkdirSync(mainRepoDir, { recursive: true });

  const services = buildServices({
    env: {},
    input: {},
    storageRoot: root,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-04-23T12:00:00.000Z"),
    worktreeRootDir,
    mainRepoDir,
  });
  services.watchdog = {
    recordHeartbeat: noop,
    hasActiveWorker: (): boolean => true,
    getStaleWorkers: (): string[] => [],
    getStaleHeartbeatAges: (): { worker_id: string; last_seen_age_ms: number }[] => [],
    tick: (): Promise<void> => Promise.resolve(),
  };

  setAgentchatConfig(services, {
    agents: [{ name: "codex", tags: ["typescript"], tier: "oc", cost_cents_per_run: 15 }],
  });

  const token = "tok";
  const taskEvents = new TaskEventBus();
  const handler = createDaemonFetchHandler({ services, token, taskEvents });

  return {
    fetch: (path: string, init?: RequestInit): Promise<Response> =>
      handler(new Request(`http://x${path}`, init)),
    services,
    token,
    taskEvents,
    stop: (): void => {
      try {
        services.supervisor.stopAll();
      } catch {
        /* ignored: best-effort teardown */
      }
      try {
        db.close();
      } catch {
        /* ignored: best-effort teardown */
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function authHeaders(token: string, headers: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    ...headers,
  };
}

async function postJson(
  daemon: ReturnType<typeof startTestDaemon>,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return await daemon.fetch(path, {
    method: "POST",
    headers: authHeaders(daemon.token, {
      "content-type": "application/json",
      ...headers,
    }),
    body: JSON.stringify(body),
  });
}

async function fileTask(
  daemon: ReturnType<typeof startTestDaemon>,
  body: Record<string, unknown> = {},
): Promise<string> {
  const res = await postJson(daemon, "/tasks", {
    prompt: "implement route",
    created_by_kind: "human",
    created_by_id: "cli",
    ...body,
  });
  expect(res.status).toBe(201);
  const json = (await res.json()) as { task_id: string };
  return json.task_id;
}

async function readSseEvents(
  stream: ReadableStream<Uint8Array>,
  n: number,
  timeoutMs = 1000,
): Promise<SseEvent[]> {
  const reader = stream.getReader();
  const events: SseEvent[] = [];
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (events.length < n && Date.now() < deadline) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((resolve) => {
        setTimeout(
          () => {
            resolve({ value: undefined, done: true });
          },
          Math.max(1, deadline - Date.now()),
        );
      }),
    ]);
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const frames = buf.split("\n\n");
    buf = frames.pop() ?? "";
    for (const frame of frames) {
      const lines = frame.split("\n");
      const dataLine = lines.find((line) => line.startsWith("data: "));
      if (!dataLine) continue;
      const event = JSON.parse(dataLine.slice(6)) as SseEvent;
      const idLine = lines.find((line) => line.startsWith("id: "));
      if (idLine) event.frameId = idLine.slice(4);
      events.push(event);
    }
  }
  reader.releaseLock();
  return events;
}

function insertTaskEvent(
  daemon: ReturnType<typeof startTestDaemon>,
  row: { task_id: string; at: number; kind: string; actor: string | null },
): number {
  const result = daemon.services.db.run(
    `INSERT INTO task_events (task_id, at, kind, actor, payload_json) VALUES (?, ?, ?, ?, NULL)`,
    [row.task_id, row.at, row.kind, row.actor],
  );
  return Number(result.lastInsertRowid);
}

function filedRowId(daemon: ReturnType<typeof startTestDaemon>, taskId: string): number {
  const row = daemon.services.db
    .query<
      { id: number },
      [string]
    >(`SELECT id FROM task_events WHERE task_id = ? AND kind = 'filed' ORDER BY id ASC LIMIT 1`)
    .get(taskId);
  if (!row) throw new Error(`no filed row for ${taskId}`);
  return row.id;
}

test("GET /tasks/events streams live filed events", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/tasks/events", {
      headers: authHeaders(daemon.token),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const taskId = await fileTask(daemon);
    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 1, 1000);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      task_id: taskId,
      kind: "filed",
      actor: "cli",
    });
    expect(typeof events[0]?.at).toBe("number");
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events replays rows from since", async () => {
  const daemon = startTestDaemon();
  try {
    const taskId = await fileTask(daemon);
    const row = daemon.services.db
      .query<
        { at: number },
        [string]
      >(`SELECT at FROM task_events WHERE task_id = ? AND kind = 'filed' ORDER BY id ASC LIMIT 1`)
      .get(taskId);
    expect(row).toBeTruthy();

    const sinceCursor = (row?.at ?? 0) - 1;
    const res = await daemon.fetch(`/tasks/events?since=${String(sinceCursor)}`, {
      headers: authHeaders(daemon.token),
    });
    expect(res.status).toBe(200);
    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 1, 1000);
    expect(events).toHaveLength(1);
    expect(events[0]?.task_id).toBe(taskId);
    expect(events[0]?.kind).toBe("filed");
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events?kind=leased filters out non-leased events", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/tasks/events?kind=leased", {
      headers: authHeaders(daemon.token),
    });
    expect(res.status).toBe(200);

    const taskId = await fileTask(daemon);
    const lease = await postJson(daemon, "/tasks/lease", { agent_id: "codex" });
    expect(lease.status).toBe(200);

    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 1, 1000);
    expect(events).toHaveLength(1);
    expect(events[0]?.task_id).toBe(taskId);
    expect(events[0]?.kind).toBe("leased");
    expect(events[0]?.actor).toBe("codex");
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events fans out the same event to multiple subscribers", async () => {
  const daemon = startTestDaemon();
  try {
    const r1 = await daemon.fetch("/tasks/events", {
      headers: authHeaders(daemon.token),
    });
    const r2 = await daemon.fetch("/tasks/events", {
      headers: authHeaders(daemon.token),
    });

    const taskId = await fileTask(daemon);
    if (r1.body === null || r2.body === null) throw new Error("missing response body");
    const [a, b] = await Promise.all([
      readSseEvents(r1.body, 1, 1000),
      readSseEvents(r2.body, 1, 1000),
    ]);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]?.task_id).toBe(taskId);
    expect(b[0]?.task_id).toBe(taskId);
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events?kind=orchestrate_spawned,orchestrate_warning,orchestrate_terminated filters orchestrate events", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch(
      "/tasks/events?kind=orchestrate_spawned,orchestrate_warning,orchestrate_terminated",
      {
        headers: authHeaders(daemon.token),
      },
    );
    expect(res.status).toBe(200);

    const taskId = "task-orchestrate";
    const baseEvent = {
      task_id: taskId,
      at: Date.now(),
      actor: null,
      payload: { test: true },
    };
    daemon.taskEvents.publish({ ...baseEvent, kind: "orchestrate_spawned" });
    daemon.taskEvents.publish({ ...baseEvent, kind: "orchestrate_warning" });
    daemon.taskEvents.publish({ ...baseEvent, kind: "orchestrate_terminated" });
    daemon.taskEvents.publish({ ...baseEvent, kind: "filed" as const });

    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 3, 1000);
    expect(events).toHaveLength(3);
    expect(events.map((event) => event.kind)).toEqual([
      "orchestrate_spawned",
      "orchestrate_warning",
      "orchestrate_terminated",
    ]);
    expect(events.every((event) => event.task_id === taskId)).toBe(true);
    expect(events.every((event) => event.payload?.test === true)).toBe(true);
    expect(events.some((event) => event.kind === "filed")).toBe(false);
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events?agent= filter is applied before the replay limit", async () => {
  const daemon = startTestDaemon();
  try {
    const taskId = await fileTask(daemon);
    for (let i = 0; i < 201; i++) {
      insertTaskEvent(daemon, { task_id: taskId, at: 1_000 + i, kind: "leased", actor: "other" });
    }
    insertTaskEvent(daemon, { task_id: taskId, at: 2_000, kind: "leased", actor: "codex" });

    const res = await daemon.fetch("/tasks/events?since=0&agent=codex", {
      headers: authHeaders(daemon.token),
    });
    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 2, 500);
    expect(events.map((event) => `${String(event.actor)}:${String(event.at)}`)).toEqual([
      "codex:2000",
    ]);
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events?kind= filter is applied before the replay limit", async () => {
  const daemon = startTestDaemon();
  try {
    const taskId = await fileTask(daemon);
    for (let i = 0; i < 201; i++) {
      insertTaskEvent(daemon, { task_id: taskId, at: 1_000 + i, kind: "leased", actor: "codex" });
    }
    insertTaskEvent(daemon, { task_id: taskId, at: 2_000, kind: "released", actor: null });

    const res = await daemon.fetch("/tasks/events?since=0&kind=released", {
      headers: authHeaders(daemon.token),
    });
    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 2, 500);
    expect(events.map((event) => `${event.kind}:${String(event.at)}`)).toEqual(["released:2000"]);
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events replayed frames carry the task_events id", async () => {
  const daemon = startTestDaemon();
  try {
    const taskId = await fileTask(daemon);
    const rowId = filedRowId(daemon, taskId);

    const res = await daemon.fetch("/tasks/events?since=0&kind=filed", {
      headers: authHeaders(daemon.token),
    });
    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 1, 1000);
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe(rowId);
    expect(events[0]?.frameId).toBe(String(rowId));
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events live frames from the task writer carry the task_events id", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/tasks/events?kind=filed", {
      headers: authHeaders(daemon.token),
    });
    const taskId = await fileTask(daemon);
    const rowId = filedRowId(daemon, taskId);

    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 1, 1000);
    expect(events).toHaveLength(1);
    expect(events[0]?.task_id).toBe(taskId);
    expect(events[0]?.id).toBe(rowId);
    expect(events[0]?.frameId).toBe(String(rowId));
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events?after_id= resumes after the given row id, in id order", async () => {
  const daemon = startTestDaemon();
  try {
    const first = await fileTask(daemon);
    const second = await fileTask(daemon);
    const third = await fileTask(daemon);
    const afterId = filedRowId(daemon, first);
    // `at` runs backwards against insertion order, so id order and at order differ.
    const lateId = insertTaskEvent(daemon, {
      task_id: first,
      at: 1,
      kind: "released",
      actor: null,
    });

    const res = await daemon.fetch(`/tasks/events?after_id=${String(afterId)}`, {
      headers: authHeaders(daemon.token),
    });
    if (res.body === null) throw new Error("missing response body");
    const events = await readSseEvents(res.body, 10, 500);
    const ids = events.map((event) => event.id ?? 0);
    expect(ids.every((id) => id > afterId)).toBe(true);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(events.filter((event) => event.kind === "filed").map((event) => event.task_id)).toEqual([
      second,
      third,
    ]);
    expect(ids.at(-1)).toBe(lateId);
  } finally {
    daemon.stop();
  }
});

test("GET /tasks/events rejects a negative after_id with 400", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/tasks/events?after_id=-1", {
      headers: authHeaders(daemon.token),
    });
    expect(res.status).toBe(400);
  } finally {
    daemon.stop();
  }
});
