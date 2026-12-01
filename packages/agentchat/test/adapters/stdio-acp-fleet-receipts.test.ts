import { expect, test, vi } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

import { StdioAcpClient } from "@src/adapters/stdio-acp-client.js";
import type { StartStdioAcpServerOptions, StdioAcpHandle } from "@src/adapters/stdio-acp-server.js";
import { StdioAcpAdapter } from "@src/adapters/stdio-acp.js";
import { PenumbraClient } from "@src/penumbra-client.js";
import type { DispatchInput } from "@src/sdk/adapter.js";

import { withSandboxedExecutor } from "../helpers/sandbox-fixtures.js";

const method = "_penumbra/fleet_request_receipt";
const route = "http://127.0.0.1:7947/v1/chat/completions";
const rawBody = '{ "model": "test-model", "messages": [{"content":"café 🤖"}] }\n';
const bodyBase64 = Buffer.from(rawBody).toString("base64");
const receipt = "opaque-fixture-receipt";
const params = { sessionId: "live", url: route, requestId: "call-1", bodyBase64 };

interface Frame {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { code: number; message: string };
}

interface Peer {
  handle: StdioAcpHandle;
  request(method: string, params: unknown): Promise<Frame>;
  next(): Promise<Frame>;
  send(frame: Frame & { params?: unknown }): void;
  close(): void;
}

function createPeer(): Peer {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const reader = createInterface({ input: stdin });
  const queue: Frame[] = [];
  let waiting: ((frame: Frame) => void) | undefined;
  reader.on("line", (line) => {
    const frame = JSON.parse(line) as Frame;
    if (!waiting) {
      queue.push(frame);
      return;
    }
    const accept = waiting;
    waiting = undefined;
    accept(frame);
  });
  function next(): Promise<Frame> {
    const head = queue.shift();
    if (head) return Promise.resolve(head);
    return new Promise((resolve) => {
      waiting = resolve;
    });
  }
  function send(frame: Frame & { params?: unknown }): void {
    stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  }
  let nextId = 40;
  async function request(method: string, params: unknown): Promise<Frame> {
    const id = nextId++;
    send({ id, method, params });
    const response = await next();
    expect(response.id).toBe(id);
    return response;
  }

  const handle: StdioAcpHandle = {
    stdin,
    stdout,
    exited: new Promise(() => undefined),
    kill: () => undefined,
    getStderrTail: () => "",
  };
  return {
    handle,
    request,
    next,
    send,
    close: (): void => {
      reader.close();
      stdout.destroy();
      stdin.destroy();
    },
  };
}

interface IssuerCall {
  url: string;
  auth: string | null;
  body: string;
  redirect: Request["redirect"];
  requestId: string | null;
  route: string | null;
}

interface Fixture {
  peer: Peer;
  abort: AbortController;
  requests: IssuerCall[];
  env: StartStdioAcpServerOptions["env"];
  issuerStarted: Promise<null>;
  finish(): Promise<void>;
  dispose(): void;
}

async function setup(opts: {
  enabled: boolean;
  claimed?: boolean;
  issuerStatus?: number;
  holdIssuer?: Promise<null>;
}): Promise<Fixture> {
  const storageRoot = mkdtempSync(join(tmpdir(), "penumbra-stdio-receipt-"));
  writeFileSync(join(storageRoot, "port"), "18345");
  writeFileSync(join(storageRoot, "token"), "fixture-daemon-credential");
  const requests: IssuerCall[] = [];
  const issuerStarted = Promise.withResolvers<null>();
  const fetcher = (async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    if (request.url.endsWith("/worker/register")) {
      return Response.json({ worker_token: "fixture-worker-credential", worker_id: "worker" });
    }
    requests.push({
      url: request.url,
      auth: request.headers.get("authorization"),
      redirect: request.redirect,
      requestId: request.headers.get("x-penumbra-fleet-request-id"),
      route: request.headers.get("x-penumbra-fleet-request-url"),
      body: await request.text(),
    });
    issuerStarted.resolve(null);
    await opts.holdIssuer;
    return Response.json({ receipt }, { status: opts.issuerStatus ?? 200 });
  }) as typeof fetch;
  const penumbra = new PenumbraClient({ storageRoot, fetch: fetcher });
  await penumbra.registerWorker({ worker_id: "worker" });
  const peer = createPeer();
  let spawnOpts: StartStdioAcpServerOptions | undefined;
  const acp = new StdioAcpAdapter(
    { binary: "owned-pi", env: { ORDINARY_ADAPTER_ENV: "ordinary" } },
    {
      startServer: (options): Promise<StdioAcpHandle> => {
        spawnOpts = options;
        return Promise.resolve(peer.handle);
      },
      createClient: (handle): StdioAcpClient => new StdioAcpClient(handle),
      fleetReceiptBroker: opts.enabled
        ? {
            url: route,
            launchEnv: { PATH: "/owned/bin", PI_CODING_AGENT_DIR: "/owned/pi" },
            issue: (
              ...args: Parameters<PenumbraClient["fleetRequestReceipt"]>
            ): Promise<string | null> => penumbra.fleetRequestReceipt(...args),
          }
        : undefined,
    },
  );
  const abort = new AbortController();
  const input: DispatchInput = {
    prompt: "hello",
    conversation: { id: "conversation", project_id: null },
    config: {},
    signal: abort.signal,
    handoff_id: opts.claimed === false ? undefined : "claimed-handoff",
  };
  const dispatch = acp.dispatch(input);
  void dispatch.catch(() => undefined);
  const init = await peer.next();
  expect(init.method).toBe("initialize");
  expect((await peer.request(method, params)).error?.code).toBe(-32601);
  peer.send({ id: init.id, result: { protocolVersion: 1 } });
  const session = await peer.next();
  expect(session.method).toBe("session/new");
  expect((await peer.request(method, params)).error?.code).toBe(-32601);
  peer.send({ id: session.id, result: { sessionId: "live" } });
  const prompt = await peer.next();
  expect(prompt.method).toBe("session/prompt");
  return {
    peer,
    abort,
    requests,
    env: spawnOpts?.env,
    issuerStarted: issuerStarted.promise,
    async finish(): Promise<void> {
      peer.send({ id: prompt.id, result: { stopReason: "end_turn" } });
      await dispatch;
    },
    dispose(): void {
      peer.close();
      rmSync(storageRoot, { recursive: true, force: true });
    },
  };
}

test("ordinary ACP has no signing method and keeps ordinary environment handling", async () => {
  const fixture = await setup({ enabled: false });
  try {
    expect(fixture.env?.["ORDINARY_ADAPTER_ENV"]).toBe("ordinary");
    expect((await fixture.peer.request(method, params)).error?.code).toBe(-32601);
    expect(fixture.requests).toEqual([]);
    await fixture.finish();
  } finally {
    fixture.dispose();
  }
});

test("owned ACP sends exact request bytes to the claim issuer using only the parent's worker credential", async () => {
  const fixture = await setup({ enabled: true });
  try {
    expect((await fixture.peer.request(method, params)).result).toEqual({ receipt });
    expect(fixture.env).toEqual({ PATH: "/owned/bin", PI_CODING_AGENT_DIR: "/owned/pi" });
    expect(fixture.requests).toEqual([
      {
        url: "http://127.0.0.1:18345/handoffs/claimed-handoff/fleet-request-receipt",
        auth: "Bearer fixture-worker-credential",
        redirect: "error",
        body: rawBody,
        requestId: "call-1",
        route,
      },
    ]);
    expect((await fixture.peer.request(method, params)).result).toEqual({ receipt });
    expect(fixture.requests).toHaveLength(1);
    expect((await fixture.peer.request(method, { ...params, requestId: "call-2" })).result).toEqual(
      { receipt },
    );
    expect(fixture.requests).toHaveLength(2);
    await fixture.finish();
    expect((await fixture.peer.request(method, params)).error?.code).toBe(-32601);
  } finally {
    fixture.dispose();
  }
});

test("refuses another session, URL, handoff injection, invalid bytes and changed body under a used ID", async () => {
  const fixture = await setup({ enabled: true });
  try {
    const outgoing = [
      { ...params, sessionId: "forged-session" },
      { ...params, url: route.replace("7947", "7948") },
      { ...params, handoff: "forged-handoff" },
      { ...params, bodyBase64: "truncated===" },
      { ...params, requestId: "invalid\r\nheader" },
    ];
    for (const payload of outgoing) {
      expect((await fixture.peer.request(method, payload)).error?.code).toBe(-32602);
    }
    expect(fixture.requests).toEqual([]);
    expect((await fixture.peer.request(method, params)).result).toEqual({ receipt });
    const changed = Buffer.from(rawBody + " ").toString("base64");
    expect(
      (await fixture.peer.request(method, { ...params, bodyBase64: changed })).error?.code,
    ).toBe(-32602);
    expect(fixture.requests).toHaveLength(1);
    await fixture.finish();
  } finally {
    fixture.dispose();
  }
});

test("an unclaimed prompt has no signing method", async () => {
  const fixture = await setup({ enabled: true, claimed: false });
  try {
    expect((await fixture.peer.request(method, params)).error?.code).toBe(-32601);
    expect(fixture.requests).toEqual([]);
    await fixture.finish();
  } finally {
    fixture.dispose();
  }
});

test.each([401, 403])(
  "a daemon claim refusal %i results in one sanitized response",
  async (issuerStatus) => {
    const fixture = await setup({ enabled: true, issuerStatus });
    try {
      const denied = await fixture.peer.request(method, params);
      expect(denied.error).toEqual({ code: -32000, message: "fleet request receipt unavailable" });
      expect(denied.result).toBeUndefined();
      expect(fixture.requests).toHaveLength(1);
      await fixture.finish();
    } finally {
      fixture.dispose();
    }
  },
);

test("a cancelled prompt never releases an in-flight receipt", async () => {
  const gate = Promise.withResolvers<null>();
  const fixture = await setup({ enabled: true, holdIssuer: gate.promise });
  try {
    const pending = fixture.peer.request(method, params);
    // Enter the issuer before cancelling, including when the fake fetch
    // deliberately ignores the aborted request.
    await fixture.issuerStarted;
    expect(fixture.requests).toHaveLength(1);
    fixture.abort.abort();
    gate.resolve(null);
    expect((await pending).result).toBeUndefined();
    expect((await fixture.peer.request(method, params)).result).toBeUndefined();
    expect(fixture.requests).toHaveLength(1);
    await fixture.finish();
  } finally {
    gate.resolve(null);
    fixture.dispose();
  }
});

test("a receipt broker refuses to start ACP with MCP endpoints", () => {
  const startServer = vi.fn((): Promise<never> => Promise.reject(new Error("must not start")));
  expect(
    () =>
      new StdioAcpAdapter(
        {
          binary: "owned-pi",
          mcpServers: [
            { type: "http", name: "fixture-mcp", url: "http://127.0.0.1:13757/mcp", headers: [] },
          ],
        },
        {
          startServer,
          createClient: (handle): StdioAcpClient => new StdioAcpClient(handle),
          fleetReceiptBroker: {
            url: route,
            launchEnv: {},
            issue: (): Promise<string> => Promise.resolve(receipt),
          },
        },
      ),
  ).toThrow("fleet receipts require an ACP seat without MCP servers");
  expect(startServer).not.toHaveBeenCalled();
});

test("a receipt broker refuses delegated terminals without a private executor", async () => {
  const startServer = vi.fn((): Promise<never> => Promise.reject(new Error("must not start")));
  const adapter = new StdioAcpAdapter(
    { binary: "owned-pi", terminal: true },
    {
      startServer,
      createClient: (handle): StdioAcpClient => new StdioAcpClient(handle),
      fleetReceiptBroker: {
        url: route,
        launchEnv: {},
        issue: (): Promise<string> => Promise.resolve(receipt),
      },
    },
  );
  const outcome: unknown = await adapter
    .dispatch({
      prompt: "fixture",
      conversation: { id: "conversation", project_id: null },
      config: {},
      signal: new AbortController().signal,
      handoff_id: "claimed-handoff",
    })
    .catch((err: unknown) => err);
  expect(outcome).toEqual(
    new Error("fleet receipts require a private executor for delegated terminals"),
  );
  expect(startServer).not.toHaveBeenCalled();
});

test.skipIf(process.platform !== "darwin")(
  "broker verifies the private terminal roots before starting the producer",
  async () => {
    const startServer = vi.fn((): Promise<never> => Promise.reject(new Error("must not start")));
    const adapter = new StdioAcpAdapter(
      { binary: "owned-pi", terminal: true },
      {
        startServer,
        createClient: (handle): StdioAcpClient => new StdioAcpClient(handle),
        fleetReceiptBroker: {
          url: route,
          launchEnv: {},
          issue: (): Promise<string> => Promise.resolve(receipt),
        },
      },
    );
    await withSandboxedExecutor(
      async ({ executor }) => {
        const outcome: unknown = await adapter
          .dispatch({
            prompt: "fixture",
            conversation: { id: "conversation", project_id: null },
            config: {},
            signal: new AbortController().signal,
            handoff_id: "claimed-handoff",
            executor,
          })
          .catch((err: unknown) => err);
        expect(outcome).toEqual(
          new Error("private terminal requires existing absolute protected directories"),
        );
        expect(startServer).not.toHaveBeenCalled();
      },
      { privateTerminal: { protectedRoots: [] } },
    );
  },
);
