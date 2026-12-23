import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DEFAULT_SANDBOX_CONFIG, type TerminalSandboxMode } from "@src/worker/sandbox-config.js";
import { SandboxUnavailableError } from "@src/worker/sandbox-spawn.js";
import type { WriteToolsExecutor } from "@src/worker/write-tools-executor.js";

import {
  FIXTURE_GIT_IDENTITY,
  seedMirroredDependencies,
  withLinkedGitWorktree,
} from "../helpers/git-worktree-fixture.js";
import { withSandboxedExecutor } from "../helpers/sandbox-fixtures.js";

const CTX = { toolName: "terminal.create", rawInput: {}, dispatchId: "d-test" } as const;
const TERMINAL_SANDBOX_MODES: readonly TerminalSandboxMode[] = ["read_confined", "write_confined"];

interface TerminalResult {
  exitCode: number;
  output: string;
}

async function runTerminal(
  executor: WriteToolsExecutor,
  argv: readonly string[],
): Promise<TerminalResult> {
  const { terminal_id } = await executor.terminalCreate({ argv: [...argv] }, CTX);
  const { exit_status } = await executor.terminalWaitForExit({ terminal_id });
  const output = await executor.terminalOutput({ terminal_id });
  return { exitCode: exit_status.exitCode, output: output.output };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function withOutsideRoot<T>(fn: (outsideRoot: string) => Promise<T>): Promise<T> {
  const outsideRoot = await mkdtemp(join(tmpdir(), "terminal-sb-outside-"));
  try {
    return await fn(outsideRoot);
  } finally {
    await rm(outsideRoot, { recursive: true, force: true });
  }
}

async function withTcpListener<T>(fn: (port: number) => Promise<T>): Promise<T> {
  const server: Server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("TCP listener did not bind a port");
  }
  try {
    return await fn(address.port);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}

async function pathExists(path: string): Promise<boolean> {
  return await stat(path).then(
    () => true,
    () => false,
  );
}

describe.skipIf(process.platform !== "darwin")(
  "terminal sandbox profiles (macOS-only: sandbox-exec/SBPL)",
  () => {
    test("read_confined denies reading a canary outside the worktree", async () => {
      await withOutsideRoot(async (outsideRoot) => {
        const canary = join(outsideRoot, "canary.txt");
        await writeFile(canary, "secret-value", "utf8");
        await withSandboxedExecutor(
          async ({ executor }) => {
            const result = await runTerminal(executor, ["cat", canary]);
            expect(result.exitCode).not.toBe(0);
            expect(result.output).not.toContain("secret-value");
          },
          { sandboxConfigOverrides: { terminalSandbox: "read_confined" } },
        );
      });
    });

    test("read_confined reads and writes inside the worktree", async () => {
      await withSandboxedExecutor(
        async ({ executor, worktreeRoot }) => {
          await writeFile(join(worktreeRoot, "input.txt"), "inside", "utf8");
          const result = await runTerminal(executor, [
            "bash",
            "-c",
            "cat input.txt && echo output > output.txt && echo stdout-ok >/dev/stdout && echo stderr-ok >/dev/stderr && echo null-ok >/dev/null",
          ]);
          expect(result.exitCode).toBe(0);
          expect(result.output).toContain("inside");
          expect(result.output).toContain("stdout-ok");
          expect(result.output).toContain("stderr-ok");
          expect(await readFile(join(worktreeRoot, "output.txt"), "utf8")).toBe("output\n");
        },
        { sandboxConfigOverrides: { terminalSandbox: "read_confined" } },
      );
    });

    test("read_confined denies writing outside the worktree", async () => {
      await withOutsideRoot(async (outsideRoot) => {
        const target = join(outsideRoot, "outside-write");
        await withSandboxedExecutor(
          async ({ executor }) => {
            const result = await runTerminal(executor, [
              "bash",
              "-c",
              `echo nope > ${shellQuote(target)}`,
            ]);
            expect(result.exitCode).not.toBe(0);
            expect(await pathExists(target)).toBe(false);
          },
          { sandboxConfigOverrides: { terminalSandbox: "read_confined" } },
        );
      });
    });

    test("read_confined denies a TCP connect to a local listener", async () => {
      await withTcpListener(async (port) => {
        await withSandboxedExecutor(
          async ({ executor }) => {
            const result = await runTerminal(executor, ["nc", "-z", "127.0.0.1", String(port)]);
            expect(result.exitCode).not.toBe(0);
          },
          { sandboxConfigOverrides: { terminalSandbox: "read_confined" } },
        );
      });
    });

    test("read_confined runs a binary from a granted terminal_path toolchain root", async () => {
      const toolchainDir = dirname(process.execPath);
      await withSandboxedExecutor(
        async ({ executor }) => {
          const result = await runTerminal(executor, ["bun", "--version"]);
          expect(result.exitCode).toBe(0);
          expect(result.output.trim()).toMatch(/^\d+\.\d+\.\d+/);
        },
        {
          sandboxConfigOverrides: {
            terminalSandbox: "read_confined",
            path: `${toolchainDir}:${DEFAULT_SANDBOX_CONFIG.path}`,
          },
        },
      );
    });

    for (const mode of TERMINAL_SANDBOX_MODES) {
      test(`${mode} sets TMPDIR to a per-command directory and removes it`, async () => {
        await withSandboxedExecutor(
          async ({ executor, events, worktreeRoot }) => {
            const result = await runTerminal(executor, [
              "bash",
              "-c",
              'printf %s "$TMPDIR" > seat-tmp-path && echo probe > "$TMPDIR/probe"',
            ]);
            expect(result.exitCode).toBe(0);
            const spawned = events.find((event) => event.type === "terminal.spawned");
            expect((spawned?.payload as { env_keys?: string[] } | undefined)?.env_keys).toContain(
              "TMPDIR",
            );
            const seatTmp = await readFile(join(worktreeRoot, "seat-tmp-path"), "utf8");
            expect(seatTmp.length).toBeGreaterThan(0);
            expect(await pathExists(join(seatTmp, "probe"))).toBe(false);
            expect(await pathExists(seatTmp)).toBe(false);
          },
          { sandboxConfigOverrides: { terminalSandbox: mode } },
        );
      });

      test(`${mode} keeps a heavy terminal command on the local sandbox`, async () => {
        const toolchainDir = dirname(process.execPath);
        await withSandboxedExecutor(
          async ({ executor, events, worktreeRoot }) => {
            await writeFile(
              join(worktreeRoot, "sample.test.ts"),
              'import { expect, test } from "bun:test";\ntest("smoke", () => expect(1).toBe(1));\n',
              "utf8",
            );
            const result = await runTerminal(executor, ["bun", "test", "sample.test.ts"]);
            expect(result.exitCode).toBe(0);
            const exited = events.find((event) => event.type === "terminal.exited");
            expect(exited?.payload).toMatchObject({
              executor: "local",
              executor_fallback_reason: `terminal_sandbox_${mode}`,
            });
          },
          {
            sandboxConfigOverrides: {
              terminalSandbox: mode,
              path: `${toolchainDir}:${DEFAULT_SANDBOX_CONFIG.path}`,
            },
            remoteHeavy: () => ({
              terminals: true,
              backend: "llamactl",
              command: ["definitely-missing-remote-runner"],
              deadlineSlackMs: 0,
              reconciler: false,
            }),
          },
        );
      });
    }

    test("read_confined runs git and resolves mirrored dependencies in a linked worktree", async () => {
      const toolchainDir = dirname(process.execPath);
      await withLinkedGitWorktree(async ({ mainRoot, worktreeRoot, git }) => {
        await seedMirroredDependencies(mainRoot, worktreeRoot);
        await writeFile(join(mainRoot, "secret.txt"), "secret-value", "utf8");
        await writeFile(
          join(worktreeRoot, "mirror.test.ts"),
          [
            'import { expect, test } from "bun:test";',
            'import { dep } from "fixture-dep";',
            'import { lib } from "@fixture/lib";',
            'test("mirrored", () => expect(dep + lib).toBe(42));',
            "",
          ].join("\n"),
          "utf8",
        );
        await withSandboxedExecutor(
          async ({ executor }) => {
            const status = await runTerminal(executor, ["git", "status", "--porcelain"]);
            expect(status.exitCode).toBe(0);
            expect(status.output).toContain("?? mirror.test.ts");

            const log = await runTerminal(executor, ["git", "log", "--format=%s"]);
            expect(log.exitCode).toBe(0);
            expect(log.output.trim()).toBe("fixture");

            const tests = await runTerminal(executor, ["bun", "test", "mirror.test.ts"]);
            expect(tests.output).toContain("1 pass");
            expect(tests.exitCode).toBe(0);

            const canary = await runTerminal(executor, ["cat", join(mainRoot, "secret.txt")]);
            expect(canary.exitCode).not.toBe(0);
            expect(canary.output).not.toContain("secret-value");

            const add = await runTerminal(executor, ["git", "add", "mirror.test.ts"]);
            expect(add.exitCode).not.toBe(0);
            expect(git(worktreeRoot, "diff", "--cached", "--name-only")).toBe("");
          },
          {
            worktreeRoot,
            sandboxConfigOverrides: {
              terminalSandbox: "read_confined",
              path: `${toolchainDir}:${DEFAULT_SANDBOX_CONFIG.path}`,
            },
          },
        );
      });
    });

    test("write_confined commits in a linked git worktree", async () => {
      await withLinkedGitWorktree(async ({ mainRoot, worktreeRoot, git }) => {
        await withSandboxedExecutor(
          async ({ executor }) => {
            const result = await runTerminal(executor, [
              "bash",
              "-c",
              `echo change >> tracked.txt && git add tracked.txt && git ${FIXTURE_GIT_IDENTITY.join(" ")} commit -q -m change`,
            ]);
            expect(result.output).toBe("");
            expect(result.exitCode).toBe(0);
            expect(git(worktreeRoot, "log", "--format=%s").trim().split("\n")).toEqual([
              "change",
              "fixture",
            ]);
            expect(git(mainRoot, "status", "--porcelain")).toBe("");
          },
          { worktreeRoot, sandboxConfigOverrides: { terminalSandbox: "write_confined" } },
        );
      });
    });

    test("write_confined keeps git hooks and config of the common dir read-only", async () => {
      await withLinkedGitWorktree(async ({ commonDir, worktreeRoot }) => {
        const hook = join(commonDir, "hooks", "pre-commit");
        const configBefore = await readFile(join(commonDir, "config"), "utf8");
        await withSandboxedExecutor(
          async ({ executor }) => {
            const hookWrite = await runTerminal(executor, [
              "bash",
              "-c",
              `echo exit 0 > ${shellQuote(hook)}`,
            ]);
            expect(hookWrite.exitCode).not.toBe(0);
            expect(await pathExists(hook)).toBe(false);

            const configWrite = await runTerminal(executor, ["git", "config", "fixture.key", "1"]);
            expect(configWrite.exitCode).not.toBe(0);
            expect(await readFile(join(commonDir, "config"), "utf8")).toBe(configBefore);
          },
          { worktreeRoot, sandboxConfigOverrides: { terminalSandbox: "write_confined" } },
        );
      });
    });

    test("explicit write_confined keeps reads and network open and confines writes", async () => {
      await withOutsideRoot(async (outsideRoot) => {
        const canary = join(outsideRoot, "canary.txt");
        const outsideWrite = join(outsideRoot, "outside-write");
        await writeFile(canary, "canary", "utf8");
        await withTcpListener(async (port) => {
          await withSandboxedExecutor(
            async ({ executor, worktreeRoot }) => {
              const read = await runTerminal(executor, ["cat", canary]);
              expect(read.exitCode).toBe(0);
              expect(read.output).toContain("canary");

              const network = await runTerminal(executor, ["nc", "-z", "127.0.0.1", String(port)]);
              expect(network.exitCode).toBe(0);

              const inside = await runTerminal(executor, ["bash", "-c", "echo yes > inside-write"]);
              expect(inside.exitCode).toBe(0);
              expect(await readFile(join(worktreeRoot, "inside-write"), "utf8")).toBe("yes\n");

              const outside = await runTerminal(executor, [
                "bash",
                "-c",
                `echo nope > ${shellQuote(outsideWrite)}`,
              ]);
              expect(outside.exitCode).not.toBe(0);
              expect(await pathExists(outsideWrite)).toBe(false);
            },
            { sandboxConfigOverrides: { terminalSandbox: "write_confined" } },
          );
        });
      });
    });
  },
);

describe("terminal_sandbox unset keeps the unsandboxed and deny-roots-only terminals", () => {
  test("an unprofiled dispatch without terminal_sandbox can write outside the worktree", async () => {
    await withOutsideRoot(async (outsideRoot) => {
      const target = join(outsideRoot, "unsandboxed-write");
      await withSandboxedExecutor(async ({ executor }) => {
        const result = await runTerminal(executor, [
          "bash",
          "-c",
          `echo yes > ${shellQuote(target)}`,
        ]);
        expect(result.exitCode).toBe(0);
        expect(await readFile(target, "utf8")).toBe("yes\n");
      });
    });
  });

  test.skipIf(process.platform !== "darwin")(
    "a profiled dispatch without terminal_sandbox denies only its deny roots",
    async () => {
      await withOutsideRoot(async (outsideRoot) => {
        const target = join(outsideRoot, "outside-deny-roots");
        await withSandboxedExecutor(
          async ({ executor, worktreeRoot }) => {
            const outside = await runTerminal(executor, [
              "bash",
              "-c",
              `echo yes > ${shellQuote(target)}`,
            ]);
            expect(outside.exitCode).toBe(0);
            expect(await readFile(target, "utf8")).toBe("yes\n");

            const inside = await runTerminal(executor, ["bash", "-c", "echo no > denied-marker"]);
            expect(inside.exitCode).not.toBe(0);
            expect(await pathExists(join(worktreeRoot, "denied-marker"))).toBe(false);
          },
          { permissionProfile: "review_readonly" },
        );
      });
    },
  );

  test.skipIf(process.platform === "darwin")(
    "an explicit write_confined fails closed where sandbox-exec is unavailable",
    async () => {
      await withSandboxedExecutor(
        async ({ executor }) => {
          let caught: unknown;
          try {
            await executor.terminalCreate({ argv: ["bash", "-c", "echo hi"] }, CTX);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeInstanceOf(SandboxUnavailableError);
        },
        { sandboxConfigOverrides: { terminalSandbox: "write_confined" } },
      );
    },
  );
});
