import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURE_DIR = join(import.meta.dir, "../fixtures/sandbox-v1");
const PIN_LINE = /^(?<digest>[0-9a-f]{64}) {2}exit-table\.json\n$/;

function readPin(): string {
  const raw = readFileSync(join(FIXTURE_DIR, "exit-table.json.sha256"), "utf8");
  const digest = PIN_LINE.exec(raw)?.groups?.["digest"];
  if (digest === undefined) {
    throw new Error(
      "exit-table.json.sha256 must hold exactly one `<sha256>  exit-table.json` line",
    );
  }
  return digest;
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function withByteFlipped(bytes: Uint8Array, index: number): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
}

const fixture = new Uint8Array(readFileSync(join(FIXTURE_DIR, "exit-table.json")));

describe("sandbox-v1 exit-table sha256 pin", () => {
  test("the vendored fixture matches its pinned sha256", () => {
    expect(sha256Hex(fixture)).toBe(readPin());
  });

  test("flipping, adding or dropping one byte changes the digest", () => {
    const pinned = sha256Hex(fixture);
    const last = fixture.length - 1;
    const variants: Record<string, Uint8Array> = {
      "first byte flipped": withByteFlipped(fixture, 0),
      "middle byte flipped": withByteFlipped(fixture, Math.floor(fixture.length / 2)),
      "last byte flipped": withByteFlipped(fixture, last),
      "one byte appended": Uint8Array.from([...fixture, 0x0a]),
      "last byte dropped": fixture.subarray(0, last),
    };
    for (const [name, bytes] of Object.entries(variants)) {
      expect({ name, matches: sha256Hex(bytes) === pinned }).toEqual({ name, matches: false });
    }
  });
});
