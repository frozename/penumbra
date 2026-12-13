import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { createStdioAcpAdapter } from "@src/adapters/registry.js";
import { AgentConfigSchema } from "@src/config/types.js";

const pi = process.env.PENUMBRA_TEST_PI_ACP;
const sample = (file: string): Promise<string> =>
  Bun.file(resolve(import.meta.dir, "../../../../docs/included-inference", file)).text();

async function setupWork(home: string, id: string, port: string): Promise<void> {
  const dir = resolve(home, "jobs", id);
  mkdirSync(dir, { recursive: true });
  mkdirSync(resolve(home, "profile/extensions"));
  await Bun.write(resolve(home, "profile/extensions/work.ts"), await sample("work-extension.ts"));
  await Bun.write(resolve(home, "work-session.ts"), await sample("work-session.ts"));
  await Bun.write(
    resolve(home, "projects.json"),
    JSON.stringify({ [realpathSync(resolve(home, "work"))]: "demo" }),
  );
  await Bun.write(
    resolve(home, "loopback.ts"),
    (await sample("scoped-preload.ts")).replace("7947", port),
  );
  const until = Date.now() + 20000;
  for (let n = 0; n < 2; n++)
    writeFileSync(
      resolve(dir, "permit-" + String(n)),
      JSON.stringify({
        limit: 2,
        until,
        project: "demo",
        seat: home.split("/").at(-1),
        prompt: "Respond APPROVED " + String(n),
      }),
    );
}
async function checkDispatch(
  mode: string,
  dispatch: Promise<{ text: string }>,
  controller: AbortController,
  disconnected: () => boolean,
  answerPath: string,
): Promise<void> {
  if (mode === "cancels") {
    expect((await dispatch).text).toBe("");
    expect(controller.signal.aborted).toBe(true);
    for (let i = 0; !disconnected() && i < 100; i++) await Bun.sleep(10);
    expect(disconnected()).toBe(true);
  } else if (mode === "truncates") {
    await rejects(dispatch, /max_tokens/);
  } else {
    const answer = await dispatch;
    expect(answer.text).toContain("APPROVED");
    if (mode === "continues") expect(existsSync(answerPath)).toBe(true);
    else expect(answer.text).toBe("APPROVED");
  }
}

function stream(model: string, messages: boolean, truncated: boolean): Response {
  const events = messages
    ? [
        {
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
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "APPROVED" } },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: truncated ? "max_tokens" : "end_turn" },
          usage: { output_tokens: 3 },
        },
        { type: "message_stop" },
      ]
    : [
        { type: "response.created", response: { id: "resp_fixture", status: "in_progress" } },
        {
          type: "response.output_item.added",
          item: { type: "message", id: "msg_1", role: "assistant", content: [] },
        },
        { type: "response.content_part.added", part: { type: "output_text", text: "" } },
        { type: "response.output_text.delta", delta: "APPROVED" },
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "msg_1",
            role: "assistant",
            content: [{ type: "output_text", text: "APPROVED" }],
          },
        },
        {
          type: truncated ? "response.incomplete" : "response.completed",
          response: {
            id: "resp_fixture",
            model,
            status: truncated ? "incomplete" : "completed",
            ...(truncated ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
            usage: {
              input_tokens: 10,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              output_tokens: 3,
              total_tokens: 13,
            },
          },
        },
      ];
  return new Response(
    events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

for (const [alias, route] of [
  ["openai-fast", "responses"],
  ["anthropic-fast", "messages"],
] as const) {
  for (const mode of ["sends", "cancels", "truncates", "continues"])
    test.skipIf(!pi)(
      `Pi ${mode} tool-free ${route} to the scoped llamactl route`,
      async () => {
        if (!pi || !isAbsolute(pi))
          throw new Error("Set PENUMBRA_TEST_PI_ACP to the absolute path of the built checkout");
        const sdk =
          process.env.PENUMBRA_TEST_PI_PACKAGE ??
          resolve(pi, "node_modules/@earendil-works/pi-coding-agent");
        if (!isAbsolute(sdk)) throw new Error("Expected an absolute Pi package directory");
        const home = mkdtempSync(resolve(tmpdir(), "penumbra-included-"));
        const token = crypto.randomUUID();
        const requests: unknown[] = [];
        const controller = new AbortController();
        let disconnected = (): boolean => false;
        const messages = route === "messages";
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            const body = (await req.json()) as {
              model: string;
              max_tokens?: number;
              max_output_tokens?: number;
              tools?: unknown[];
              stream: boolean;
              messages?: unknown[];
              input?: unknown[];
            };
            requests.push({
              path: new URL(req.url).pathname,
              method: req.method,
              model: body.model,
              outputLimit: messages ? body.max_tokens : body.max_output_tokens,
              stream: body.stream,
              tools: body.tools ?? [],
              authorized: messages
                ? req.headers.get("x-api-key") === token
                : req.headers.get("authorization") === "Bearer " + token,
              extraAuth: req.headers.has(messages ? "authorization" : "x-api-key"),
              prompt: JSON.stringify((messages ? body.messages : body.input) ?? []).includes(
                mode === "continues"
                  ? "Respond APPROVED " + String(requests.length)
                  : "Respond APPROVED",
              ),
            });
            if (mode === "cancels") {
              disconnected = (): boolean => req.signal.aborted;
              controller.abort();
              return new Response(
                new ReadableStream({
                  start(c): void {
                    c.enqueue(new TextEncoder().encode(": waiting\n\n"));
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            return stream(alias, messages, mode === "truncates");
          },
        });
        try {
          const origin = server.url.origin;
          for (const name of ["profile", "work", "sessions"]) mkdirSync(resolve(home, name));
          writeFileSync(resolve(home, "token"), token + "\n", { mode: 0o600 });
          await Bun.write(
            resolve(home, "profile/models.json"),
            (await sample(alias + ".json")).replace("https://llamactl.invalid", origin),
          );
          await Bun.write(resolve(home, "profile/settings.json"), await sample("settings.json"));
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
          const work = mode === "continues";
          const id = crypto.randomUUID();
          const launcher = await sample(work ? "scoped-launch.sh" : "launch.sh");
          if (work) await setupWork(home, id, String(server.port));
          expect(launcher).toContain("--no-env-file");
          expect(launcher).toContain("--no-install");
          await Bun.write(
            resolve(home, "launch.sh"),
            launcher.replace("--no-env-file", '--no-env-file --preload "$HOME/offline.js"'),
          );
          const seat = AgentConfigSchema.parse(
            JSON.parse(await sample("seat.json"), (_key, value: unknown) =>
              typeof value === "string"
                ? value
                    .replaceAll("@HOME@", home)
                    .replaceAll("@ALIAS@", alias)
                    .replaceAll("@PI@", pi)
                    .replaceAll("@PI_PACKAGE@", sdk)
                    .replaceAll("@BUN@", process.execPath)
                : value,
            ),
          );
          expect(seat.roles).toEqual([]);
          expect(seat.adapter).toBe("stdio-acp");
          expect(seat.options.requestTimeoutMs).toBeGreaterThan(105000);
          expect(seat.max_wall_clock_ms).toBeGreaterThan(seat.options.requestTimeoutMs ?? 0);
          const dispatch = createStdioAcpAdapter({
            ...seat.options,
            unsetEnv: Object.keys(process.env),
          }).dispatch({
            prompt: work ? "PENUMBRA_WORK_" + id : "Respond APPROVED",
            conversation: { id: "public", project_id: null },
            config: {},
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(16000)]),
            handoff_id: "fixture",
          });
          await checkDispatch(
            mode,
            dispatch,
            controller,
            () => disconnected(),
            resolve(home, "jobs", id, "answer-1"),
          );
          expect(requests).toEqual(
            Array.from({ length: work ? 2 : 1 }, () => ({
              path: "/included/v1/" + route,
              method: "POST",
              model: alias,
              outputLimit: 4096,
              stream: true,
              tools: [],
              authorized: true,
              extraAuth: false,
              prompt: true,
            })),
          );
        } finally {
          await server.stop(true);
          rmSync(home, { recursive: true, force: true });
        }
      },
      20000,
    );
}
