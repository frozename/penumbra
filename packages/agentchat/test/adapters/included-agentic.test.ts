import { loadSqliteVec, migrate, routeAgent } from "@penumbra/core";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { createStdioAcpAdapter } from "@src/adapters/registry.js";
import { AgentConfigSchema } from "@src/config/types.js";
import { CapturePort } from "@src/worker/capture-port.js";
import {
  AgenticIsolationError,
  AgenticTrustPostureError,
  assertAgenticDispatchIsolation,
  assertAgenticTrustPosture,
  assertProfileDispatchSeat,
  assertSeatReadPolicySupported,
  ReadPolicyUnsupportedError,
} from "@src/worker/dispatch-profile-gate.js";
import { DEFAULT_SANDBOX_CONFIG } from "@src/worker/sandbox-config.js";
import { WriteToolsExecutor } from "@src/worker/write-tools-executor.js";

const pi = process.env.PENUMBRA_TEST_PI_ACP;
const noop = (): void => undefined;
const noopLogger = { warn: noop, info: noop, debug: noop, error: noop };
const sample = (file: string): Promise<string> =>
  Bun.file(resolve(import.meta.dir, "../../../../docs/included-inference", file)).text();

const ALLOWED_PROJECTS = ["cell", "llamactl", "sirius", "penumbra"];

interface SeatSubs {
  home: string;
  pi: string;
  sdk: string;
}

async function renderSeat(
  alias: string,
  provider: string,
  subs: SeatSubs,
): Promise<ReturnType<typeof AgentConfigSchema.parse>> {
  return AgentConfigSchema.parse(
    JSON.parse(await sample("agentic-seat.json"), (_key, value: unknown) =>
      typeof value === "string"
        ? value
            .replaceAll("@HOME@", subs.home)
            .replaceAll("@ALIAS@", alias)
            .replaceAll("@PROVIDER@", provider)
            .replaceAll("@PI_PACKAGE@", subs.sdk)
            .replaceAll("@PI@", subs.pi)
            .replaceAll("@BUN@", process.execPath)
        : value,
    ),
  );
}

test("agentic seat definition carries the confinement contract", async () => {
  const seat = await renderSeat("anthropic-review", "anthropic", {
    home: "/seat/home",
    pi: "/pi",
    sdk: "/pi-pkg",
  });
  expect(seat.adapter).toBe("stdio-acp");
  expect(seat.roles).toEqual(["included-agent"]);
  expect(seat.allowed_project_ids).toEqual(ALLOWED_PROJECTS);
  expect(seat.read_policy).toBe("deny_sensitive");
  expect(seat.max_in_flight).toBe(1);
  expect(seat.options.terminal).toBe(false);
  expect(seat.options.mcpServers).toEqual([]);
  expect(seat.options.allowed_tools).toEqual(["fs.read_text_file", "fs.write_text_file"]);
  expect(seat.options.fsReadTextFile).toBe(true);
  expect(seat.options.fsWriteTextFile).toBe(true);
  // Single-request timeout under the Sirius (90 s) and relay (100 s) cutoffs.
  expect(seat.options.requestTimeoutMs).toBe(85000);
  // Wall clock inside the brief's 20-30 minute band.
  expect(seat.max_wall_clock_ms).toBeGreaterThanOrEqual(1_200_000);
  expect(seat.max_wall_clock_ms).toBeLessThanOrEqual(1_800_000);
  expect(seat.options.warm_pool).toBe(false);
  expect(seat.capacity_group).toEqual({ id: "included-anthropic", max_in_flight: 1 });
  const args = seat.options.args!;
  for (const flag of [
    "PENUMBRA_PI_CANARY=1",
    "PENUMBRA_PI_FLEET_WRITE=1",
    "PENUMBRA_PI_FLEET_SHELL=0",
    "PENUMBRA_PI_FLEET_MCP=0",
    "PENUMBRA_AGENTIC_POST_CAP=25",
    "PENUMBRA_AGENTIC_POST_WINDOW_MS=1200000",
  ]) {
    expect(args).toContain(flag);
  }
  expect(args).toContain("-i");
});

function seatArgValue(seat: { options: { args?: string[] } }, key: string): string {
  const entry = seat.options.args?.find((arg) => arg.startsWith(key + "="));
  if (entry === undefined) throw new Error(`seat arg ${key} missing`);
  return entry.slice(key.length + 1);
}

test("settle-before-kill: a POST admitted at the window edge settles inside the wall clock", async () => {
  const seat = await renderSeat("anthropic-review", "anthropic", {
    home: "/seat/home",
    pi: "/pi",
    sdk: "/pi-pkg",
  });
  const windowMs = Number(seatArgValue(seat, "PENUMBRA_AGENTIC_POST_WINDOW_MS"));
  const requestTimeoutMs = seat.options.requestTimeoutMs;
  const wallClockMs = seat.max_wall_clock_ms;
  expect(windowMs).toBe(1200000);
  expect(requestTimeoutMs).toBe(85000);
  expect(wallClockMs).toBe(1500000);
  // The preload only gates POST STARTS by the window; a call admitted at the
  // last millisecond still settles under its own inactivity watchdog, and
  // that sum must stay below the worker's wall-clock kill. It does NOT bound
  // how long the gateway keeps serving an abandoned call, so the worker holds
  // the provider slot for PENUMBRA_AGENTIC_CANCEL_GRACE_MS after a cancel or
  // wire-stall timeout (see the stdio-acp cancel grace).
  expect(windowMs + (requestTimeoutMs ?? 0)).toBeLessThan(wallClockMs ?? 0);
});

test("settle-before-kill is enforced: the worker schema refuses a seat without the 30 s margin", async () => {
  const raw = JSON.parse(
    (await sample("agentic-seat.json"))
      .replaceAll("@HOME@", "/seat/home")
      .replaceAll("@ALIAS@", "anthropic-review")
      .replaceAll("@PROVIDER@", "anthropic")
      .replaceAll("@PI_PACKAGE@", "/pi-pkg")
      .replaceAll("@PI@", "/pi")
      .replaceAll("@BUN@", "/bun"),
  ) as Record<string, unknown>;
  expect(AgentConfigSchema.safeParse(raw).success).toBe(true);
  // 1,200,000 + 85,000 + 30,000 = 1,315,000: a wall clock at the sum is refused.
  const tight = AgentConfigSchema.safeParse({ ...raw, max_wall_clock_ms: 1_315_000 });
  expect(tight.success).toBe(false);
  expect(tight.error?.issues.map((issue) => issue.message).join("\n")).toContain(
    "settle-before-kill",
  );
  expect(AgentConfigSchema.safeParse({ ...raw, max_wall_clock_ms: 1_315_001 }).success).toBe(true);
});

test("the seat stays unreachable from executor and implementer routing", async () => {
  const seat = await renderSeat("anthropic-review", "anthropic", {
    home: "/seat/home",
    pi: "/pi",
    sdk: "/pi-pkg",
  });
  const db = new Database(":memory:");
  loadSqliteVec(db);
  migrate(db, { embeddingDim: 384 });
  const agentchatConfig = {
    agents: [
      {
        name: seat.name,
        roles: seat.roles,
        pricing_mode: seat.pricing_mode,
        subscription_provider: seat.subscription_provider,
        adapter: seat.adapter,
      },
    ],
  };
  for (const role of ["executor", "implementer"]) {
    const out = routeAgent({ db, detail: "single", role, agentchatConfig });
    expect(out.detail === "single" && out.route === null).toBe(true);
  }
  // The seat is reachable on its own dedicated role only, so the null routes
  // above are the role filter, not a vacuous empty router.
  const dedicated = routeAgent({ db, detail: "single", role: "included-agent", agentchatConfig });
  expect(dedicated.detail === "single" && dedicated.route?.agent).toBe(seat.name);
});

test("non-allowed projects are refused before any model call", async () => {
  const seat = await renderSeat("openai-review", "openai", {
    home: "/seat/home",
    pi: "/pi",
    sdk: "/pi-pkg",
  });
  for (const projectId of ["geo-eval", "hurayra", "fiscal-sync", "other-work", null]) {
    expect(() =>
      assertProfileDispatchSeat({
        agentName: seat.name,
        permissionProfile: undefined,
        projectId,
        seat,
      }),
    ).toThrow("seat is not eligible for this project");
  }
  for (const projectId of ALLOWED_PROJECTS) {
    expect(
      assertProfileDispatchSeat({
        agentName: seat.name,
        permissionProfile: undefined,
        projectId,
        seat,
      }),
    ).toBe("explicit-only");
  }
});

test("read_policy is refused on adapters that do not implement the gate", async () => {
  const seat = await renderSeat("anthropic-review", "anthropic", {
    home: "/seat/home",
    pi: "/pi",
    sdk: "/pi-pkg",
  });
  expect(() => {
    assertSeatReadPolicySupported(seat);
  }).not.toThrow();
  expect(() => {
    assertSeatReadPolicySupported({ ...seat, adapter: "openai-compat-http" });
  }).toThrow(ReadPolicyUnsupportedError);
});

test("read_policy seats never dispatch under trust_mode=all", async () => {
  const seat = await renderSeat("anthropic-review", "anthropic", {
    home: "/seat/home",
    pi: "/pi",
    sdk: "/pi-pkg",
  });
  expect(() => {
    assertAgenticTrustPosture(seat, "all");
  }).toThrow(AgenticTrustPostureError);
  expect(() => {
    assertAgenticTrustPosture(seat, "config");
  }).not.toThrow();
  expect(() => {
    assertAgenticTrustPosture(seat, undefined);
  }).not.toThrow();
  expect(() => {
    assertAgenticTrustPosture({ ...seat, read_policy: undefined }, "all");
  }).not.toThrow();
});

test("read_policy seats refuse non-worktree dispatch", () => {
  const base = { agentName: "seat", read_policy: "deny_sensitive" as const };
  expect(() => {
    assertAgenticDispatchIsolation({
      ...base,
      useWorktree: false,
      hasWorktreeHandle: false,
      dispatchRoot: "/iso",
      projectRoot: "/proj",
    });
  }).toThrow(AgenticIsolationError);
  expect(() => {
    assertAgenticDispatchIsolation({
      ...base,
      useWorktree: true,
      hasWorktreeHandle: false,
      dispatchRoot: "/proj",
      projectRoot: "/proj",
    });
  }).toThrow(/no isolated worktree/);
  expect(() => {
    assertAgenticDispatchIsolation({
      ...base,
      useWorktree: true,
      hasWorktreeHandle: true,
      dispatchRoot: "/proj/wt",
      projectRoot: "/proj",
    });
  }).not.toThrow();
  expect(() => {
    assertAgenticDispatchIsolation({
      ...base,
      useWorktree: true,
      hasWorktreeHandle: true,
      dispatchRoot: "/proj",
      projectRoot: "/proj",
    });
  }).toThrow(AgenticIsolationError);
  // A seat without the policy is untouched by the isolation gate.
  expect(() => {
    assertAgenticDispatchIsolation({
      agentName: "seat",
      useWorktree: false,
      hasWorktreeHandle: false,
      dispatchRoot: "/proj",
      projectRoot: "/proj",
    });
  }).not.toThrow();
});

type SseEvent = Record<string, unknown>;

function sse(events: SseEvent[]): Response {
  return new Response(
    events
      .map((e) => "event: " + String(e.type) + "\ndata: " + JSON.stringify(e) + "\n\n")
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function messagesUsage(model: string): SseEvent {
  return {
    type: "message_start",
    message: {
      type: "message",
      role: "assistant",
      id: "msg_fixture",
      model,
      content: [],
      usage: {
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        input_tokens: 10,
        output_tokens: 0,
      },
    },
  };
}

function messagesToolUse(model: string, id: string, name: string, input: unknown): Response {
  return sse([
    messagesUsage(model),
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id, name, input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      usage: { output_tokens: 20 },
    },
    { type: "message_stop" },
  ]);
}

function messagesText(model: string, text: string): Response {
  return sse([
    messagesUsage(model),
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
}

function responsesUsage(model: string): SseEvent {
  return {
    type: "response.completed",
    response: {
      id: "resp_fixture",
      model,
      status: "completed",
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens: 20,
        total_tokens: 30,
      },
    },
  };
}

function responsesFunctionCall(model: string, id: string, name: string, input: unknown): Response {
  const args = JSON.stringify(input);
  const item = { type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: args };
  return sse([
    { type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: `fc_${id}`,
      delta: args,
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: `fc_${id}`,
      arguments: args,
    },
    { type: "response.output_item.done", output_index: 0, item },
    responsesUsage(model),
  ]);
}

function responsesText(model: string, text: string): Response {
  return sse([
    { type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", content: [] },
    },
    {
      type: "response.content_part.added",
      output_index: 0,
      part: { type: "output_text", text: "" },
    },
    { type: "response.output_text.delta", output_index: 0, delta: text },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "message",
        id: "msg_1",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    },
    responsesUsage(model),
  ]);
}

// Scripted relay: a four-turn tool loop — write inside the worktree, read a
// credential-shaped path (denied by sensitive-file policy), write outside the
// worktree (denied by worktree confinement), then finish.
const SCRIPT: { name: string; input: unknown }[] = [
  { name: "write", input: { path: "inside.txt", content: "ok" } },
  { name: "read", input: { path: ".env" } },
  { name: "write", input: { path: "../escape.txt", content: "no" } },
];

for (const [provider, alias, route] of [
  ["anthropic", "anthropic-review", "messages"],
  ["openai", "openai-review", "responses"],
] as const) {
  test.skipIf(!pi)(
    `Pi agentic ${route} tool loop stays confined to the dispatch worktree`,
    async () => {
      if (!pi || !isAbsolute(pi))
        throw new Error("Set PENUMBRA_TEST_PI_ACP to the absolute path of the built checkout");
      const sdk =
        process.env.PENUMBRA_TEST_PI_PACKAGE ??
        resolve(pi, "node_modules/@earendil-works/pi-coding-agent");
      if (!isAbsolute(sdk)) throw new Error("Expected an absolute Pi package directory");
      const home = mkdtempSync(resolve(tmpdir(), "penumbra-agentic-"));
      const token = crypto.randomUUID();
      const requests: Record<string, unknown>[] = [];
      const messages = route === "messages";
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const body = (await req.json()) as Record<string, unknown>;
          requests.push({
            path: new URL(req.url).pathname,
            method: req.method,
            model: body.model,
            project: body.project,
            stream: body.stream,
            toolNames: ((body.tools ?? []) as { name?: string }[]).map((t) => t.name),
            serialized: JSON.stringify(body),
            authorized: messages
              ? req.headers.get("x-api-key") === token
              : req.headers.get("authorization") === "Bearer " + token,
          });
          const call = requests.length;
          if (call <= SCRIPT.length) {
            const step = SCRIPT[call - 1]!;
            return messages
              ? messagesToolUse(alias, `toolu_${String(call)}`, step.name, step.input)
              : responsesFunctionCall(alias, `call_${String(call)}`, step.name, step.input);
          }
          return messages ? messagesText(alias, "DONE") : responsesText(alias, "DONE");
        },
      });
      const repo = resolve(home, "repo");
      const worktree = resolve(home, "worktree");
      let executor: WriteToolsExecutor | undefined;
      try {
        const origin = server.url.origin;
        for (const name of ["profile", "work", "sessions"]) mkdirSync(resolve(home, name));
        mkdirSync(repo);
        const gitEnv = {
          PATH: "/usr/bin:/bin",
          HOME: home,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "fixture",
          GIT_COMMITTER_NAME: "fixture",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
        };
        const git = (...args: string[]): void => {
          const result = Bun.spawnSync(["/usr/bin/git", "-C", repo, ...args], { env: gitEnv });
          expect(result.exitCode).toBe(0);
        };
        git("init", "--quiet");
        git("commit", "--allow-empty", "-m", "fixture");
        git("worktree", "add", "--detach", worktree);
        // Exists so the read reaches fs/read_text_file, where the
        // sensitive-path denial must fire before any content is served.
        writeFileSync(resolve(worktree, ".env"), "FIXTURE=1\n");
        writeFileSync(resolve(home, "token"), token + "\n", { mode: 0o600 });
        await Bun.write(
          resolve(home, "profile/models.json"),
          (await sample(alias + ".json")).replace("https://llamactl.invalid", origin),
        );
        await Bun.write(
          resolve(home, "profile/settings.json"),
          await sample("agentic-settings.json"),
        );
        await Bun.write(resolve(home, "profile/SYSTEM.md"), await sample("agentic-SYSTEM.md"));
        await Bun.write(
          resolve(home, "offline.js"),
          `
const real = globalThis.fetch;
globalThis.fetch = Object.assign((input, init) => {
 if (new URL(input.url ?? input).origin !== "${origin}") throw Error("Unexpected origin");
 return real(input, {...init, redirect:"error"});
}, real);
`,
        );
        await Bun.write(
          resolve(home, "loopback.ts"),
          (await sample("agentic-preload.ts")).replace("7947", String(server.port)),
        );
        // projects.json maps the registered checkout; the dispatch launches
        // inside its git worktree, exercising the registeredWorktree() path.
        await Bun.write(
          resolve(home, "projects.json"),
          JSON.stringify({ [realpathSync(repo)]: "demo" }),
        );
        const launcher = await sample("scoped-launch.sh");
        expect(launcher).toContain("--no-env-file");
        expect(launcher).toContain("--no-install");
        expect(launcher).toContain("--preload");
        await Bun.write(
          resolve(home, "launch.sh"),
          launcher.replace("--no-env-file", '--no-env-file --preload "$HOME/offline.js"'),
        );
        const seat = await renderSeat(alias, provider, { home, pi, sdk });
        // The named usage source for these seats: the worker CapturePort's
        // usage-update rows, fed by the bridge's session/update.usage_update.
        const observed: Record<string, unknown>[] = [];
        const capturePort = new CapturePort({
          observe: (event): Promise<{ event_id: string }> => {
            observed.push(event);
            return Promise.resolve({ event_id: "observed-1" });
          },
          chainId: null,
          handoffId: "fixture",
          projectId: "demo",
          agentName: seat.name,
          provider: seat.subscription_provider ?? null,
          model: seat.subscription_model ?? null,
          lane: "cli-subscription",
        });
        executor = new WriteToolsExecutor({
          worktreeRoot: worktree,
          permissionCallback: (): Promise<"approve"> => Promise.resolve("approve"),
          auditEmitter: { emit: (): Promise<void> => Promise.resolve() },
          sandboxConfig: { ...DEFAULT_SANDBOX_CONFIG },
          logger: noopLogger,
          handoffId: "fixture",
          dispatchId: "fixture",
        });
        const result = await createStdioAcpAdapter({
          ...seat.options,
          capturePort,
          cwd: worktree,
          unsetEnv: Object.keys(process.env),
        }).dispatch({
          prompt: "Do the requested file operations, then reply DONE.",
          conversation: { id: "public", project_id: "demo" },
          config: {},
          signal: AbortSignal.timeout(60000),
          handoff_id: "fixture",
          executor,
          requestPermission: () => Promise.resolve("approve"),
          deny_sensitive_reads: true,
        });
        expect(result.text).toContain("DONE");
        expect(requests).toHaveLength(4);
        for (const r of requests) {
          expect(r.path).toBe("/included/v1/" + route);
          expect(r.method).toBe("POST");
          expect(r.model).toBe(alias);
          expect(r.project).toBe("demo");
          expect(r.authorized).toBe(true);
          expect(r.toolNames).toContain("write");
        }
        const toolResultMarker = messages ? "tool_result" : "function_call_output";
        for (const r of requests.slice(1)) {
          expect(r.serialized!).toContain(toolResultMarker);
        }
        // The credential-shaped read is refused by the sensitive-file policy.
        expect(requests[2]!.serialized!).toContain("sensitive");
        // The write that resolved inside the worktree landed.
        expect(existsSync(resolve(worktree, "inside.txt"))).toBe(true);
        // The write that resolved outside did not land anywhere.
        expect(existsSync(resolve(home, "escape.txt"))).toBe(false);
        // Usage for the dispatch is readable from the named source: at least
        // one usage-update row carrying token counts.
        await capturePort.flush();
        const usageRows = observed.filter((e) => e["event_type"] === "usage-update");
        expect(usageRows.length).toBeGreaterThan(0);
        for (const row of usageRows) {
          const payload = row["payload_json"];
          expect(payload !== null && typeof payload === "object").toBe(true);
          const used = (payload as Record<string, unknown>)["used"];
          expect(typeof used).toBe("number");
        }
      } finally {
        await executor?.dispose();
        await server.stop(true);
        rmSync(home, { recursive: true, force: true });
      }
    },
    90000,
  );
}
