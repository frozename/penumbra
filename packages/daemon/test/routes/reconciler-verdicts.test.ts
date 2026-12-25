import { PAGE_CURSOR_MAX_LENGTH } from "@penumbra/api-contract";
import { buildServices, loadSqliteVec, migrate, type Services } from "@penumbra/core";
import { TestEmbedder } from "@penumbra/core/testing";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { reconcilerVerdictsRoute } from "@src/routes/reconciler.js";
import { createDaemonFetchHandler } from "@src/serve.js";

interface VerdictRow {
  event_id: string;
  handoff_id: string;
  conversation_id: string;
  to_agent: string;
  chain_task_type: string;
  verdict: {
    branch: string;
    typecheck: string;
    tests: string;
    pr_url: string | null;
    summary: string;
  };
}
interface VerdictsBody {
  verdicts: VerdictRow[];
  next_cursor?: string | null;
}
interface InvalidParamsBody {
  error: { code: string; issues: { path: (string | number)[]; message: string }[] };
}

function services(): Services {
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  let n = 0;
  return buildServices({
    env: {},
    input: {},
    storageRoot: "/tmp/reconciler-verdicts-test",
    db,
    embedder: new TestEmbedder({ dim: 384 }),
    clock: () => new Date("2026-05-08T00:00:00.000Z"),
    uuid: () => `id-${String(++n)}`,
  });
}

function seedHandoff(
  svc: Services,
  handoffId: string,
  conversationId: string,
  agent = "codex-mini",
): void {
  svc.handoffWriter.createApproved({
    handoff_id: handoffId,
    ts: "2026-05-08T00:00:00.000Z",
    project_id: null,
    conversation_id: conversationId,
    from: "user",
    to: agent,
    to_role: null,
    message: `dispatch ${handoffId}`,
    triggered_by_event_id: `evt-${handoffId}`,
    resolved_by: "chain-start",
    resolved_at: null,
    chain_max_hops: null,
    chain_trust_mode: null,
    chain_task_type: "implement_small",
    use_worktree: true,
    parent_handoff_id: null,
    branch_base: null,
    open_pr_on_review: false,
  });
}

function writeVerdictEvent(
  svc: Services,
  input: {
    event_id: string;
    ts: string;
    handoff_id: string | null;
    conversation_id: string;
    pr_url: string | null;
  },
): void {
  const handoffLabel = input.handoff_id ?? "none";
  svc.t0Writer.write({
    event_id: input.event_id,
    ts: input.ts,
    ingest_ts: input.ts,
    source: "agentchat",
    source_detail: "merge-reconciler",
    project_id: null,
    user_id: "local-user",
    machine_id: "machine-1",
    session_id: input.conversation_id,
    event_type: "reconciler.verdict",
    lane: "local",
    provider: null,
    model: null,
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
    latency_ms: null,
    request_id: null,
    payload_json: {
      ...(input.handoff_id === null ? {} : { handoff_id: input.handoff_id }),
      conversation_id: input.conversation_id,
      branch: `agent/${handoffLabel}`,
      head_sha: `head-${handoffLabel}`,
      base_sha: "base-main",
      typecheck: "pass",
      tests: "pass",
      files_changed: 1,
      lines_added: 2,
      lines_deleted: 1,
      ff_mergeable: true,
      rebase_required: false,
      pr_url: input.pr_url,
      verified_at: input.ts,
      duration_ms: 1234,
      summary: "ready to land",
    },
    payload_summary: "ready to land",
    origin: null,
  });
}

describe("reconcilerVerdictsRoute", () => {
  test("returns reconciler verdict events joined with handoff metadata", async () => {
    const svc = services();
    seedHandoff(svc, "h-1", "c-1");
    writeVerdictEvent(svc, {
      event_id: "v-1",
      ts: "2026-05-08T00:01:00.000Z",
      handoff_id: "h-1",
      conversation_id: "c-1",
      pr_url: null,
    });

    const res = reconcilerVerdictsRoute(new Request("http://x/reconciler/verdicts?limit=10"), svc);
    expect(res.status).toBe(200);
    const body = (await res.json()) as VerdictsBody;
    expect(body.verdicts).toHaveLength(1);
    expect(body.verdicts[0]).toMatchObject({
      event_id: "v-1",
      handoff_id: "h-1",
      conversation_id: "c-1",
      to_agent: "codex-mini",
      chain_task_type: "implement_small",
      verdict: {
        branch: "agent/h-1",
        typecheck: "pass",
        tests: "pass",
        pr_url: null,
        summary: "ready to land",
      },
    });
  });

  test("filters to only_unverified verdicts when requested", async () => {
    const svc = services();
    seedHandoff(svc, "h-1", "c-1");
    seedHandoff(svc, "h-2", "c-2");
    writeVerdictEvent(svc, {
      event_id: "v-1",
      ts: "2026-05-08T00:01:00.000Z",
      handoff_id: "h-1",
      conversation_id: "c-1",
      pr_url: null,
    });
    writeVerdictEvent(svc, {
      event_id: "v-2",
      ts: "2026-05-08T00:02:00.000Z",
      handoff_id: "h-2",
      conversation_id: "c-2",
      pr_url: "https://github.com/example/repo/pull/2",
    });

    const res = reconcilerVerdictsRoute(
      new Request("http://x/reconciler/verdicts?limit=10&only_unverified=true"),
      svc,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as VerdictsBody;
    expect(body.verdicts.map((v) => v.handoff_id)).toEqual(["h-1"]);
  });

  test("serve.ts wires authenticated GET /reconciler/verdicts", async () => {
    const svc = services();
    seedHandoff(svc, "h-serve", "c-serve");
    writeVerdictEvent(svc, {
      event_id: "v-serve",
      ts: "2026-05-08T00:01:00.000Z",
      handoff_id: "h-serve",
      conversation_id: "c-serve",
      pr_url: null,
    });

    const handler = createDaemonFetchHandler({ services: svc, token: "tok" });
    const res = await handler(
      new Request("http://x/reconciler/verdicts?limit=10", {
        headers: { authorization: "Bearer tok" },
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as VerdictsBody;
    expect(body.verdicts[0]?.handoff_id).toBe("h-serve");
  });

  test("normalizes since with timezone offset before ts comparison", async () => {
    const svc = services();
    seedHandoff(svc, "h-tz-1", "c-tz-1");
    seedHandoff(svc, "h-tz-2", "c-tz-2");
    writeVerdictEvent(svc, {
      event_id: "v-tz-1",
      ts: "2026-05-08T02:30:00.000Z",
      handoff_id: "h-tz-1",
      conversation_id: "c-tz-1",
      pr_url: null,
    });
    writeVerdictEvent(svc, {
      event_id: "v-tz-2",
      ts: "2026-05-08T03:30:00.000Z",
      handoff_id: "h-tz-2",
      conversation_id: "c-tz-2",
      pr_url: null,
    });

    const res = reconcilerVerdictsRoute(
      new Request("http://x/reconciler/verdicts?limit=10&since=2026-05-08T00%3A00%3A00-03%3A00"),
      svc,
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as VerdictsBody;
    expect(body.verdicts.map((v) => v.handoff_id)).toEqual(["h-tz-2"]);
  });
});

function verdictsUrl(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return `http://x/reconciler/verdicts${text ? `?${text}` : ""}`;
}

async function verdicts(
  svc: Services,
  params: Record<string, string | number | boolean | undefined> = {},
): Promise<VerdictsBody> {
  const res = reconcilerVerdictsRoute(new Request(verdictsUrl(params)), svc);
  expect(res.status).toBe(200);
  return (await res.json()) as VerdictsBody;
}

function eventIds(body: VerdictsBody): string[] {
  return body.verdicts.map((verdict) => verdict.event_id);
}

async function readAllVerdictPages(
  svc: Services,
  params: Record<string, string | number | boolean | undefined>,
): Promise<{ pages: string[][]; cursors: (string | null | undefined)[] }> {
  const pages: string[][] = [];
  const cursors: (string | null | undefined)[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 500; guard++) {
    const body = await verdicts(svc, { ...params, cursor });
    pages.push(eventIds(body));
    cursors.push(body.next_cursor);
    if (typeof body.next_cursor !== "string") return { pages, cursors };
    cursor = body.next_cursor;
  }
  throw new Error("paging did not terminate");
}

function b64url(value: unknown): string {
  return Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString(
    "base64url",
  );
}

const V1 = "2026-05-08T01:00:00.000Z";
const V2 = "2026-05-08T02:00:00.000Z";
const V3 = "2026-05-08T03:00:00.000Z";
const V4 = "2026-05-08T04:00:00.000Z";

function seedTwoHandoffVerdicts(svc: Services): void {
  seedHandoff(svc, "h-a", "c-a");
  seedHandoff(svc, "h-b", "c-b");
  const rows: [string, string, string | null, string | null][] = [
    ["v-a-1", V1, "h-a", null],
    ["v-b-1", V1, "h-b", null],
    ["v-a-2", V2, "h-a", "https://example.test/repo/pull/2"],
    ["v-none", V2, null, null],
    ["v-a-3", V3, "h-a", null],
    ["v-b-2", V4, "h-b", "https://example.test/repo/pull/4"],
    ["v-unjoined", V4, "h-without-row", null],
  ];
  for (const [event_id, ts, handoff_id, pr_url] of rows) {
    writeVerdictEvent(svc, {
      event_id,
      ts,
      handoff_id,
      conversation_id: `c-${event_id}`,
      pr_url,
    });
  }
}

describe("reconcilerVerdictsRoute handoff_id (#767)", () => {
  test("returns only verdicts whose payload handoff_id matches, newest first", async () => {
    const svc = services();
    seedTwoHandoffVerdicts(svc);

    const body = await verdicts(svc, { handoff_id: "h-a" });

    expect(eventIds(body)).toEqual(["v-a-3", "v-a-2", "v-a-1"]);
    expect(body.verdicts.every((verdict) => verdict.handoff_id === "h-a")).toBe(true);
    expect(body.next_cursor).toBeNull();
    expect(eventIds(await verdicts(svc, { handoff_id: "h-unknown" }))).toEqual([]);
  });

  test("excludes a verdict whose payload has no handoff_id", async () => {
    const svc = services();
    seedTwoHandoffVerdicts(svc);

    expect(eventIds(await verdicts(svc))).toContain("v-none");
    for (const handoff_id of ["h-a", "h-b", "none", "null"]) {
      expect(eventIds(await verdicts(svc, { handoff_id }))).not.toContain("v-none");
    }
  });

  test("matches the payload handoff_id even when no handoffs row joins", async () => {
    const svc = services();
    seedTwoHandoffVerdicts(svc);

    const body = await verdicts(svc, { handoff_id: "h-without-row" });

    expect(eventIds(body)).toEqual(["v-unjoined"]);
    expect(body.verdicts[0]?.handoff_id).toBe("h-without-row");
  });

  test("combines with only_unverified using AND", async () => {
    const svc = services();
    seedTwoHandoffVerdicts(svc);

    expect(eventIds(await verdicts(svc, { handoff_id: "h-a", only_unverified: true }))).toEqual([
      "v-a-3",
      "v-a-1",
    ]);
    expect(eventIds(await verdicts(svc, { handoff_id: "h-a", only_unverified: false }))).toEqual([
      "v-a-3",
      "v-a-2",
      "v-a-1",
    ]);
    expect(eventIds(await verdicts(svc, { handoff_id: "h-b", only_unverified: true }))).toEqual([
      "v-b-1",
    ]);
  });

  test("combines with since using AND", async () => {
    const svc = services();
    seedTwoHandoffVerdicts(svc);

    expect(eventIds(await verdicts(svc, { handoff_id: "h-a", since: V2 }))).toEqual([
      "v-a-3",
      "v-a-2",
    ]);
    expect(
      eventIds(await verdicts(svc, { handoff_id: "h-a", since: "2026-05-08T04:00:00+02:00" })),
    ).toEqual(["v-a-3", "v-a-2"]);
  });

  test("combines with limit and reports the truncation through next_cursor", async () => {
    const svc = services();
    seedTwoHandoffVerdicts(svc);

    const first = await verdicts(svc, { handoff_id: "h-a", limit: 2 });
    expect(eventIds(first)).toEqual(["v-a-3", "v-a-2"]);
    expect(typeof first.next_cursor).toBe("string");

    const second = await verdicts(svc, {
      handoff_id: "h-a",
      limit: 2,
      cursor: first.next_cursor ?? undefined,
    });
    expect(eventIds(second)).toEqual(["v-a-1"]);
    expect(second.next_cursor).toBeNull();
  });

  test("combines with every existing filter at once", async () => {
    const svc = services();
    seedTwoHandoffVerdicts(svc);

    const body = await verdicts(svc, {
      handoff_id: "h-a",
      only_unverified: true,
      since: V2,
      limit: 10,
    });

    expect(eventIds(body)).toEqual(["v-a-3"]);
    expect(body.next_cursor).toBeNull();
  });

  test("rejects an empty or oversized handoff_id with invalid_params", async () => {
    const svc = services();

    for (const url of [
      "http://x/reconciler/verdicts?handoff_id=",
      verdictsUrl({ handoff_id: "h".repeat(257) }),
    ]) {
      const res = reconcilerVerdictsRoute(new Request(url), svc);
      expect(res.status).toBe(400);
      const body = (await res.json()) as InvalidParamsBody;
      expect(body.error.code).toBe("invalid_params");
      expect(body.error.issues[0]?.path).toEqual(["handoff_id"]);
    }
  });
});

describe("reconcilerVerdictsRoute cursor paging (#767)", () => {
  // Newest first by (ts DESC, event_id DESC); four events share V3.
  const EXPECTED_ORDER = [
    "v-09",
    "v-08",
    "v-07-z",
    "v-07-m",
    "v-07-b",
    "v-07-a",
    "v-03",
    "v-02",
    "v-01",
  ];
  const SINCE = "2026-05-08T00:30:00.000Z";

  function seedWindow(svc: Services): void {
    seedHandoff(svc, "h-even", "c-even");
    seedHandoff(svc, "h-odd", "c-odd");
    const rows: [string, string][] = [
      ["v-07-m", V3],
      ["v-01", "2026-05-08T00:30:00.000Z"],
      ["v-09", "2026-05-08T05:00:00.000Z"],
      ["v-07-a", V3],
      ["v-03", V2],
      ["v-07-z", V3],
      ["v-08", V4],
      ["v-02", V1],
      ["v-07-b", V3],
      ["v-00-before-window", "2026-05-08T00:10:00.000Z"],
    ];
    for (const [index, [event_id, ts]] of rows.entries()) {
      writeVerdictEvent(svc, {
        event_id,
        ts,
        handoff_id: index % 2 === 0 ? "h-even" : "h-odd",
        conversation_id: `c-${event_id}`,
        pr_url: null,
      });
    }
  }

  test.each([1, 2, 3, 4, 5, 8])(
    "paging with limit=%d reads every verdict in the window exactly once and in order",
    async (limit) => {
      const svc = services();
      seedWindow(svc);

      const { pages, cursors } = await readAllVerdictPages(svc, { since: SINCE, limit });
      const seen = pages.flat();

      expect(seen).toEqual(EXPECTED_ORDER);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).not.toContain("v-00-before-window");
      expect(pages).toHaveLength(Math.ceil(EXPECTED_ORDER.length / limit));
      expect(pages.slice(0, -1).every((page) => page.length === limit)).toBe(true);
      expect(cursors.at(-1)).toBeNull();
      expect(cursors.slice(0, -1).every((cursor) => typeof cursor === "string")).toBe(true);
    },
  );

  test("next_cursor is null on an exactly full last page and on a complete read", async () => {
    const svc = services();
    seedWindow(svc);

    const { pages, cursors } = await readAllVerdictPages(svc, { since: SINCE, limit: 3 });
    expect(pages).toEqual([
      ["v-09", "v-08", "v-07-z"],
      ["v-07-m", "v-07-b", "v-07-a"],
      ["v-03", "v-02", "v-01"],
    ]);
    expect(cursors.at(-1)).toBeNull();

    const exact = await verdicts(svc, { since: SINCE, limit: EXPECTED_ORDER.length });
    expect(eventIds(exact)).toEqual(EXPECTED_ORDER);
    expect(exact.next_cursor).toBeNull();

    const empty = await verdicts(svc, { since: "2026-05-09T00:00:00.000Z" });
    expect(empty.verdicts).toEqual([]);
    expect(empty.next_cursor).toBeNull();
  });

  test("paging keeps the handoff filter and splits events that share a timestamp", async () => {
    const svc = services();
    seedWindow(svc);

    const { pages } = await readAllVerdictPages(svc, {
      since: SINCE,
      handoff_id: "h-even",
      limit: 2,
    });

    expect(pages.flat()).toEqual(["v-09", "v-08", "v-07-m", "v-07-b", "v-03"]);
    expect(pages.flat()).toEqual(
      eventIds(await verdicts(svc, { since: SINCE, handoff_id: "h-even" })),
    );
  });

  test("the cursor holds only a version, the route kind and the last event's position", async () => {
    const svc = services();
    seedWindow(svc);

    const body = await verdicts(svc, { since: SINCE, limit: 4 });
    if (typeof body.next_cursor !== "string") throw new Error("expected a next_cursor");

    expect(body.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(
      JSON.parse(Buffer.from(body.next_cursor, "base64url").toString("utf8")) as unknown,
    ).toEqual({ v: 1, k: "verdicts", ts: V3, id: "v-07-m" });
  });

  test("serve.ts passes handoff_id and cursor through to the route", async () => {
    const svc = services();
    seedWindow(svc);
    const handler = createDaemonFetchHandler({ services: svc, token: "tok" });
    const get = async (
      params: Record<string, string | number | boolean | undefined>,
    ): Promise<VerdictsBody> => {
      const res = await handler(
        new Request(verdictsUrl(params), { headers: { authorization: "Bearer tok" } }),
      );
      expect(res.status).toBe(200);
      return (await res.json()) as VerdictsBody;
    };

    const first = await get({ handoff_id: "h-even", since: SINCE, limit: 3 });
    const second = await get({
      handoff_id: "h-even",
      since: SINCE,
      limit: 3,
      cursor: first.next_cursor ?? undefined,
    });

    expect([...eventIds(first), ...eventIds(second)]).toEqual([
      "v-09",
      "v-08",
      "v-07-m",
      "v-07-b",
      "v-03",
    ]);
    expect(second.next_cursor).toBeNull();
  });
});

describe("reconcilerVerdictsRoute cursor validation (#767)", () => {
  const position = { v: 1, k: "verdicts", ts: V3, id: "v-07-m" };
  const malformed: [string, string][] = [
    ["empty", ""],
    ["not base64url", "not a cursor!"],
    ["an ISO timestamp instead of a cursor", V3],
    ["not JSON", b64url("plain text")],
    ["a cursor for the lanes route", b64url({ ...position, k: "lanes" })],
    ["an unknown version", b64url({ ...position, v: 2 })],
    ["an extra key", b64url({ ...position, only_unverified: false })],
    ["a missing id", b64url({ v: 1, k: "verdicts", ts: V3 })],
    ["an empty id", b64url({ ...position, id: "" })],
    ["a numeric id", b64url({ ...position, id: 7 })],
    ["a non-ISO ts", b64url({ ...position, ts: "yesterday" })],
    ["a ts carrying SQL", b64url({ ...position, ts: `${V3}' OR '1'='1` })],
    ["reordered keys", b64url({ id: "v-07-m", ts: V3, k: "verdicts", v: 1 })],
    ["padding", `${b64url(position)}=`],
    ["oversized", "A".repeat(PAGE_CURSOR_MAX_LENGTH + 1)],
  ];

  test.each(malformed)("returns 400 invalid_params for %s", async (_label, cursor) => {
    const svc = services();
    seedHandoff(svc, "h-1", "c-1");
    writeVerdictEvent(svc, {
      event_id: "v-1",
      ts: V1,
      handoff_id: "h-1",
      conversation_id: "c-1",
      pr_url: null,
    });

    const res = reconcilerVerdictsRoute(new Request(verdictsUrl({ cursor })), svc);

    expect(res.status).toBe(400);
    const body = (await res.json()) as InvalidParamsBody;
    expect(body.error.code).toBe("invalid_params");
    expect(body.error.issues.length).toBeGreaterThan(0);
    expect(body.error.issues[0]?.path).toEqual(["cursor"]);
    expect(JSON.stringify(body)).not.toContain("v-1");
  });

  test("rejects a real cursor after it is truncated, extended or re-serialised", async () => {
    const svc = services();
    seedHandoff(svc, "h-1", "c-1");
    for (let i = 0; i < 4; i++) {
      writeVerdictEvent(svc, {
        event_id: `v-${String(i)}`,
        ts: V1,
        handoff_id: "h-1",
        conversation_id: "c-1",
        pr_url: null,
      });
    }
    const first = await verdicts(svc, { limit: 2 });
    const cursor = first.next_cursor;
    if (typeof cursor !== "string") throw new Error("expected a next_cursor");
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
    const tampered = [
      cursor.slice(0, -2),
      cursor.slice(2),
      `${cursor}AA`,
      b64url(JSON.stringify(decoded, null, 1)),
      b64url({ ...decoded, limit: 5000 }),
      b64url({ ...decoded, v: 99 }),
      b64url({ ...decoded, id: null }),
      b64url({ ...decoded, ts: "9999" }),
    ];

    for (const value of tampered) {
      const res = reconcilerVerdictsRoute(
        new Request(verdictsUrl({ limit: 2, cursor: value })),
        svc,
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as InvalidParamsBody).error.code).toBe("invalid_params");
    }

    expect(eventIds(await verdicts(svc, { limit: 2, cursor }))).toEqual(["v-1", "v-0"]);
  });

  test("a well-formed position is only ever compared as data", async () => {
    const svc = services();
    seedHandoff(svc, "h-1", "c-1");
    for (const [event_id, ts] of [
      ["v-1", V1],
      ["v-2", V2],
    ] as const) {
      writeVerdictEvent(svc, {
        event_id,
        ts,
        handoff_id: "h-1",
        conversation_id: "c-1",
        pr_url: null,
      });
    }
    const hostile = b64url({ v: 1, k: "verdicts", ts: V2, id: "x'; DROP TABLE t0_events; --" });

    expect(eventIds(await verdicts(svc, { cursor: hostile }))).toEqual(["v-2", "v-1"]);
    expect(eventIds(await verdicts(svc))).toEqual(["v-2", "v-1"]);
  });
});

describe("reconcilerVerdictsRoute compatibility (#767)", () => {
  test("without the new parameters the response is the prior one plus next_cursor", async () => {
    const svc = services();
    seedHandoff(svc, "h-1", "c-1");
    writeVerdictEvent(svc, {
      event_id: "v-1",
      ts: V1,
      handoff_id: "h-1",
      conversation_id: "c-1",
      pr_url: null,
    });
    writeVerdictEvent(svc, {
      event_id: "v-orphan",
      ts: V2,
      handoff_id: null,
      conversation_id: "c-orphan",
      pr_url: "https://example.test/repo/pull/9",
    });

    const res = reconcilerVerdictsRoute(new Request("http://x/reconciler/verdicts"), svc);
    expect(res.status).toBe(200);
    const raw = (await res.json()) as Record<string, unknown>;
    const { next_cursor, ...prior } = raw;

    const payload = (
      handoffLabel: string,
      ts: string,
      pr_url: string | null,
    ): Record<string, unknown> => ({
      branch: `agent/${handoffLabel}`,
      head_sha: `head-${handoffLabel}`,
      base_sha: "base-main",
      typecheck: "pass",
      tests: "pass",
      files_changed: 1,
      lines_added: 2,
      lines_deleted: 1,
      ff_mergeable: true,
      rebase_required: false,
      pr_url,
      verified_at: ts,
      duration_ms: 1234,
      summary: "ready to land",
    });

    // Golden: the body as it was before #767.
    expect(prior).toEqual({
      verdicts: [
        {
          event_id: "v-orphan",
          ts: V2,
          handoff_id: null,
          conversation_id: "c-orphan",
          project_id: null,
          to_agent: null,
          to_role: null,
          chain_task_type: null,
          handoff_status: null,
          handoff_message: null,
          branch_base: null,
          verdict: {
            conversation_id: "c-orphan",
            ...payload("none", V2, "https://example.test/repo/pull/9"),
          },
        },
        {
          event_id: "v-1",
          ts: V1,
          handoff_id: "h-1",
          conversation_id: "c-1",
          project_id: null,
          to_agent: "codex-mini",
          to_role: null,
          chain_task_type: "implement_small",
          handoff_status: "approved",
          handoff_message: "dispatch h-1",
          branch_base: null,
          verdict: { handoff_id: "h-1", conversation_id: "c-1", ...payload("h-1", V1, null) },
        },
      ],
    });
    expect(next_cursor).toBeNull();
    expect(Object.keys(raw).sort()).toEqual(["next_cursor", "verdicts"]);
  });

  test("an invalid since and an over-limit still return the prior invalid_params errors", async () => {
    const svc = services();

    for (const [url, path] of [
      ["http://x/reconciler/verdicts?since=not-a-date", "since"],
      ["http://x/reconciler/verdicts?limit=501", "limit"],
    ] as const) {
      const res = reconcilerVerdictsRoute(new Request(url), svc);
      expect(res.status).toBe(400);
      const body = (await res.json()) as InvalidParamsBody;
      expect(body.error.code).toBe("invalid_params");
      expect(body.error.issues[0]?.path).toEqual([path]);
    }
  });
});
