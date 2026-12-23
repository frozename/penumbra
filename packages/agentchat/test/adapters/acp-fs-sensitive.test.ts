import {
  hasSensitiveReadContent,
  isSensitiveReadPath,
  SENSITIVE_READ_SCAN_MAX_BYTES,
} from "@penumbra/core/redaction/secret-shapes";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { assertAgentWritePathAllowed, executeReadTextFile } from "@src/adapters/acp-fs.js";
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

async function makeWorktree(files: Record<string, string | Buffer>): Promise<string> {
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

  test("flags credential-shaped content the recalibrated rules deny", () => {
    for (const c of [
      "-----BEGIN RSA PRIVATE KEY-----\nMII…",
      "const k = 'ghp_abcdefghijklmnop';",
      "aws_access_key_id = AKIAIOSFODNN7EXAMPLE",
      "GITLAB=glpat-abcdefghijklmnop",
      "slack: xoxb-" + "123456789012-abcdefghijklmnop",
      "gcp: AIzaSyAabcdefghijabcdefghij",
      "STRIPE=sk_" + "live_abcdefghijklmnopqrst",
      "NPM_TOKEN=npm_abcdefghijklmnopqrst",
      "token=" + "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "aws_secret_access_key=" + "wJalrXUtnFEMI/K7MDENG",
      "authToken: abcdefghijklmnop",
    ]) {
      expect(hasSensitiveReadContent(c)).toBe(true);
    }
  });

  test("does not flag ordinary source text", () => {
    for (const c of [
      "export function tokenize(input: string): string[] { return input.split(' '); }",
      "# Environment setup\nRun `bun install` first.",
      // Bare keywords and emails over-denied ordinary source before F7.
      "Authorization: Bearer abc.def",
      "contact ops@example.com",
      "api_key: 1234567890",
      "the bearer of bad news",
      "password: hunter2 is a weak example",
    ]) {
      expect(hasSensitiveReadContent(c)).toBe(false);
    }
  });
});

describe("git-metadata write fence", () => {
  async function freshWorktree(): Promise<string> {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "acp-fs-fence-")));
    worktree = dir;
    return dir;
  }

  test("denies automation-consumed paths and allows the rest", async () => {
    const root = await freshWorktree();
    for (const p of [
      ".git/config",
      ".gitmodules",
      ".githooks/pre-commit",
      ".gitattributes",
      ".pre-commit-config.yaml",
      "nested/.git/HEAD",
    ]) {
      await expectRejection(
        assertAgentWritePathAllowed({ path: p, worktreeRoot: root }),
        /git metadata/,
      );
    }
    for (const p of ["src/index.ts", ".gitignore", "docs/hooks.md"]) {
      await assertAgentWritePathAllowed({ path: p, worktreeRoot: root });
    }
  });

  test("denies writes that resolve into .git through a symlink", async () => {
    const root = await freshWorktree();
    await mkdir(path.join(root, ".git"));
    await symlink(path.join(root, ".git"), path.join(root, "gitalias"), "dir");

    await expectRejection(
      assertAgentWritePathAllowed({ path: "gitalias/config", worktreeRoot: root }),
      /git metadata/,
    );
    // Missing leaf under a symlinked .git parent: the write would CREATE the
    // file inside .git, so the fence must still deny.
    await expectRejection(
      assertAgentWritePathAllowed({ path: "gitalias/brand-new", worktreeRoot: root }),
      /git metadata/,
    );
  });
});

async function expectRejection(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  const err = await captureRejection(promise);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toMatch(pattern);
}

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

  test("fails closed on content above the scan budget", async () => {
    const oversized = "x".repeat(SENSITIVE_READ_SCAN_MAX_BYTES + 1);
    const root = await makeWorktree({ "src/big.ts": oversized });
    const denied = await captureRejection(
      executeReadTextFile({ path: "src/big.ts" }, root, { denySensitiveReads: true }),
    );
    expect(denied).toMatchObject({ code: "sensitive" });
    // The same read without the sensitive gate still succeeds (the scan cap
    // is part of the sensitive-read policy, not the read policy).
    const result = await executeReadTextFile({ path: "src/big.ts" }, root);
    expect(result.content.length).toBeGreaterThan(0);
  });

  test("denies credential-shaped content in a UTF-16LE file when flagged", async () => {
    const secret = "aws_secret_access_key=" + "wJalrXUtnFEMI/K7MDENG";
    const root = await makeWorktree({
      "notes/manifest.md": Buffer.from(secret, "utf16le"),
    });
    const denied = await captureRejection(
      executeReadTextFile({ path: "notes/manifest.md" }, root, { denySensitiveReads: true }),
    );
    expect(denied).toMatchObject({ code: "sensitive" });
  });

  test("denies credential-shaped content in a BOM-marked UTF-16 file when flagged", async () => {
    const secret = "GITLAB=" + "glpat-abcdefghijklmnop";
    const utf16be = Buffer.from(secret, "utf16le");
    utf16be.swap16();
    const root = await makeWorktree({
      "notes/manifest.md": Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be]),
    });
    const denied = await captureRejection(
      executeReadTextFile({ path: "notes/manifest.md" }, root, { denySensitiveReads: true }),
    );
    expect(denied).toMatchObject({ code: "sensitive" });
  });

  test("still serves a UTF-16 file without credential-shaped content", async () => {
    const root = await makeWorktree({
      "notes/ok.md": Buffer.from("# Environment setup\nrun the focused test\n", "utf16le"),
    });
    const result = await executeReadTextFile({ path: "notes/ok.md" }, root, {
      denySensitiveReads: true,
    });
    expect(result.content.length).toBeGreaterThan(0);
  });

  test("caches a denied verdict on (path, size, mtime) and re-scans on change", async () => {
    const secret = `-----BEGIN PRIVATE KEY-----${" ".repeat(64 - 27)}`;
    expect(secret.length).toBe(64);
    const root = await makeWorktree({ "notes/ok.md": secret });
    const target = path.join(root, "notes/ok.md");
    const before = await stat(target);

    const denied = await captureRejection(
      executeReadTextFile({ path: "notes/ok.md" }, root, { denySensitiveReads: true }),
    );
    expect(denied).toMatchObject({ code: "sensitive" });

    // Same (path, size, mtime): the cached deny verdict wins without a rescan,
    // even though the file content is now benign.
    await writeFile(target, "x".repeat(64));
    await utimes(target, before.atime, before.mtime);
    const cachedDeny = await captureRejection(
      executeReadTextFile({ path: "notes/ok.md" }, root, { denySensitiveReads: true }),
    );
    expect(cachedDeny).toMatchObject({ code: "sensitive" });

    // Changed mtime: the verdict key misses and the file is re-scanned.
    const later = new Date(before.mtimeMs + 5_000);
    await utimes(target, later, later);
    const rescanned = await executeReadTextFile({ path: "notes/ok.md" }, root, {
      denySensitiveReads: true,
    });
    expect(rescanned.content).toBe("x".repeat(64));
  });

  test("resolves reads through a symlinked worktree root", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "acp-fs-sym-"));
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src/ok.ts"), "export const x = 1;\n");
    const linkRoot = path.join(os.tmpdir(), `acp-fs-link-${String(Date.now())}`);
    await symlink(dir, linkRoot);
    try {
      const result = await executeReadTextFile({ path: "src/ok.ts" }, linkRoot, {
        denySensitiveReads: true,
      });
      expect(result.content).toBe("export const x = 1;\n");
    } finally {
      await rm(linkRoot, { force: true });
      await rm(dir, { recursive: true, force: true });
    }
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
