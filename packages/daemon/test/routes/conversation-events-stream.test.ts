import { type ConversationEvent, ConversationEventSchema } from "@penumbra/api-contract";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import {
  type ConversationEventsStreamOpts,
  conversationEventsStreamRoute,
} from "@src/routes/conversation-events.js";
import { createT0RetentionWorker } from "@src/workers/t0-retention.js";

import { makeTempDaemon, type TempDaemon } from "../helpers.js";

const CONV = "7f2d9c64-0000-4000-8000-00000000c0a2";
const ENV = { PENUMBRA_CONVERSATION_EVENTS: "1" };

interface Frame {
  id?: string;
  event?: string;
  data?: ConversationEvent;
  comment?: string;
}

let daemon: TempDaemon;
let server: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  daemon = makeTempDaemon({ routesOnly: true });
});

afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  daemon.stop();
});

function insert(id: string, opts: { type?: string; ts?: string } = {}): number {
  const ts = opts.ts ?? "2026-04-23T11:00:00.000Z";
  daemon.services.db.run(
    `INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, session_id,
       event_type, lane, payload_json)
     VALUES (?, ?, ?, 'agentchat', 'u', 'm', ?, ?, 'local', ?)`,
    [id, ts, ts, CONV, opts.type ?? "agent-response", JSON.stringify({ text: id })],
  );
  return daemon.services.db
    .query<{ r: number }, [string]>("SELECT rowid AS r FROM t0_events WHERE event_id = ?")
    .get(id)!.r;
}

/** Rows of an ended session carried over by `penumbra import`: old ingest_ts, newest rowids. */
function importEndedSession(count: number): void {
  const old = "2026-01-01T00:00:00.000Z";
  daemon.services.db.run(
    `INSERT INTO t1_rollups (rollup_id, project_id, user_id, session_id, started_at, ended_at,
       n_events, lane_breakdown_json, provider_breakdown_json)
     VALUES ('r-imported', 'p', 'u', 'imported', ?, ?, ?, '{}', '{}')`,
    [old, old, count],
  );
  for (let i = 0; i < count; i += 1) {
    daemon.services.db.run(
      `INSERT INTO t0_events (event_id, ts, ingest_ts, source, user_id, machine_id, session_id,
         event_type, lane, payload_json)
       VALUES (?, ?, ?, 'agentchat', 'u', 'm', 'imported', 'agent-response', 'local', '{}')`,
      [`imported-${String(i)}`, old, old],
    );
  }
}

function cursorOf(rowid: number): string {
  return String(rowid).padStart(20, "0");
}

function parseFrame(raw: string): Frame {
  const frame: Frame = {};
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) frame.comment = line.slice(1).trim();
    else if (line.startsWith("id: ")) frame.id = line.slice(4);
    else if (line.startsWith("event: ")) frame.event = line.slice(7);
    else if (line.startsWith("data: ")) {
      frame.data = ConversationEventSchema.parse(JSON.parse(line.slice(6)));
    }
  }
  return frame;
}

/** Serves the route from a port-0 fixture server so client aborts are real socket closes. */
function startFixture(opts: ConversationEventsStreamOpts = {}): string {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const id = /^\/conversations\/([^/]+)\/events\/stream$/.exec(new URL(req.url).pathname)?.[1];
      if (id === undefined) return new Response("not found", { status: 404 });
      return conversationEventsStreamRoute(req, id, daemon.services, {
        env: ENV,
        pollMs: 10,
        ...opts,
      });
    },
  });
  return `http://127.0.0.1:${String(server.port)}/conversations/${CONV}/events/stream`;
}

interface SseClient {
  readonly frames: Frame[];
  events(): ConversationEvent[];
  until(done: (client: SseClient) => boolean, timeoutMs?: number): Promise<void>;
  close(): void;
}

async function openSse(url: string, headers: Record<string, string> = {}): Promise<SseClient> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  if (!res.body) throw new Error("SSE response missing body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending: ReturnType<typeof reader.read> | undefined;
  let buffer = "";

  const client: SseClient = {
    frames: [],
    events: () => client.frames.flatMap((frame) => (frame.data ? [frame.data] : [])),
    async until(done, timeoutMs = 2000): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (!done(client)) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`timed out; frames: ${JSON.stringify(client.frames)}`);
        pending ??= reader.read();
        const chunk = await Promise.race([pending, Bun.sleep(remaining).then(() => null)]);
        if (chunk === null) continue;
        pending = undefined;
        if (chunk.done) throw new Error("stream ended early");
        buffer += decoder.decode(chunk.value as Uint8Array, { stream: true });
        const parts = buffer.split("\n\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) if (part.trim() !== "") client.frames.push(parseFrame(part));
      }
    },
    close: (): void => {
      controller.abort();
    },
  };
  return client;
}

describe("GET /conversations/:id/events/stream", () => {
  test("frames carry id equal to the cursor", async () => {
    const a = insert("a");
    const b = insert("b", { type: "agent-tool-use" });
    const client = await openSse(startFixture());
    try {
      await client.until((c) => c.events().length === 2);

      expect(client.frames[0]?.comment).toBe("ok");
      const dataFrames = client.frames.filter((frame) => frame.data);
      expect(dataFrames.map((frame) => frame.id)).toEqual([cursorOf(a), cursorOf(b)]);
      expect(dataFrames.map((frame) => frame.data?.cursor)).toEqual([cursorOf(a), cursorOf(b)]);
      expect(dataFrames.map((frame) => frame.event)).toEqual(["agent-response", "agent-tool-use"]);
    } finally {
      client.close();
    }
  });

  test("Last-Event-ID resumes after that row", async () => {
    insert("a");
    const b = insert("b");
    insert("c");
    insert("d");
    const url = startFixture();

    const client = await openSse(`${url}?after=${cursorOf(1)}`, {
      "last-event-id": cursorOf(b),
    });
    try {
      await client.until((c) => c.events().length === 2);
      expect(client.events().map((event) => event.event_id)).toEqual(["c", "d"]);
    } finally {
      client.close();
    }

    const fromQuery = await openSse(`${url}?after=${cursorOf(b)}`);
    try {
      await fromQuery.until((c) => c.events().length === 2);
      expect(fromQuery.events().map((event) => event.event_id)).toEqual(["c", "d"]);
    } finally {
      fromQuery.close();
    }
  });

  test("rows inserted while connected are delivered once", async () => {
    insert("before");
    const client = await openSse(startFixture({ batchSize: 2 }));
    try {
      await client.until((c) => c.events().length === 1);
      for (let i = 0; i < 5; i += 1) insert(`live-${String(i)}`);
      insert("late-ts", { ts: "2026-01-01T00:00:00.000Z" });
      await client.until((c) => c.events().length === 7);
      await Bun.sleep(100);
      insert("last");
      await client.until((c) => c.events().length === 8);
      await Bun.sleep(100);

      const seen = client.events().map((event) => event.event_id);
      expect(seen).toEqual([
        "before",
        "live-0",
        "live-1",
        "live-2",
        "live-3",
        "live-4",
        "late-ts",
        "last",
      ]);
    } finally {
      client.close();
    }
  });

  test("rows inserted after retention prunes imported rows are still delivered", async () => {
    insert("before");
    const client = await openSse(startFixture());
    try {
      await client.until((c) => c.events().length === 1);
      importEndedSession(5);
      await Bun.sleep(100);
      await createT0RetentionWorker({
        services: daemon.services,
        retentionDays: 30,
        keepNewestRow: true,
      }).tick();
      for (let i = 0; i < 3; i += 1) insert(`live-${String(i)}`);

      await client.until((c) => c.events().length === 4);
      expect(client.events().map((event) => event.event_id)).toEqual([
        "before",
        "live-0",
        "live-1",
        "live-2",
      ]);
    } finally {
      client.close();
    }
  });

  test("a types filter limits the replay and the live tail", async () => {
    insert("thought", { type: "agent-thought" });
    insert("response");
    const client = await openSse(`${startFixture()}?types=agent-response`);
    try {
      await client.until((c) => c.events().length === 1);
      insert("thought-live", { type: "agent-thought" });
      insert("response-live");
      await client.until((c) => c.events().length === 2);
      expect(client.events().map((event) => event.event_id)).toEqual(["response", "response-live"]);
    } finally {
      client.close();
    }
  });

  test("emits resync when the cursor is older than retention", async () => {
    const a = insert("a");
    insert("b");
    const c = insert("c");
    daemon.services.db.run("DELETE FROM t0_events WHERE event_id IN ('a', 'b')");

    const client = await openSse(startFixture(), { "last-event-id": cursorOf(a) });
    try {
      await client.until((cl) => cl.events().length === 1);
      expect(client.frames[0]?.comment).toBe(`resync oldest=${cursorOf(c)}`);
      expect(client.events().map((event) => event.event_id)).toEqual(["c"]);
    } finally {
      client.close();
    }
  });

  test("emits a bare resync when no row of the conversation is retained", async () => {
    const a = insert("a");
    daemon.services.db.run("DELETE FROM t0_events");

    const client = await openSse(startFixture(), { "last-event-id": cursorOf(a) });
    try {
      await client.until((cl) => cl.frames.length === 1);
      expect(client.frames[0]?.comment).toBe("resync");
    } finally {
      client.close();
    }
  });

  test("sends keepalives while idle", async () => {
    const client = await openSse(startFixture({ keepaliveMs: 30 }));
    try {
      await client.until((c) => c.frames.some((frame) => frame.comment === "keepalive"));
    } finally {
      client.close();
    }
  });

  test("closes cleanly on client abort", async () => {
    insert("a");
    const queries = spyOn(daemon.services.db, "query");
    const client = await openSse(startFixture());
    await client.until((c) => c.events().length === 1);
    await Bun.sleep(50);
    expect(queries.mock.calls.length).toBeGreaterThan(2);

    client.close();
    await Bun.sleep(100);
    const afterAbort = queries.mock.calls.length;
    await Bun.sleep(150);

    expect(queries.mock.calls.length).toBe(afterAbort);
    queries.mockRestore();
  });

  test("rejects a malformed Last-Event-ID or after with 400", async () => {
    const url = startFixture();
    for (const [path, headers] of [
      [url, { "last-event-id": "permission-1:3" }],
      [`${url}?after=12`, {}],
      [`${url}?limit=5`, {}],
    ] as const) {
      const res = await fetch(path, { headers });
      expect(res.status).toBe(400);
    }
  });

  test("answers 404 with the flag off", () => {
    const res = conversationEventsStreamRoute(
      new Request(`http://x/conversations/${CONV}/events/stream`),
      CONV,
      daemon.services,
      { env: {} },
    );
    expect(res.status).toBe(404);
  });
});
