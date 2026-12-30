import { type DispatchEvent, DispatchEventSchema } from "@penumbra/api-contract";
import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDaemonFetchHandler } from "@src/serve.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  // Optional Homebrew SQLite is unavailable in some CI images.
}

function startTestDaemon(): {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  services: Services;
  token: string;
  stop: () => void;
} {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });

  const root = mkdtempSync(join(tmpdir(), "dispatch-events-stream-"));
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: root,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-04-23T12:00:00.000Z"),
  });

  const token = "tok";
  const handler = createDaemonFetchHandler({ services, token });

  return {
    fetch: (path, init) => handler(new Request(`http://x${path}`, init)),
    services,
    token,
    stop: (): void => {
      try {
        services.supervisor.stopAll();
      } catch {
        // Tests should still release the temp directory if shutdown races.
      }
      try {
        db.close();
      } catch {
        // Closing an already-finalized in-memory database is harmless here.
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function authHeaders(token: string, headers: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...headers };
}

interface SseFrames {
  data: DispatchEvent[];
  comments: string[];
  frameIds: (string | null)[];
}

function collectSseFrame(frame: string, out: SseFrames): void {
  const trimmed = frame.trim();
  if (!trimmed) return;
  if (trimmed.startsWith(":")) {
    out.comments.push(trimmed);
    return;
  }
  const lines = frame.split("\n");
  const dataLine = lines.find((line) => line.startsWith("data: "));
  if (!dataLine) return;
  const parsed: unknown = JSON.parse(dataLine.slice(6));
  out.data.push(DispatchEventSchema.parse(parsed));
  const idLine = lines.find((line) => line.startsWith("id: "));
  out.frameIds.push(idLine ? idLine.slice(4) : null);
}

async function readSseFrames(
  stream: ReadableStream<Uint8Array>,
  n: number,
  timeoutMs = 1000,
): Promise<SseFrames> {
  const reader = stream.getReader();
  const out: SseFrames = { data: [], comments: [], frameIds: [] };
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  while (out.data.length < n && Date.now() < deadline) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((resolve) =>
        setTimeout(
          () => {
            resolve({ value: undefined, done: true });
          },
          Math.max(1, deadline - Date.now()),
        ),
      ),
    ]);
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const frames = buf.split("\n\n");
    buf = frames.pop() ?? "";
    for (const frame of frames) {
      collectSseFrame(frame, out);
    }
  }
  reader.releaseLock();
  return out;
}

function rowId(services: Services, handoffId: string, kind: string): number {
  const row = services.dispatchEventLog
    .listByHandoff(handoffId)
    .find((event) => event.kind === kind);
  if (!row) throw new Error(`no ${kind} row for ${handoffId}`);
  return row.id;
}

test("GET /dispatch/events/stream returns 200 + text/event-stream", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/dispatch/events/stream", {
      headers: authHeaders(daemon.token),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    daemon.services.dispatchEventLog.record({
      handoff_id: "h-bootstrap",
      source: "daemon",
      kind: "claim",
      ts: "2026-04-23T12:00:00.000Z",
    });
    const { data, comments } = await readSseFrames(res.body!, 1, 1000);
    expect(data).toHaveLength(1);
    // Bootstrap frame `: ok` is sent before live events.
    expect(comments.some((c) => c.includes(": ok"))).toBe(true);
  } finally {
    daemon.stop();
  }
});

test("streams a live event published via dispatchEventLog.record", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/dispatch/events/stream", {
      headers: authHeaders(daemon.token),
    });

    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      worker_id: "w-1",
      source: "worker",
      kind: "dispatch.start",
      ts: "2026-04-23T12:00:00.000Z",
      meta: { foo: "bar" },
    });

    const { data } = await readSseFrames(res.body!, 1, 1000);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      handoff_id: "h-1",
      worker_id: "w-1",
      source: "worker",
      kind: "dispatch.start",
      ts: "2026-04-23T12:00:00.000Z",
      meta: { foo: "bar" },
    });
  } finally {
    daemon.stop();
  }
});

test("replays rows from `since` (unix ms) before live events", async () => {
  const daemon = startTestDaemon();
  try {
    daemon.services.dispatchEventLog.recordBatch([
      {
        handoff_id: "h-1",
        source: "daemon",
        kind: "dispatch.start",
        ts: "2026-04-23T12:00:00.000Z",
      },
      {
        handoff_id: "h-2",
        source: "worker",
        kind: "heartbeat.received",
        ts: "2026-04-23T12:00:01.000Z",
      },
    ]);

    const since = new Date("2026-04-23T11:59:59.000Z").getTime();
    const res = await daemon.fetch(`/dispatch/events/stream?since=${String(since)}`, {
      headers: authHeaders(daemon.token),
    });

    const { data } = await readSseFrames(res.body!, 2, 1000);
    expect(data.map((e) => e.handoff_id)).toEqual(["h-1", "h-2"]);
  } finally {
    daemon.stop();
  }
});

test("?handoff_id filter rejects non-matching live events", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/dispatch/events/stream?handoff_id=h-target", {
      headers: authHeaders(daemon.token),
    });

    const baseEvent = {
      source: "worker" as const,
      kind: "dispatch.start" as const,
      ts: "2026-04-23T12:00:00.000Z",
    };
    daemon.services.dispatchEventLog.record({ ...baseEvent, handoff_id: "h-other" });
    daemon.services.dispatchEventLog.record({ ...baseEvent, handoff_id: "h-target" });

    const { data } = await readSseFrames(res.body!, 1, 1000);
    expect(data).toHaveLength(1);
    expect(data[0]).toBeDefined();
    expect(data[0]?.handoff_id).toBe("h-target");
  } finally {
    daemon.stop();
  }
});

test("?source=daemon filters out worker-emitted events", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/dispatch/events/stream?source=daemon", {
      headers: authHeaders(daemon.token),
    });

    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      source: "worker",
      kind: "dispatch.start",
      ts: "2026-04-23T12:00:00.000Z",
    });
    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      source: "daemon",
      kind: "claim",
      ts: "2026-04-23T12:00:01.000Z",
    });

    const { data } = await readSseFrames(res.body!, 1, 1000);
    expect(data).toHaveLength(1);
    expect(data[0]).toBeDefined();
    expect(data[0]?.source).toBe("daemon");
    expect(data[0]?.kind).toBe("claim");
  } finally {
    daemon.stop();
  }
});

test("?kind=dispatch.start,claim filters multi-kind", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/dispatch/events/stream?kind=dispatch.start,claim", {
      headers: authHeaders(daemon.token),
    });

    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      source: "worker",
      kind: "dispatch.start",
      ts: "2026-04-23T12:00:00.000Z",
    });
    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      source: "worker",
      kind: "heartbeat.received",
      ts: "2026-04-23T12:00:01.000Z",
    });
    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      source: "daemon",
      kind: "claim",
      ts: "2026-04-23T12:00:02.000Z",
    });

    const { data } = await readSseFrames(res.body!, 2, 1000);
    expect(data.map((e) => e.kind)).toEqual(["dispatch.start", "claim"]);
  } finally {
    daemon.stop();
  }
});

test("rejects invalid kind with 400", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/dispatch/events/stream?kind=not.a.kind", {
      headers: authHeaders(daemon.token),
    });
    expect(res.status).toBe(400);
  } finally {
    daemon.stop();
  }
});

test("with the artifact manifest flag off, ?kind=artifact.manifest is an unknown kind", async () => {
  const daemon = startTestDaemon();
  try {
    const get = async (kind: string): Promise<{ status: number; body: string }> => {
      const res = await daemon.fetch(`/dispatch/events/stream?kind=${kind}`, {
        headers: authHeaders(daemon.token),
      });
      return { status: res.status, body: await res.text() };
    };
    const manifest = await get("artifact.manifest");
    expect(manifest.status).toBe(400);
    expect(manifest.body).not.toContain("artifact.manifest");
  } finally {
    daemon.stop();
  }
});

test("handoff filter is applied before the replay limit", async () => {
  const daemon = startTestDaemon();
  try {
    const unrelated = Array.from({ length: 201 }, (_, i) => ({
      handoff_id: `h-other-${String(i)}`,
      source: "worker" as const,
      kind: "heartbeat.received" as const,
      ts: "2026-04-23T12:00:00.000Z",
    }));
    daemon.services.dispatchEventLog.recordBatch(unrelated);
    daemon.services.dispatchEventLog.record({
      handoff_id: "h-target",
      source: "worker",
      kind: "dispatch.start",
      ts: "2026-04-23T12:00:01.000Z",
    });

    const since = new Date("2026-04-23T11:59:59.000Z").getTime();
    const res = await daemon.fetch(
      `/dispatch/events/stream?since=${String(since)}&handoff_id=h-target`,
      { headers: authHeaders(daemon.token) },
    );

    const { data } = await readSseFrames(res.body!, 1, 1000);
    expect(data.map((e) => e.handoff_id)).toEqual(["h-target"]);
  } finally {
    daemon.stop();
  }
});

test("kind and source filters are applied before the replay limit", async () => {
  const daemon = startTestDaemon();
  try {
    const unrelated = Array.from({ length: 201 }, () => ({
      handoff_id: "h-1",
      source: "worker" as const,
      kind: "heartbeat.received" as const,
      ts: "2026-04-23T12:00:00.000Z",
    }));
    daemon.services.dispatchEventLog.recordBatch([
      ...unrelated,
      { handoff_id: "h-1", source: "worker", kind: "claim", ts: "2026-04-23T12:00:01.000Z" },
      { handoff_id: "h-1", source: "daemon", kind: "claim", ts: "2026-04-23T12:00:02.000Z" },
    ]);

    const since = new Date("2026-04-23T11:59:59.000Z").getTime();
    const res = await daemon.fetch(
      `/dispatch/events/stream?since=${String(since)}&kind=claim&source=daemon`,
      { headers: authHeaders(daemon.token) },
    );

    const { data } = await readSseFrames(res.body!, 1, 1000);
    expect(data.map((e) => `${e.source}:${e.kind}`)).toEqual(["daemon:claim"]);
  } finally {
    daemon.stop();
  }
});

test("after_id replays rows with a greater id, in id order", async () => {
  const daemon = startTestDaemon();
  try {
    // ts runs backwards against insertion order, so id order and ts order differ.
    daemon.services.dispatchEventLog.recordBatch([
      { handoff_id: "h-1", source: "worker", kind: "claim", ts: "2026-04-23T12:00:09.000Z" },
      {
        handoff_id: "h-1",
        source: "worker",
        kind: "dispatch.start",
        ts: "2026-04-23T12:00:08.000Z",
      },
      {
        handoff_id: "h-1",
        source: "worker",
        kind: "agent.thought",
        ts: "2026-04-23T12:00:07.000Z",
      },
      { handoff_id: "h-1", source: "worker", kind: "dispatch.end", ts: "2026-04-23T12:00:06.000Z" },
    ]);
    const afterId = rowId(daemon.services, "h-1", "claim");

    const res = await daemon.fetch(`/dispatch/events/stream?after_id=${String(afterId)}`, {
      headers: authHeaders(daemon.token),
    });

    const { data } = await readSseFrames(res.body!, 4, 500);
    expect(data.map((e) => e.kind)).toEqual(["dispatch.start", "agent.thought", "dispatch.end"]);
    expect(data.every((e) => (e.id ?? 0) > afterId)).toBe(true);
  } finally {
    daemon.stop();
  }
});

test("after_id combines with filters and since", async () => {
  const daemon = startTestDaemon();
  try {
    daemon.services.dispatchEventLog.recordBatch([
      { handoff_id: "h-1", source: "worker", kind: "claim", ts: "2026-04-23T12:00:00.000Z" },
      { handoff_id: "h-2", source: "worker", kind: "claim", ts: "2026-04-23T12:00:01.000Z" },
      {
        handoff_id: "h-1",
        source: "worker",
        kind: "dispatch.start",
        ts: "2026-04-23T11:00:00.000Z",
      },
      { handoff_id: "h-1", source: "worker", kind: "dispatch.end", ts: "2026-04-23T12:00:02.000Z" },
    ]);
    const afterId = rowId(daemon.services, "h-1", "claim");
    const since = new Date("2026-04-23T11:59:59.000Z").getTime();

    const res = await daemon.fetch(
      `/dispatch/events/stream?after_id=${String(afterId)}&since=${String(since)}&handoff_id=h-1`,
      { headers: authHeaders(daemon.token) },
    );

    const { data } = await readSseFrames(res.body!, 3, 500);
    expect(data.map((e) => e.kind)).toEqual(["dispatch.end"]);
  } finally {
    daemon.stop();
  }
});

test("rejects a negative after_id with 400", async () => {
  const daemon = startTestDaemon();
  try {
    const res = await daemon.fetch("/dispatch/events/stream?after_id=-1", {
      headers: authHeaders(daemon.token),
    });
    expect(res.status).toBe(400);
  } finally {
    daemon.stop();
  }
});

test("replayed and live frames carry the dispatch_events id", async () => {
  const daemon = startTestDaemon();
  try {
    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      source: "worker",
      kind: "claim",
      ts: "2026-04-23T12:00:00.000Z",
    });
    const replayedId = rowId(daemon.services, "h-1", "claim");

    const res = await daemon.fetch("/dispatch/events/stream?after_id=0", {
      headers: authHeaders(daemon.token),
    });
    daemon.services.dispatchEventLog.record({
      handoff_id: "h-1",
      source: "worker",
      kind: "dispatch.start",
      ts: "2026-04-23T12:00:01.000Z",
    });
    const liveId = rowId(daemon.services, "h-1", "dispatch.start");

    const { data, frameIds } = await readSseFrames(res.body!, 2, 1000);
    expect(data.map((e) => e.kind)).toEqual(["claim", "dispatch.start"]);
    expect(data.map((e) => e.id)).toEqual([replayedId, liveId]);
    expect(frameIds).toEqual([String(replayedId), String(liveId)]);
  } finally {
    daemon.stop();
  }
});

test("GET /dispatch/events rows carry the same ids as stream frames", async () => {
  const daemon = startTestDaemon();
  try {
    daemon.services.dispatchEventLog.recordBatch([
      { handoff_id: "h-1", source: "worker", kind: "claim", ts: "2026-04-23T12:00:00.000Z" },
      {
        handoff_id: "h-1",
        source: "worker",
        kind: "dispatch.start",
        ts: "2026-04-23T12:00:01.000Z",
      },
    ]);

    const list = await daemon.fetch("/dispatch/events?handoff_id=h-1", {
      headers: authHeaders(daemon.token),
    });
    const body = (await list.json()) as { events: { id?: number; kind: string }[] };
    const stream = await daemon.fetch("/dispatch/events/stream?after_id=0&handoff_id=h-1", {
      headers: authHeaders(daemon.token),
    });
    const { data } = await readSseFrames(stream.body!, 2, 1000);

    expect(body.events.map((e) => e.id)).toEqual([
      rowId(daemon.services, "h-1", "claim"),
      rowId(daemon.services, "h-1", "dispatch.start"),
    ]);
    expect(data.map((e) => e.id)).toEqual(body.events.map((e) => e.id));
  } finally {
    daemon.stop();
  }
});
