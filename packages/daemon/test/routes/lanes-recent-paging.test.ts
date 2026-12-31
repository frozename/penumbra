import { LanesRecentResponseSchema, PAGE_CURSOR_MAX_LENGTH } from "@penumbra/api-contract";
import {
  buildServices,
  insertLane,
  type LaneGateStatus,
  loadSqliteVec,
  migrate,
  type Services,
  type TaskClass,
} from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

interface LaneBody {
  lane_id: string;
  ts_opened: string;
  implementer_handoff: string;
  reviewer_handoff: string | null;
  gate_status: string;
  task_class: string;
}

interface RecentBody {
  lanes: LaneBody[];
  next_cursor?: string | null;
  limit?: number;
  limit_clamped?: boolean;
}

interface ErrorBody {
  error: { code: string; message: string };
}

interface TestDaemon {
  services: Services;
  get: (path: string) => Promise<Response>;
  stop: () => void;
}

const TOKEN = "tok";
const daemons: TestDaemon[] = [];

afterEach(() => {
  for (const daemon of daemons.splice(0)) daemon.stop();
});

function startTestDaemon(): TestDaemon {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const root = mkdtempSync(join(tmpdir(), "lanes-recent-paging-"));
  const services = buildServices({
    env: {},
    input: {},
    storageRoot: root,
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-06-02T00:00:00.000Z"),
  });
  const handler = createDaemonFetchHandler({ services, token: TOKEN });
  const daemon: TestDaemon = {
    services,
    get: (path: string): Promise<Response> =>
      handler(new Request(`http://x${path}`, { headers: { authorization: `Bearer ${TOKEN}` } })),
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
  daemons.push(daemon);
  return daemon;
}

interface SeedLane {
  lane_id: string;
  ts_opened: string;
  implementer_handoff: string;
  gate_status?: LaneGateStatus;
  task_class?: TaskClass;
  reviewer_handoff?: string;
}

function seed(daemon: TestDaemon, lane: SeedLane): void {
  const gate_status = lane.gate_status ?? "passed";
  insertLane(daemon.services.db, {
    lane_id: lane.lane_id,
    ts_opened: lane.ts_opened,
    ...(gate_status === "open" ? {} : { ts_closed: "2026-06-01T23:00:00.000Z" }),
    task_class: lane.task_class ?? "STANDARD",
    implementer_handoff: lane.implementer_handoff,
    gate_status,
  });
  if (lane.reviewer_handoff !== undefined) {
    daemon.services.db.run("UPDATE lane_ledger SET reviewer_handoff = ? WHERE lane_id = ?", [
      lane.reviewer_handoff,
      lane.lane_id,
    ]);
  }
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return `/lanes/recent${text ? `?${text}` : ""}`;
}

async function recent(
  daemon: TestDaemon,
  params: Record<string, string | number | undefined> = {},
): Promise<RecentBody> {
  const res = await daemon.get(query(params));
  expect(res.status).toBe(200);
  return (await res.json()) as RecentBody;
}

async function readAllPages(
  daemon: TestDaemon,
  params: Record<string, string | number | undefined>,
): Promise<{ pages: string[][]; cursors: (string | null | undefined)[] }> {
  const pages: string[][] = [];
  const cursors: (string | null | undefined)[] = [];
  let cursor = typeof params.cursor === "string" ? params.cursor : undefined;
  for (let guard = 0; guard < 500; guard++) {
    const body = await recent(daemon, { ...params, cursor });
    pages.push(body.lanes.map((lane) => lane.lane_id));
    cursors.push(body.next_cursor);
    if (typeof body.next_cursor !== "string") return { pages, cursors };
    cursor = body.next_cursor;
  }
  throw new Error("paging did not terminate");
}

function ids(body: RecentBody): string[] {
  return body.lanes.map((lane) => lane.lane_id);
}

function b64url(value: unknown): string {
  return Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString(
    "base64url",
  );
}

function decodeCursor(cursor: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
}

const T0 = "2026-06-01T09:55:00.000Z";
const T1 = "2026-06-01T10:00:00.000Z";
const T2 = "2026-06-01T10:05:00.000Z";
const T3 = "2026-06-01T10:10:00.000Z";
const T4 = "2026-06-01T10:15:00.000Z";

function seedTwoHandoffs(daemon: TestDaemon): void {
  seed(daemon, {
    lane_id: "lane-a-failed",
    ts_opened: T1,
    implementer_handoff: "handoff-a",
    gate_status: "failed",
    task_class: "BOUNDARY",
  });
  seed(daemon, {
    lane_id: "lane-b-old",
    ts_opened: T0,
    implementer_handoff: "handoff-b",
    gate_status: "passed",
    task_class: "STANDARD",
  });
  seed(daemon, {
    lane_id: "lane-a-passed-old",
    ts_opened: T2,
    implementer_handoff: "handoff-a",
    gate_status: "passed",
    task_class: "STANDARD",
  });
  seed(daemon, {
    lane_id: "lane-a-passed-new",
    ts_opened: T3,
    implementer_handoff: "handoff-a",
    gate_status: "passed",
    task_class: "BOUNDARY",
  });
  seed(daemon, {
    lane_id: "lane-b-new",
    ts_opened: T4,
    implementer_handoff: "handoff-b",
    gate_status: "passed",
    task_class: "BOUNDARY",
    reviewer_handoff: "handoff-a",
  });
}

describe("GET /lanes/recent handoff_id (#767)", () => {
  test("returns only the lanes of that implementer handoff, newest first", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    const body = await recent(daemon, { handoff_id: "handoff-a" });

    expect(ids(body)).toEqual(["lane-a-passed-new", "lane-a-passed-old", "lane-a-failed"]);
    expect(body.lanes.every((lane) => lane.implementer_handoff === "handoff-a")).toBe(true);
    expect(body.next_cursor).toBeNull();
    expect(ids(await recent(daemon, { handoff_id: "handoff-unknown" }))).toEqual([]);
  });

  test("does not match a lane through its reviewer_handoff", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    const reviewedByA = await recent(daemon, { handoff_id: "handoff-a" });
    expect(ids(reviewedByA)).not.toContain("lane-b-new");

    const all = await recent(daemon);
    expect(all.lanes.find((lane) => lane.lane_id === "lane-b-new")?.reviewer_handoff).toBe(
      "handoff-a",
    );
  });

  test("combines with status using AND", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    expect(ids(await recent(daemon, { handoff_id: "handoff-a", status: "passed" }))).toEqual([
      "lane-a-passed-new",
      "lane-a-passed-old",
    ]);
    expect(ids(await recent(daemon, { handoff_id: "handoff-a", status: "failed" }))).toEqual([
      "lane-a-failed",
    ]);
    expect(ids(await recent(daemon, { handoff_id: "handoff-a", status: "open" }))).toEqual([]);
  });

  test("combines with task_class using AND", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    expect(ids(await recent(daemon, { handoff_id: "handoff-a", task_class: "BOUNDARY" }))).toEqual([
      "lane-a-passed-new",
      "lane-a-failed",
    ]);
    expect(ids(await recent(daemon, { handoff_id: "handoff-a", task_class: "TRIVIAL" }))).toEqual(
      [],
    );
  });

  test("combines with since using AND", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    expect(ids(await recent(daemon, { handoff_id: "handoff-a", since: T2 }))).toEqual([
      "lane-a-passed-new",
      "lane-a-passed-old",
    ]);
    // The same instant written with an offset selects the same rows.
    expect(
      ids(await recent(daemon, { handoff_id: "handoff-a", since: "2026-06-01T12:05:00+02:00" })),
    ).toEqual(["lane-a-passed-new", "lane-a-passed-old"]);
  });

  test("combines with limit and reports the truncation through next_cursor", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    const first = await recent(daemon, { handoff_id: "handoff-a", limit: 2 });
    expect(ids(first)).toEqual(["lane-a-passed-new", "lane-a-passed-old"]);
    expect(typeof first.next_cursor).toBe("string");

    const second = await recent(daemon, {
      handoff_id: "handoff-a",
      limit: 2,
      cursor: first.next_cursor ?? undefined,
    });
    expect(ids(second)).toEqual(["lane-a-failed"]);
    expect(second.next_cursor).toBeNull();
  });

  test("combines with every existing filter at once", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    const body = await recent(daemon, {
      handoff_id: "handoff-a",
      status: "passed",
      task_class: "BOUNDARY",
      since: T2,
      limit: 10,
    });

    expect(ids(body)).toEqual(["lane-a-passed-new"]);
    expect(body.next_cursor).toBeNull();
  });

  test("rejects an empty or oversized handoff_id with validation_error", async () => {
    const daemon = startTestDaemon();

    for (const path of ["/lanes/recent?handoff_id=", query({ handoff_id: "h".repeat(257) })]) {
      const res = await daemon.get(path);
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorBody).error.code).toBe("validation_error");
    }
  });
});

describe("GET /lanes/recent cursor paging (#767)", () => {
  // Newest first by (ts_opened DESC, lane_id DESC); four rows share T3.
  const EXPECTED_ORDER = [
    "lane-09",
    "lane-08",
    "lane-07-z",
    "lane-07-m",
    "lane-07-b",
    "lane-07-a",
    "lane-03",
    "lane-02",
    "lane-01",
  ];

  function seedWindow(daemon: TestDaemon): void {
    const rows: [string, string][] = [
      ["lane-07-m", T3],
      ["lane-01", "2026-06-01T09:00:00.000Z"],
      ["lane-09", "2026-06-01T11:00:00.000Z"],
      ["lane-07-a", T3],
      ["lane-03", T2],
      ["lane-07-z", T3],
      ["lane-08", T4],
      ["lane-02", T1],
      ["lane-07-b", T3],
      ["lane-00-before-window", "2026-06-01T08:00:00.000Z"],
    ];
    for (const [index, [lane_id, ts_opened]] of rows.entries()) {
      seed(daemon, {
        lane_id,
        ts_opened,
        implementer_handoff: `handoff-${String(index)}`,
        gate_status: index % 2 === 0 ? "passed" : "failed",
      });
    }
  }

  const SINCE = "2026-06-01T09:00:00.000Z";

  test.each([1, 2, 3, 4, 5, 8])(
    "paging with limit=%d reads every row in the window exactly once and in order",
    async (limit) => {
      const daemon = startTestDaemon();
      seedWindow(daemon);

      const { pages, cursors } = await readAllPages(daemon, { since: SINCE, limit });
      const seen = pages.flat();

      expect(seen).toEqual(EXPECTED_ORDER);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).not.toContain("lane-00-before-window");
      expect(pages).toHaveLength(Math.ceil(EXPECTED_ORDER.length / limit));
      expect(pages.slice(0, -1).every((page) => page.length === limit)).toBe(true);
      expect(cursors.at(-1)).toBeNull();
      expect(cursors.slice(0, -1).every((cursor) => typeof cursor === "string")).toBe(true);
    },
  );

  test("next_cursor is null when the last page is exactly full", async () => {
    const daemon = startTestDaemon();
    seedWindow(daemon);

    const { pages, cursors } = await readAllPages(daemon, { since: SINCE, limit: 3 });

    expect(pages).toEqual([
      ["lane-09", "lane-08", "lane-07-z"],
      ["lane-07-m", "lane-07-b", "lane-07-a"],
      ["lane-03", "lane-02", "lane-01"],
    ]);
    expect(cursors.at(-1)).toBeNull();
  });

  test("next_cursor is null when one page holds the whole window", async () => {
    const daemon = startTestDaemon();
    seedWindow(daemon);

    const exact = await recent(daemon, { since: SINCE, limit: EXPECTED_ORDER.length });
    expect(ids(exact)).toEqual(EXPECTED_ORDER);
    expect(exact.next_cursor).toBeNull();

    const roomy = await recent(daemon, { since: SINCE });
    expect(ids(roomy)).toEqual(EXPECTED_ORDER);
    expect(roomy.next_cursor).toBeNull();

    const empty = await recent(daemon, { since: "2026-06-03T00:00:00.000Z" });
    expect(empty.lanes).toEqual([]);
    expect(empty.next_cursor).toBeNull();
  });

  test("paging keeps the status filter and splits rows that share a timestamp", async () => {
    const daemon = startTestDaemon();
    seedWindow(daemon);

    const { pages } = await readAllPages(daemon, { since: SINCE, status: "passed", limit: 2 });
    const all = await recent(daemon, { since: SINCE, status: "passed" });

    expect(pages.flat()).toEqual(ids(all));
    expect(pages.flat()).toEqual(["lane-09", "lane-08", "lane-07-m", "lane-07-b", "lane-03"]);
  });

  test("paging through one handoff's lanes reads each exactly once", async () => {
    const daemon = startTestDaemon();
    for (let i = 0; i < 7; i++) {
      seed(daemon, {
        lane_id: `lane-target-${String(i)}`,
        ts_opened: i < 4 ? T2 : T3,
        implementer_handoff: "handoff-target",
      });
      seed(daemon, {
        lane_id: `lane-other-${String(i)}`,
        ts_opened: i < 4 ? T2 : T3,
        implementer_handoff: `handoff-other-${String(i)}`,
      });
    }

    const { pages } = await readAllPages(daemon, { handoff_id: "handoff-target", limit: 3 });

    expect(pages.flat()).toEqual([
      "lane-target-6",
      "lane-target-5",
      "lane-target-4",
      "lane-target-3",
      "lane-target-2",
      "lane-target-1",
      "lane-target-0",
    ]);
  });

  test("a lane opened while paging does not repeat or displace older rows", async () => {
    const daemon = startTestDaemon();
    seedWindow(daemon);

    const first = await recent(daemon, { since: SINCE, limit: 4 });
    seed(daemon, {
      lane_id: "lane-10-late",
      ts_opened: "2026-06-01T12:00:00.000Z",
      implementer_handoff: "handoff-late",
    });
    const { pages } = await readAllPages(daemon, {
      since: SINCE,
      limit: 4,
      cursor: first.next_cursor ?? undefined,
    });

    expect([...ids(first), ...pages.flat()]).toEqual(EXPECTED_ORDER);
  });

  test("the cursor holds only a version, the route kind and the last row's position", async () => {
    const daemon = startTestDaemon();
    seedWindow(daemon);

    const body = await recent(daemon, { since: SINCE, limit: 4 });
    if (typeof body.next_cursor !== "string") throw new Error("expected a next_cursor");

    expect(body.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(body.next_cursor)).toEqual({
      v: 1,
      k: "lanes",
      ts: T3,
      id: "lane-07-m",
    });
  });
});

describe("GET /lanes/recent cursor validation (#767)", () => {
  const position = { v: 1, k: "lanes", ts: T3, id: "lane-07-m" };
  const malformed: [string, string][] = [
    ["empty", ""],
    ["not base64url", "not a cursor!"],
    ["an ISO timestamp instead of a cursor", T3],
    ["not JSON", b64url("plain text")],
    ["a cursor for the verdicts route", b64url({ ...position, k: "verdicts" })],
    ["an unknown version", b64url({ ...position, v: 2 })],
    ["an extra key", b64url({ ...position, since: T1 })],
    ["a missing id", b64url({ v: 1, k: "lanes", ts: T3 })],
    ["an empty id", b64url({ ...position, id: "" })],
    ["a numeric id", b64url({ ...position, id: 7 })],
    ["a non-ISO ts", b64url({ ...position, ts: "yesterday" })],
    ["a ts carrying SQL", b64url({ ...position, ts: `${T3}' OR '1'='1` })],
    ["reordered keys", b64url({ id: "lane-07-m", ts: T3, k: "lanes", v: 1 })],
    ["padding", `${b64url(position)}=`],
    ["oversized", "A".repeat(PAGE_CURSOR_MAX_LENGTH + 1)],
  ];

  test.each(malformed)("returns 400 validation_error for %s", async (_label, cursor) => {
    const daemon = startTestDaemon();
    seed(daemon, { lane_id: "lane-1", ts_opened: T1, implementer_handoff: "handoff-1" });

    const res = await daemon.get(`/lanes/recent?cursor=${encodeURIComponent(cursor)}`);

    expect(res.status).toBe(400);
    const body = (await res.json()) as ErrorBody;
    expect(body.error.code).toBe("validation_error");
    expect(typeof body.error.message).toBe("string");
    expect(JSON.stringify(body)).not.toContain("lane-1");
  });

  test("rejects a real cursor after it is truncated, extended or re-serialised", async () => {
    const daemon = startTestDaemon();
    for (let i = 0; i < 4; i++) {
      seed(daemon, {
        lane_id: `lane-${String(i)}`,
        ts_opened: T1,
        implementer_handoff: `handoff-${String(i)}`,
      });
    }
    const first = await recent(daemon, { limit: 2 });
    const cursor = first.next_cursor;
    if (typeof cursor !== "string") throw new Error("expected a next_cursor");
    const decoded = decodeCursor(cursor);
    const tampered = [
      cursor.slice(0, -2),
      cursor.slice(2),
      `${cursor}AA`,
      `${cursor}.${cursor}`,
      b64url(JSON.stringify(decoded, null, 1)),
      b64url({ ...decoded, limit: 5000 }),
      b64url({ ...decoded, v: 99 }),
      b64url({ ...decoded, id: null }),
      b64url({ ...decoded, ts: "9999" }),
    ];

    for (const value of tampered) {
      const res = await daemon.get(query({ limit: 2, cursor: value }));
      expect(res.status).toBe(400);
      expect(((await res.json()) as ErrorBody).error.code).toBe("validation_error");
    }

    const untouched = await recent(daemon, { limit: 2, cursor });
    expect(ids(untouched)).toEqual(["lane-1", "lane-0"]);
  });

  test("a well-formed position is only ever compared as data", async () => {
    const daemon = startTestDaemon();
    seed(daemon, { lane_id: "lane-1", ts_opened: T1, implementer_handoff: "handoff-1" });
    seed(daemon, { lane_id: "lane-2", ts_opened: T2, implementer_handoff: "handoff-2" });
    const hostile = b64url({ v: 1, k: "lanes", ts: T2, id: "x'; DROP TABLE lane_ledger; --" });

    const body = await recent(daemon, { cursor: hostile });

    // "lane-2" sorts below the forged id at the same timestamp, so it is still in range.
    expect(ids(body)).toEqual(["lane-2", "lane-1"]);
    expect(ids(await recent(daemon))).toEqual(["lane-2", "lane-1"]);
  });
});

describe("GET /lanes/recent compatibility (#767)", () => {
  test("without the new parameters the response is the prior one plus additive fields", async () => {
    const daemon = startTestDaemon();
    seed(daemon, {
      lane_id: "lane-open",
      ts_opened: T3,
      implementer_handoff: "handoff-3",
      gate_status: "open",
      task_class: "TRIVIAL",
    });
    seed(daemon, {
      lane_id: "lane-passed",
      ts_opened: T2,
      implementer_handoff: "handoff-2",
      gate_status: "passed",
      task_class: "BOUNDARY",
      reviewer_handoff: "handoff-review",
    });
    seed(daemon, {
      lane_id: "lane-failed",
      ts_opened: T1,
      implementer_handoff: "handoff-1",
      gate_status: "failed",
    });

    const res = await daemon.get("/lanes/recent");
    expect(res.status).toBe(200);
    const raw = (await res.json()) as Record<string, unknown>;
    const { limit, limit_clamped, next_cursor, ...prior } = raw;

    // Golden: the body as it was before #767.
    expect(prior).toEqual({
      lanes: [
        {
          lane_id: "lane-open",
          ts_opened: T3,
          ts_closed: null,
          task_class: "TRIVIAL",
          implementer_handoff: "handoff-3",
          reviewer_handoff: null,
          gate_status: "open",
          recalled_memory_ids: [],
          recalled_query: null,
          override_reason: null,
          metadata_json: "{}",
        },
        {
          lane_id: "lane-passed",
          ts_opened: T2,
          ts_closed: "2026-06-01T23:00:00.000Z",
          task_class: "BOUNDARY",
          implementer_handoff: "handoff-2",
          reviewer_handoff: "handoff-review",
          gate_status: "passed",
          recalled_memory_ids: [],
          recalled_query: null,
          override_reason: null,
          metadata_json: "{}",
        },
        {
          lane_id: "lane-failed",
          ts_opened: T1,
          ts_closed: "2026-06-01T23:00:00.000Z",
          task_class: "STANDARD",
          implementer_handoff: "handoff-1",
          reviewer_handoff: null,
          gate_status: "failed",
          recalled_memory_ids: [],
          recalled_query: null,
          override_reason: null,
          metadata_json: "{}",
        },
      ],
    });
    expect({ limit, limit_clamped, next_cursor }).toEqual({
      limit: 50,
      limit_clamped: false,
      next_cursor: null,
    });
    expect(Object.keys(raw).sort()).toEqual(["lanes", "limit", "limit_clamped", "next_cursor"]);
    expect(LanesRecentResponseSchema.safeParse(raw).success).toBe(true);
  });

  test("the existing filters select the same rows as before", async () => {
    const daemon = startTestDaemon();
    seedTwoHandoffs(daemon);

    expect(ids(await recent(daemon, { status: "failed" }))).toEqual(["lane-a-failed"]);
    expect(ids(await recent(daemon, { task_class: "STANDARD" }))).toEqual([
      "lane-a-passed-old",
      "lane-b-old",
    ]);
    expect(ids(await recent(daemon, { since: T3 }))).toEqual(["lane-b-new", "lane-a-passed-new"]);
    expect(ids(await recent(daemon, { limit: 2 }))).toEqual(["lane-b-new", "lane-a-passed-new"]);
    expect(ids(await recent(daemon))).toEqual([
      "lane-b-new",
      "lane-a-passed-new",
      "lane-a-passed-old",
      "lane-a-failed",
      "lane-b-old",
    ]);
  });

  test("an invalid since still returns the prior validation_error", async () => {
    const daemon = startTestDaemon();

    const res = await daemon.get("/lanes/recent?since=not-a-date");

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: { code: "validation_error", message: "since must be an ISO timestamp" },
    });
  });
});

describe("GET /lanes/recent limit clamp (#767)", () => {
  test("reports the applied limit and whether the requested one was clamped", async () => {
    const daemon = startTestDaemon();
    seed(daemon, { lane_id: "lane-1", ts_opened: T1, implementer_handoff: "handoff-1" });

    const byDefault = await recent(daemon);
    expect({ limit: byDefault.limit, clamped: byDefault.limit_clamped }).toEqual({
      limit: 50,
      clamped: false,
    });

    const small = await recent(daemon, { limit: 5 });
    expect({ limit: small.limit, clamped: small.limit_clamped }).toEqual({
      limit: 5,
      clamped: false,
    });

    const atCap = await recent(daemon, { limit: 200 });
    expect({ limit: atCap.limit, clamped: atCap.limit_clamped }).toEqual({
      limit: 200,
      clamped: false,
    });

    const overCap = await recent(daemon, { limit: 999 });
    expect({ limit: overCap.limit, clamped: overCap.limit_clamped }).toEqual({
      limit: 200,
      clamped: true,
    });
  });

  test("a clamped read past 200 rows is marked truncated and can be continued", async () => {
    const daemon = startTestDaemon();
    daemon.services.db.transaction(() => {
      for (let i = 0; i < 205; i++) {
        seed(daemon, {
          lane_id: `lane-${String(i).padStart(3, "0")}`,
          ts_opened: new Date(Date.parse(T1) + Math.floor(i / 3) * 1000).toISOString(),
          implementer_handoff: `handoff-${String(i)}`,
        });
      }
    })();

    const first = await recent(daemon, { limit: 999 });
    expect(first.lanes).toHaveLength(200);
    expect(first.limit).toBe(200);
    expect(first.limit_clamped).toBe(true);
    expect(typeof first.next_cursor).toBe("string");

    const rest = await recent(daemon, { limit: 999, cursor: first.next_cursor ?? undefined });
    expect(rest.lanes).toHaveLength(5);
    expect(rest.next_cursor).toBeNull();

    const seen = [...ids(first), ...ids(rest)];
    const expected = Array.from(
      { length: 205 },
      (_unused, i) => `lane-${String(204 - i).padStart(3, "0")}`,
    );
    expect(seen).toEqual(expected);
  });
});
