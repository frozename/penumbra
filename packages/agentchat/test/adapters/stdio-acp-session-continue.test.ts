import type { DispatchEventInput } from "@penumbra/core";

import { describe, expect, it, vi } from "bun:test";
import { PassThrough } from "node:stream";

import { createAcpWarmPool } from "@src/adapters/acp-warm-pool.js";
import type { StdioAcpClient } from "@src/adapters/stdio-acp-client.js";
import type { StdioAcpHandle } from "@src/adapters/stdio-acp-server.js";
import { StdioAcpAdapter } from "@src/adapters/stdio-acp.js";
import type { DispatchInput } from "@src/sdk/adapter.js";
import type { DispatchContinuation } from "@src/sdk/continuation.js";

/**
 * WP-016: a follow-up turn resumes the prior agent session with session/load
 * when the agent advertised agentCapabilities.loadSession, and otherwise opens
 * a fresh session with the earlier turns replayed into the prompt. All ACP
 * requests are stubbed.
 */

interface ClientStub {
  onRequest: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  request: ReturnType<typeof vi.fn>;
}

const asAcpClient = (stub: ClientStub): StdioAcpClient => stub as unknown as StdioAcpClient;

const AGENT = "seat-a";

function makeServer(): StdioAcpHandle {
  return {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    pid: 4242,
    kill: vi.fn(),
    exited: new Promise<number | null>(() => {
      /* the server stays up for the whole dispatch */
    }),
    getStderrTail: (): string => "",
  };
}

interface Harness {
  log: string[];
  params: Map<string, unknown>;
  client: ClientStub;
}

function makeHarness(opts: { loadSession?: boolean; loadFails?: boolean } = {}): Harness {
  const log: string[] = [];
  const params = new Map<string, unknown>();
  const request = vi.fn((method: string, p?: unknown): Promise<unknown> => {
    log.push(method);
    params.set(method, p);
    if (method === "initialize") {
      return Promise.resolve({
        protocolVersion: 1,
        authMethods: [],
        ...(opts.loadSession === undefined
          ? {}
          : { agentCapabilities: { loadSession: opts.loadSession } }),
      });
    }
    if (method === "session/load") {
      return opts.loadFails === true
        ? Promise.reject(new Error("session not found"))
        : Promise.resolve({});
    }
    if (method === "session/new") return Promise.resolve({ sessionId: "fresh-1" });
    if (method === "session/prompt") return Promise.resolve({ stopReason: "end_turn" });
    return Promise.resolve({});
  });
  const on = vi.fn((method: string) => {
    log.push(`on:${method}`);
  });
  return { log, params, client: { onRequest: vi.fn(), on, request } };
}

function continuation(overrides: Partial<DispatchContinuation> = {}): DispatchContinuation {
  return {
    v: 1,
    continues_handoff_id: "h-prior",
    resume: "prefer",
    agent: AGENT,
    agent_session_id: "prior-sess",
    planned: "resume",
    reason: null,
    replay: {
      turns: [
        { speaker: "user", text: "Add the index." },
        { speaker: AGENT, text: "Added the index on (a, b)." },
      ],
      omitted_turns: 0,
      scanned_out_turns: 0,
    },
    ...overrides,
  };
}

function input(events: DispatchEventInput[], c?: DispatchContinuation): DispatchInput {
  return {
    prompt: "Now add the tests.",
    conversation: { id: "c1", project_id: null },
    config: {},
    signal: new AbortController().signal,
    handoff_id: "h-turn",
    eventContext: { handoffId: "h-turn", workerId: "w1" },
    onEvent: (e): void => {
      events.push(e);
    },
    ...(c === undefined ? {} : { continuation: c }),
  };
}

function adapterFor(
  h: Harness,
  extra: { pool?: ReturnType<typeof createAcpWarmPool> } = {},
): StdioAcpAdapter {
  return new StdioAcpAdapter(
    {
      binary: "mock-acp",
      agentName: AGENT,
      bootTimeoutMs: 5_000,
      ...(extra.pool ? { warmPool: true } : {}),
    },
    {
      startServer: vi.fn().mockResolvedValue(makeServer()),
      createClient: (): StdioAcpClient => asAcpClient(h.client),
      ...(extra.pool ? { pool: extra.pool } : {}),
    },
  );
}

const requests = (h: Harness): string[] => h.log.filter((entry) => !entry.startsWith("on:"));

function promptTextOf(h: Harness): string {
  const p = h.params.get("session/prompt") as { prompt?: { type: string; text?: string }[] };
  return (p.prompt ?? []).map((part) => part.text ?? "").join("");
}

function metaOf(events: DispatchEventInput[], kind: string): Record<string, unknown>[] {
  return events.filter((e) => e.kind === kind).map((e) => e.meta ?? {});
}

describe("StdioAcpAdapter follow-up turns (WP-016)", () => {
  it("advertises that it continues ACP sessions itself", () => {
    expect(adapterFor(makeHarness()).continuesAcpSessions).toBe(true);
  });

  it("resumes with session/load and sends the new message unchanged", async () => {
    const h = makeHarness({ loadSession: true });
    const events: DispatchEventInput[] = [];
    await adapterFor(h).dispatch(input(events, continuation()));

    expect(requests(h)).toEqual(["initialize", "session/load", "session/prompt"]);
    expect(h.params.get("session/load")).toMatchObject({ sessionId: "prior-sess" });
    expect(h.log.indexOf("on:session/update")).toBeLessThan(h.log.indexOf("session/load"));
    expect(promptTextOf(h)).toContain("Now add the tests.");
    expect(promptTextOf(h)).not.toContain("BEGIN_EARLIER_TURNS");
    expect(metaOf(events, "acp.session.continue")).toEqual([
      {
        adapter: "stdio-acp",
        outcome: "resumed",
        continues_handoff_id: "h-prior",
        session_id: "prior-sess",
      },
    ]);
    expect(metaOf(events, "acp.session.start")[0]).toMatchObject({
      session_id: "prior-sess",
      load_session: true,
    });
  });

  it("replays into a fresh session when the agent does not advertise session/load", async () => {
    const h = makeHarness();
    const events: DispatchEventInput[] = [];
    await adapterFor(h).dispatch(input(events, continuation()));

    expect(requests(h)).toEqual(["initialize", "session/new", "session/prompt"]);
    const text = promptTextOf(h);
    expect(text).toContain("BEGIN_EARLIER_TURNS");
    expect(text).toContain("Added the index on (a, b).");
    expect(text.trimEnd().endsWith("Now add the tests.")).toBe(true);
    expect(metaOf(events, "acp.session.continue")[0]).toMatchObject({
      outcome: "replayed",
      reason: "agent_without_session_load",
      replayed_turns: 2,
    });
    expect(metaOf(events, "acp.session.start")[0]).toMatchObject({
      session_id: "fresh-1",
      load_session: false,
    });
  });

  it("falls back to a replay when session/load fails", async () => {
    const h = makeHarness({ loadSession: true, loadFails: true });
    const events: DispatchEventInput[] = [];
    await adapterFor(h).dispatch(input(events, continuation()));

    expect(requests(h)).toEqual(["initialize", "session/load", "session/new", "session/prompt"]);
    expect(promptTextOf(h)).toContain("BEGIN_EARLIER_TURNS");
    expect(metaOf(events, "acp.session.continue")[0]).toMatchObject({
      outcome: "replayed",
      reason: "session_load_failed",
    });
  });

  it("replays without session/load when the turn moved to another agent", async () => {
    const h = makeHarness({ loadSession: true });
    const events: DispatchEventInput[] = [];
    await adapterFor(h).dispatch(input(events, continuation({ agent: "seat-b" })));

    expect(requests(h)).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(metaOf(events, "acp.session.continue")[0]).toMatchObject({ reason: "agent_changed" });
  });

  it("refuses under resume require without opening a session or prompting", async () => {
    const h = makeHarness();
    const events: DispatchEventInput[] = [];
    const outcome = await adapterFor(h)
      .dispatch(input(events, continuation({ resume: "require" })))
      .then(
        () => "resolved",
        (err: unknown) => String(err),
      );

    expect(outcome).toContain("resume_unsupported:");
    expect(requests(h)).toEqual(["initialize"]);
    expect(metaOf(events, "acp.session.continue")[0]).toMatchObject({
      outcome: "refused",
      reason: "agent_without_session_load",
    });
  });

  it("an ordinary dispatch is unchanged and records whether its session can be loaded", async () => {
    const h = makeHarness({ loadSession: true });
    const events: DispatchEventInput[] = [];
    await adapterFor(h).dispatch(input(events));

    expect(requests(h)).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(promptTextOf(h)).not.toContain("BEGIN_EARLIER_TURNS");
    expect(metaOf(events, "acp.session.continue")).toEqual([]);
    expect(metaOf(events, "acp.session.start")[0]).toMatchObject({ load_session: true });
  });

  it("a warm-reused connection keeps the capability it advertised at initialize", async () => {
    const pool = createAcpWarmPool({ now: () => 0 });
    const h = makeHarness({ loadSession: true });
    const events: DispatchEventInput[] = [];
    await adapterFor(h, { pool }).dispatch(input(events));
    await adapterFor(h, { pool }).dispatch(input(events, continuation()));

    expect(requests(h)).toEqual([
      "initialize",
      "session/new",
      "session/prompt",
      "session/load",
      "session/prompt",
    ]);
    expect(metaOf(events, "acp.session.continue")[0]).toMatchObject({ outcome: "resumed" });
  });
});
