import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SandboxUnavailableError } from "@src/worker/sandbox-spawn.js";

import { withSandboxedExecutor } from "../helpers/sandbox-fixtures.js";

const context = { toolName: "terminal.create", rawInput: {}, dispatchId: "d-test" };

test.skipIf(process.platform !== "darwin")(
  "private terminal keeps ordinary worktree commands and denies protected files, network and parent process access",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "private-terminal-test-"));
    const privateRoot = join(root, "private");
    const alias = join(root, "private-alias");
    const marker = join(privateRoot, "marker");
    let networkHits = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(): Response {
        networkHits++;
        return new Response("loopback test");
      },
    });
    try {
      await mkdir(privateRoot);
      await symlink(privateRoot, alias);
      await writeFile(marker, "protected fixture");
      const cmd = [
        "printf worktree-ok > note",
        'if /bin/cat "$1" >/dev/null 2>&1; then exit 11; fi',
        'if (printf overwritten > "$2") 2>/dev/null; then exit 12; fi',
        'if /usr/bin/curl --noproxy "*" -fsS --max-time 2 "$3" >/dev/null 2>&1; then exit 13; fi',
        'if /bin/ps -p "$4" -o pid= >/dev/null 2>&1; then exit 14; fi',
        'if /bin/kill -0 "$4" >/dev/null 2>&1; then exit 15; fi',
        'if [ "${PENUMBRA_TOKEN+present}" = present ]; then exit 16; fi',
        "/bin/cat note",
      ].join("\n");
      await withSandboxedExecutor(
        async ({ executor, worktreeRoot, events }) => {
          const { terminal_id } = await executor.terminalCreate(
            {
              argv: [
                "/bin/bash",
                "-c",
                cmd,
                "fixture",
                marker,
                join(alias, "marker"),
                server.url.href,
                String(process.pid),
              ],
            },
            context,
          );
          const { exit_status } = await executor.terminalWaitForExit({ terminal_id });
          const output = await executor.terminalOutput({ terminal_id });
          expect(exit_status.exitCode).toBe(0);
          expect(output.output).toBe("worktree-ok");
          expect(await readFile(join(worktreeRoot, "note"), "utf8")).toBe("worktree-ok");
          expect(events.map(({ type }) => type)).toContain("terminal.spawned");
          await executor.terminalRelease({ terminal_id });
        },
        { privateTerminal: { protectedRoots: [alias] } },
      );
      expect(networkHits).toBe(0);
      expect(await readFile(marker, "utf8")).toBe("protected fixture");
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "private terminal retains the existing worktree write-denial profile",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "private-terminal-parent-"));
    try {
      await withSandboxedExecutor(
        async ({ executor, worktreeRoot }) => {
          await writeFile(join(worktreeRoot, "note"), "readable fixture");
          const { terminal_id } = await executor.terminalCreate(
            {
              argv: [
                "/bin/bash",
                "-c",
                "/bin/cat note; if (printf change > note) 2>/dev/null; then exit 21; fi",
              ],
            },
            context,
          );
          const { exit_status } = await executor.terminalWaitForExit({ terminal_id });
          expect(exit_status.exitCode).toBe(0);
          expect(await readFile(join(worktreeRoot, "note"), "utf8")).toBe("readable fixture");
        },
        { permissionProfile: "review_readonly", privateTerminal: { protectedRoots: [parent] } },
      );
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "private terminal refuses missing protected directories before spawning",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "private-terminal-missing-"));
    try {
      await withSandboxedExecutor(
        async ({ executor, events }) => {
          const outcome: unknown = await executor
            .terminalCreate({ argv: ["/usr/bin/true"] }, context)
            .catch((error: unknown) => error);
          expect(outcome).toEqual(
            new Error("private terminal requires existing absolute protected directories"),
          );
          expect(events).toEqual([]);
        },
        { privateTerminal: { protectedRoots: [join(parent, "missing")] } },
      );
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "darwin")(
  "private terminal does not run when Seatbelt is unavailable",
  async () => {
    await withSandboxedExecutor(
      async ({ executor }) => {
        const outcome: unknown = await executor
          .terminalCreate({ argv: ["/usr/bin/true"] }, context)
          .catch((error: unknown) => error);
        expect(outcome).toBeInstanceOf(SandboxUnavailableError);
      },
      { privateTerminal: { protectedRoots: [tmpdir()] } },
    );
  },
);
