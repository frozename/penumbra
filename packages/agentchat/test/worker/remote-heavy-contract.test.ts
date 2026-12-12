import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createTesthostRunner,
  interpretTesthostExit,
  type RemoteHeavyRunResult,
} from "@src/worker/testhost-executor.js";

type FixtureVerdict = { ran: false; reason: string } | { ran: true; timedOut: boolean };

interface FixtureRow {
  id: string;
  verify_via: "interpret" | "runner";
  argv_class: "test" | "typecheck" | "lint" | "any";
  argv: string[];
  rc: number | null;
  stream: string;
  text: string;
  penumbra_verdict: FixtureVerdict;
  runner_case?: "disabled" | "client_missing" | "signaled" | "deadline" | "abort";
}

const fixture = JSON.parse(
  readFileSync(join(import.meta.dir, "../fixtures/sandbox-v1/exit-table.json"), "utf8"),
) as { contract: string; rows: FixtureRow[] };

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "penumbra-sandbox-contract-"));
  tempDirs.push(dir);
  return dir;
}

function writeFakeClient(dir: string, body: string): string {
  const path = join(dir, "fake-sandbox-client");
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function configFor(
  command: string[],
  deadlineSlackMs = 50,
): {
  backend: "testhost";
  command: string[];
  terminals: true;
  reconciler: true;
  deadlineSlackMs: number;
} {
  return { backend: "testhost", command, terminals: true, reconciler: true, deadlineSlackMs };
}

const quietLog = { info: (): void => undefined, warn: (): void => undefined };

async function runSleepingClient(
  row: FixtureRow,
  mode: "signaled" | "deadline" | "abort",
): Promise<RemoteHeavyRunResult> {
  const dir = tempDir();
  const pidFile = join(dir, "client.pid");
  const client = writeFakeClient(dir, `echo $$ > "${pidFile}"\nsleep 30`);
  const runner = createTesthostRunner(() => configFor([client]), {
    env: { PATH: "/bin:/usr/bin" },
    home: dir,
    log: quietLog,
  });
  const controller = new AbortController();
  const pending = runner.run({
    argv: row.argv,
    cwd: dir,
    worktreeRoot: dir,
    jobClass: row.argv_class === "any" ? "test" : row.argv_class,
    timeoutMs: mode === "deadline" ? 100 : 30_000,
    tag: `contract:${row.id}`,
    ...(mode === "abort" ? { signal: controller.signal } : {}),
  });
  if (mode === "deadline") return await pending;
  await waitForFile(pidFile);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  try {
    if (mode === "signaled") process.kill(-pid, "SIGKILL");
    if (mode === "abort") controller.abort();
    return await pending;
  } finally {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

async function runRunnerRow(row: FixtureRow): Promise<RemoteHeavyRunResult> {
  const dir = tempDir();
  if (row.runner_case === "disabled") {
    const marker = join(dir, "spawned");
    const client = writeFakeClient(dir, `touch "${marker}"\nexit 0`);
    const runner = createTesthostRunner(() => null, {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    const result = await runner.run({
      argv: row.argv,
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: `contract:${row.id}`,
    });
    expect(existsSync(marker)).toBe(false);
    expect(client).not.toBe("");
    return result;
  }
  if (row.runner_case === "client_missing") {
    const runner = createTesthostRunner(() => configFor([join(dir, "missing-client")]), {
      env: { PATH: "/bin:/usr/bin" },
      home: dir,
      log: quietLog,
    });
    return await runner.run({
      argv: row.argv,
      cwd: dir,
      worktreeRoot: dir,
      jobClass: "test",
      tag: `contract:${row.id}`,
    });
  }
  if (
    row.runner_case === "signaled" ||
    row.runner_case === "deadline" ||
    row.runner_case === "abort"
  ) {
    return await runSleepingClient(row, row.runner_case);
  }
  throw new Error(`unsupported runner case ${String(row.runner_case)} for ${row.id}`);
}

describe("sandbox contract v1 exit table", () => {
  test("the vendored fixture has the expected contract shape", () => {
    // Kills mutation: "drop or edit vendored v1 rows so conformance coverage silently shrinks".
    expect(fixture.contract).toBe("sandbox-contract v1");
    expect(fixture.rows).toHaveLength(57);
    expect(fixture.rows.filter((row) => row.verify_via === "interpret")).toHaveLength(52);
    expect(fixture.rows.filter((row) => row.verify_via === "runner")).toHaveLength(5);
  });

  test("every interpret row produces its contracted verdict", () => {
    // Kills mutations: "rc 133 mapped to ran", "75 without a DEFER line mapped to ran",
    // "regex anchored to testhost-run: only", and "124 without the marker line treated as timedOut".
    for (const row of fixture.rows.filter((entry) => entry.verify_via === "interpret")) {
      expect(row.stream).toBe("stderr");
      const jobClass = row.argv_class === "any" ? undefined : row.argv_class;
      const verdict = interpretTesthostExit(row.rc ?? -1, row.text, jobClass);
      expect(verdict).toEqual(row.penumbra_verdict);
    }
  });

  test("every runner row produces its contracted verdict", async () => {
    // Kills mutations: "config null still spawns", "client signal treated as a check result",
    // "deadline not synthesized as a timeout", and "drop signal from the runner.run({...}) object".
    for (const row of fixture.rows.filter((entry) => entry.verify_via === "runner")) {
      const result = await runRunnerRow(row);
      expect(result).toMatchObject(row.penumbra_verdict);
      if (row.rc !== null && result.ran) expect(result.exitCode).toBe(row.rc);
    }
  }, 10_000);
});
