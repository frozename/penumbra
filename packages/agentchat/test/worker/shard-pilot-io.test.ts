import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ResolvedShardPilotConfig } from "@src/worker/shard-pilot-config.js";
import {
  createSlotProbe,
  createTestFileLister,
  loadShardTimings,
} from "@src/worker/shard-pilot-io.js";

const HOUR_MS = 3_600_000;

let root: string;
let strays: number[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "penumbra-shard-timings-"));
  strays = [];
});
afterEach(() => {
  for (const pid of strays) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  rmSync(root, { recursive: true, force: true });
});

function writeTimings(name: string, text: string, ageMs = 0): string {
  const path = join(root, name);
  writeFileSync(path, text);
  if (ageMs > 0) {
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
  }
  return path;
}

describe("loadShardTimings", () => {
  test("no configured path is unconfigured", async () => {
    expect(await loadShardTimings(null, Date.now(), HOUR_MS)).toEqual({
      status: "unconfigured",
      timingsMs: {},
    });
  });

  // Kills: rethrowing the stat/read error, which turns a not-yet-written file into a client error.
  test("a missing file is absent", async () => {
    expect(await loadShardTimings(join(root, "missing.json"), Date.now(), HOUR_MS)).toEqual({
      status: "absent",
      timingsMs: {},
    });
  });

  test("a directory at the path is absent, not a crash", async () => {
    const dir = join(root, "dir.json");
    mkdirSync(dir);
    expect(await loadShardTimings(dir, Date.now(), HOUR_MS)).toEqual({
      status: "absent",
      timingsMs: {},
    });
  });

  test.each([
    ["malformed JSON", "{not json"],
    ["an array", "[1, 2]"],
    ["a non-numeric value", '{"t/a.test.ts": "fast"}'],
    ["a negative value", '{"t/a.test.ts": -1}'],
  ])("%s is invalid", async (_label, text) => {
    const path = writeTimings("timings.json", text);
    expect(await loadShardTimings(path, Date.now(), HOUR_MS)).toEqual({
      status: "invalid",
      timingsMs: {},
    });
  });

  // Kills: dropping or inverting the age check, which would plan from outdated timings.
  test("a file older than the max age is stale and yields no timings", async () => {
    const path = writeTimings("timings.json", '{"t/a.test.ts": 2.5}', 3 * HOUR_MS);
    expect(await loadShardTimings(path, Date.now(), HOUR_MS)).toEqual({
      status: "stale",
      timingsMs: {},
    });
  });

  test("a file exactly at the max age is still loaded", async () => {
    const path = writeTimings("timings.json", '{"t/a.test.ts": 2.5}', 2 * HOUR_MS);
    const nowMs = statSync(path).mtimeMs + 2 * HOUR_MS;
    expect((await loadShardTimings(path, nowMs, 2 * HOUR_MS)).status).toBe("loaded");
  });

  test("a fresh valid file is loaded in milliseconds with ./ prefixes stripped", async () => {
    const path = writeTimings("timings.json", '{"t/a.test.ts": 2.5, "./t/b.test.ts": 0.25}');
    expect(await loadShardTimings(path, Date.now(), HOUR_MS)).toEqual({
      status: "loaded",
      timingsMs: { "t/a.test.ts": 2500, "t/b.test.ts": 250 },
    });
  });
});

function pilotConfig(command: string[]): ResolvedShardPilotConfig {
  return {
    remote: {
      backend: "testhost",
      command,
      terminals: true,
      reconciler: true,
      deadlineSlackMs: 0,
    },
    projects: ["alpha"],
    lanes: 2,
    reserveSlots: 0,
    cwdMode: "root",
    host: "macbook",
    requireOs: "darwin",
    slotLockDir: join(root, "locks"),
    timingsPath: null,
    timingsMaxAgeMs: HOUR_MS,
    fallbackFileMs: 1000,
    outputMaxBytes: 1024,
    slotProbeTimeoutMs: 1000,
  };
}

/** A client that leaves a child holding its stdout, the way an ssh probe does. */
function hangingClient(): { script: string; pidFile: string } {
  const script = join(root, "client.sh");
  const pidFile = join(root, "child.pid");
  writeFileSync(script, '/bin/sleep 30 &\necho $! > "$1"\nwait\n');
  return { script, pidFile };
}

async function childPid(pidFile: string): Promise<number> {
  for (let i = 0; i < 400; i++) {
    const text = existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : "";
    if (text !== "") {
      const pid = Number(text);
      strays.push(pid);
      return pid;
    }
    await Bun.sleep(5);
  }
  throw new Error("client child never started");
}

async function exited(pid: number): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(10);
  }
  return false;
}

function settleWithin(promise: Promise<unknown>, ms: number): Promise<string> {
  return Promise.race([
    promise.then(
      () => "resolved",
      () => "rejected",
    ),
    Bun.sleep(ms).then(() => "hung"),
  ]);
}

// Kills: signalling only the client's pid on abort, which leaves its ssh child alive and the
// stdout pipe open, so the capture never returns and the child outlives the pilot job.
describe("subprocess capture on abort", () => {
  test("an aborted slot probe kills the probe client's whole process group", async () => {
    const { script, pidFile } = hangingClient();
    const probe = createSlotProbe({ env: { PATH: "/usr/bin:/bin" }, home: root });
    const controller = new AbortController();
    const pending = probe(pilotConfig(["/bin/sh", script, pidFile]), controller.signal);
    const pid = await childPid(pidFile);
    controller.abort();
    expect(await settleWithin(pending, 2_000)).toBe("rejected");
    expect(await exited(pid)).toBe(true);
  });

  test("an aborted test file listing kills the lister's whole process group", async () => {
    const { script, pidFile } = hangingClient();
    const spawn = ((_argv: string[], opts: Parameters<typeof Bun.spawn>[1]) =>
      Bun.spawn(["/bin/sh", script, pidFile], opts)) as unknown as typeof Bun.spawn;
    const list = createTestFileLister({ spawn });
    const controller = new AbortController();
    const pending = list(root, ["t/"], controller.signal);
    const pid = await childPid(pidFile);
    controller.abort();
    expect(await settleWithin(pending, 2_000)).toBe("rejected");
    expect(await exited(pid)).toBe(true);
  });
});
