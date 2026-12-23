import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { sessionGate, maxPrompt, maxTurns, permitHorizonMs, withNonce } from "./work-session.ts";

const nonce = createHash("sha256").update("handoff-1").digest("hex").slice(0, 12);
const fixture = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const id = crypto.randomUUID(),
    path = join(root, id);
  mkdirSync(path);
  const put = (n: number, o: object) =>
    writeFileSync(join(path, "permit-" + n), JSON.stringify(o));
  return { root, path, marker: "PENUMBRA_WORK_" + id, put };
};
const base = () => ({
  project: "demo",
  seat: "alpha",
  until: Date.now() + 60000,
  prompt: "task one",
  limit: 2,
  nonce,
});
test("permits bind project, seat and exact prompt and cannot replay", async () => {
  const { root, path, marker, put } = fixture("gate-");
  try {
    const permit = base();
    put(0, permit);
    expect(await sessionGate(root, "other", "alpha").open(marker)).toBe(false);
    expect(await sessionGate(root, "demo", "other").open(marker)).toBe(false);
    const gate = sessionGate(root, "demo", "alpha");
    expect(await gate.open(marker)).toBe(true);
    expect(await sessionGate(root, "demo", "alpha").open(marker)).toBe(false);
    expect(gate.current()).toBe("task one\n[handoff:" + nonce + "]");
    expect(gate.take("not authorized")).toBe(false);
    expect(gate.take(withNonce("task one", nonce))).toBe(true);
    expect(gate.take(withNonce("task one", nonce))).toBe(false);
    put(1, { ...permit, prompt: "next" });
    expect(await gate.complete("approved")).toBe(true);
    expect(existsSync(join(path, "answer-0"))).toBe(true);
    expect(gate.take(withNonce("next", nonce))).toBe(true);
    put(2, { ...permit, prompt: "unapproved" });
    expect(await gate.complete("done")).toBe(false);
    expect(gate.take(withNonce("unapproved", nonce))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the exact-prompt check accepts the handoff nonce line and nothing else", async () => {
  const { root, marker, put } = fixture("gate-nonce-");
  try {
    put(0, base());
    const gate = sessionGate(root, "demo", "alpha");
    expect(await gate.open(marker)).toBe(true);
    const exact = withNonce("task one", nonce);
    for (const other of [
      "task one",
      exact + "\n",
      exact + " ",
      exact + "x",
      exact + "\nmore",
      "task one\n[handoff:" + "0".repeat(12) + "]",
      "task one [handoff:" + nonce + "]",
      "task one\n[handoff:" + nonce + "]\n[handoff:" + nonce + "]",
    ])
      expect(gate.take(other)).toBe(false);
    expect(gate.take(exact)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("permits without a well-formed nonce, or with a changed nonce, are refused", async () => {
  for (const bad of [{ nonce: undefined }, { nonce: "" }, { nonce: "ABCDEF012345" }, { nonce: nonce + "0" }]) {
    const { root, marker, put } = fixture("gate-bad-");
    try {
      put(0, { ...base(), ...bad });
      expect(await sessionGate(root, "demo", "alpha").open(marker)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const { root, marker, put } = fixture("gate-change-");
  try {
    const permit = base();
    put(0, permit);
    const gate = sessionGate(root, "demo", "alpha");
    expect(await gate.open(marker)).toBe(true);
    expect(gate.take(withNonce("task one", nonce))).toBe(true);
    put(1, { ...permit, prompt: "next", nonce: "0".repeat(12) });
    expect(await gate.complete("approved")).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("raised caps: up to 12 turns, a 600 s permit horizon, and the nonce counts toward 85,000", async () => {
  expect([maxTurns, permitHorizonMs, maxPrompt]).toEqual([12, 600000, 85000]);
  const suffix = withNonce("", nonce).length;
  const cases: [object, boolean][] = [
    [{ limit: 12 }, true],
    [{ limit: 13 }, false],
    [{ limit: 1 }, false],
    [{ until: Date.now() + permitHorizonMs - 5000 }, true],
    [{ until: Date.now() + permitHorizonMs + 5000 }, false],
    [{ prompt: "p".repeat(maxPrompt - suffix) }, true],
    [{ prompt: "p".repeat(maxPrompt - suffix + 1) }, false],
  ];
  for (const [change, ok] of cases) {
    const { root, marker, put } = fixture("gate-caps-");
    try {
      put(0, { ...base(), ...change });
      expect(await sessionGate(root, "demo", "alpha").open(marker)).toBe(ok);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("the seat wall clock stays above the permit horizon plus a 30 s margin", () => {
  const seat = JSON.parse(readFileSync(join(import.meta.dir, "seat.json"), "utf8")) as {
    max_wall_clock_ms: number;
  };
  expect(seat.max_wall_clock_ms).toBe(660000);
  expect(seat.max_wall_clock_ms).toBeGreaterThan(permitHorizonMs + 30000);
});
