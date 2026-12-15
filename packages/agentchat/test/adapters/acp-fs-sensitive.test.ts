import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { executeReadTextFile } from "@src/adapters/acp-fs.js";
import { hasSensitiveReadContent, isSensitiveReadPath } from "@src/adapters/sensitive-reads.js";
import { StdioAcpClient } from "@src/adapters/stdio-acp-client.js";
import type { StdioAcpHandle } from "@src/adapters/stdio-acp-server.js";
import { StdioAcpAdapter } from "@src/adapters/stdio-acp.js";
import type { DispatchInput } from "@src/sdk/adapter.js";

let worktree: string | undefined;
afterEach(async () => {
  if (worktree !== undefined) {
    await rm(worktree, { recursive: true, force: true });
    worktree = undefined;
  }
});

async function makeWorktree(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "acp-fs-sensitive-"));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const resolved = await realpath(dir);
  worktree = resolved;
  return resolved;
}

describe("sensitive-read rules", () => {
  test("flags credential-shaped path segments the existing rules deny", () => {
    for (const p of [
      ".env",
      ".env.local",
      "config/credentials.json",
      "src/secrets/app.ts",
      "vendor/pkg/index.ts",
      "logs/daemon.log",
      "fixtures/prod.json",
      "keys/id_rsa",
      "tokens/refresh",
      "profiles/default",
      "node_modules/x/index.js",
      "dumps/prod.sql",
      "generated/client.ts",
      "docs/key-rotation.md",
      "src/utils/env.ts.bak",
    ]) {
      expect(isSensitiveReadPath(p)).toBe(true);
    }
  });

  test("does not flag ordinary source paths", () => {
    for (const p of [
      "src/index.ts",
      "packages/core/src/environment.ts",
      "README.md",
      "src/tokenize.ts",
    ]) {
      expect(isSensitiveReadPath(p)).toBe(false);
    }
  });

  test("flags credential-shaped content the existing rules deny", () => {
    for (const c of [
      "-----BEGIN RSA PRIVATE KEY-----\nMII…",
      "const k = 'ghp_abcdefghijklmnop';",
      "aws_access_key_id = AKIAIOSFODNN7EXAMPLE",
      "Authorization: Bearer abc.def",
      "contact ops@example.com",
      "api_key: 1234567890",
      "the bearer of bad news",
    ]) {
      expect(hasSensitiveReadContent(c)).toBe(true);
    }
  });

  test("does not flag ordinary source text", () => {
    for (const c of [
      "export function tokenize(input: string): string[] { return input.split(' '); }",
      "# Environment setup\nRun `bun install` first.",
    ]) {
      expect(hasSensitiveReadContent(c)).toBe(false);
    }
  });
});

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  return caught;
}

describe("executeReadTextFile sensitive denial", () => {
  test("denies a credential-shaped path inside the worktree when flagged", async () => {
    const root = await makeWorktree({ ".env": "PLAIN=1\n", "src/ok.ts": "export const x = 1;\n" });
    const denied = await captureRejection(
      executeReadTextFile({ path: ".env" }, root, { denySensitiveReads: true }),
    );
    expect(denied).toMatchObject({ code: "sensitive" });
    const result = await executeReadTextFile({ path: "src/ok.ts" }, root, {
      denySensitiveReads: true,
    });
    expect(result.content).toBe("export const x = 1;\n");
  });

  test("denies credential-shaped content on an ordinary-looking path when flagged", async () => {
    const root = await makeWorktree({ "notes/readme.md": "-----BEGIN PRIVATE KEY-----\nx\n" });
    const denied = await captureRejection(
      executeReadTextFile({ path: "notes/readme.md" }, root, { denySensitiveReads: true }),
    );
    expect(denied).toMatchObject({ code: "sensitive" });
  });

  test("leaves reads unrestricted when the flag is absent", async () => {
    const root = await makeWorktree({ ".env": "PLAIN=1\n" });
    const result = await executeReadTextFile({ path: ".env" }, root);
    expect(result.content).toBe("PLAIN=1\n");
  });
});

type AcpRequestHandler = (params: unknown) => unknown;

interface MockClient {
  onRequest: (method: string, handler: AcpRequestHandler) => void;
  on: (method: string, handler: (params: unknown) => void) => void;
  request: (method: string, params?: unknown) => Promise<unknown>;
}

// Single documented launder: StdioAcpClient is a nominal class with private
// fields; structural mocks pass through here once.
function asAcpClient(client: MockClient): StdioAcpClient {
  return client as unknown as StdioAcpClient;
}

async function readHandlerFor(dispatchOverrides: {
  denySensitiveReads?: boolean;
}): Promise<{ handler: AcpRequestHandler; root: string }> {
  const root = await makeWorktree({ ".env": "PLAIN=1\n", "src/ok.ts": "export const x = 1;\n" });
  const handlers = new Map<string, AcpRequestHandler>();
  const client: MockClient = {
    onRequest: (method, handler): void => {
      handlers.set(method, handler);
    },
    on: (): void => undefined,
    request: (method): Promise<unknown> => {
      if (method === "initialize") return Promise.resolve({ protocolVersion: 1 });
      if (method === "session/new") return Promise.resolve({ sessionId: "session-1" });
      if (method === "session/prompt") return Promise.resolve({ stopReason: "end_turn" });
      return Promise.resolve({});
    },
  };
  const adapter = new StdioAcpAdapter(
    { binary: "mock-acp", cwd: root, fsReadTextFile: true },
    {
      startServer: (): Promise<StdioAcpHandle> =>
        Promise.resolve({
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          kill: (): void => undefined,
          exited: Promise.resolve(0),
          getStderrTail: (): string => "",
        }),
      createClient: (): StdioAcpClient => asAcpClient(client),
    },
  );
  const dispatch: DispatchInput = {
    prompt: "hello",
    signal: new AbortController().signal,
    conversation: { id: "conv-1", project_id: null },
    config: {},
    ...(dispatchOverrides.denySensitiveReads === true ? { deny_sensitive_reads: true } : {}),
  };
  await adapter.dispatch(dispatch);
  const handler = handlers.get("fs/read_text_file");
  if (handler === undefined) throw new Error("fs/read_text_file handler not registered");
  return { handler, root };
}

describe("fs/read_text_file deny_sensitive_reads wiring", () => {
  test("denies a credential-shaped path when the dispatch input flags it", async () => {
    const { handler } = await readHandlerFor({ denySensitiveReads: true });
    const error = await Promise.resolve(handler({ path: ".env" })).then(
      () => null,
      (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain("fs/read_text_file sensitive");
  });

  test("reads an ordinary path when the dispatch input flags it", async () => {
    const { handler } = await readHandlerFor({ denySensitiveReads: true });
    const result = (await handler({ path: "src/ok.ts" })) as { content: string };
    expect(result.content).toBe("export const x = 1;\n");
  });

  test("still serves .env when the flag is unset", async () => {
    const { handler } = await readHandlerFor({});
    const result = (await handler({ path: ".env" })) as { content: string };
    expect(result.content).toBe("PLAIN=1\n");
  });
});
