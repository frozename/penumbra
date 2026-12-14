import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadShardTimings } from "@src/worker/shard-pilot-io.js";

const HOUR_MS = 3_600_000;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "penumbra-shard-timings-"));
});
afterEach(() => {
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
