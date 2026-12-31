import { PAGE_CURSOR_MAX_LENGTH } from "@penumbra/api-contract";
import { describe, expect, test } from "bun:test";

import { decodePageCursor, encodePageCursor } from "@src/routes/_page-cursor.js";

function b64url(value: unknown): string {
  return Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString(
    "base64url",
  );
}

const TS = "2026-06-01T10:00:00.000Z";

describe("page cursor codec (#767)", () => {
  test("round-trips a position and is scoped to its route kind", () => {
    const position = { ts: TS, id: "lane-1" };
    const cursor = encodePageCursor("lanes", position);

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodePageCursor("lanes", cursor)).toEqual(position);
    expect(decodePageCursor("verdicts", cursor)).toBeNull();
    expect(decodePageCursor("verdicts", encodePageCursor("verdicts", position))).toEqual(position);
  });

  test("round-trips ids with unicode, quotes and separators", () => {
    for (const id of ["lane/with:odd chars", "quote'\"; --", "ünïcödé-レーン", " "]) {
      const position = { ts: "2026-06-01T10:00:00.123456+02:00", id };
      expect(decodePageCursor("lanes", encodePageCursor("lanes", position))).toEqual(position);
    }
  });

  test("carries nothing but a version, the route kind and the position", () => {
    const cursor = encodePageCursor("verdicts", { ts: TS, id: "event-1" });
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;

    expect(decoded).toEqual({ v: 1, k: "verdicts", ts: TS, id: "event-1" });
  });

  const malformed: [string, string][] = [
    ["empty string", ""],
    ["characters outside base64url", "not base64!!"],
    ["standard base64 alphabet", "ab+/"],
    ["padding", `${encodePageCursor("lanes", { ts: TS, id: "lane-1" })}=`],
    ["not JSON", b64url("not json at all")],
    ["invalid UTF-8", Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url")],
    ["JSON array", b64url([1, "lanes", TS, "lane-1"])],
    ["JSON null", b64url(null)],
    ["JSON string", b64url(JSON.stringify("lanes"))],
    ["missing id", b64url({ v: 1, k: "lanes", ts: TS })],
    ["missing ts", b64url({ v: 1, k: "lanes", id: "lane-1" })],
    ["missing version", b64url({ k: "lanes", ts: TS, id: "lane-1" })],
    ["unknown version", b64url({ v: 2, k: "lanes", ts: TS, id: "lane-1" })],
    ["version as a string", b64url({ v: "1", k: "lanes", ts: TS, id: "lane-1" })],
    ["unknown kind", b64url({ v: 1, k: "handoffs", ts: TS, id: "lane-1" })],
    ["empty id", b64url({ v: 1, k: "lanes", ts: TS, id: "" })],
    ["numeric id", b64url({ v: 1, k: "lanes", ts: TS, id: 7 })],
    ["object id", b64url({ v: 1, k: "lanes", ts: TS, id: { $gt: "" } })],
    ["numeric ts", b64url({ v: 1, k: "lanes", ts: 1_780_000_000, id: "lane-1" })],
    ["date-only ts", b64url({ v: 1, k: "lanes", ts: "2026-06-01", id: "lane-1" })],
    ["ts with trailing SQL", b64url({ v: 1, k: "lanes", ts: `${TS}' OR 1=1 --`, id: "lane-1" })],
    ["impossible ts", b64url({ v: 1, k: "lanes", ts: "2026-13-45T99:99:99.000Z", id: "lane-1" })],
    ["extra key", b64url({ v: 1, k: "lanes", ts: TS, id: "lane-1", path: "/etc/passwd" })],
    ["reordered keys", b64url({ id: "lane-1", ts: TS, k: "lanes", v: 1 })],
    ["whitespace in the JSON", b64url(`{ "v": 1, "k": "lanes", "ts": "${TS}", "id": "lane-1" }`)],
    ["duplicate keys", b64url(`{"v":1,"k":"lanes","ts":"${TS}","id":"lane-0","id":"lane-1"}`)],
    ["oversized", "A".repeat(PAGE_CURSOR_MAX_LENGTH + 1)],
  ];

  test.each(malformed)("rejects a malformed cursor: %s", (_label, cursor) => {
    expect(decodePageCursor("lanes", cursor)).toBeNull();
  });

  test("rejects a cursor that was truncated or extended", () => {
    const cursor = encodePageCursor("lanes", { ts: TS, id: "lane-1" });

    expect(decodePageCursor("lanes", cursor.slice(0, -1))).toBeNull();
    expect(decodePageCursor("lanes", cursor.slice(0, -4))).toBeNull();
    expect(decodePageCursor("lanes", cursor.slice(1))).toBeNull();
    expect(decodePageCursor("lanes", `${cursor}A`)).toBeNull();
    expect(decodePageCursor("lanes", `${cursor}${cursor}`)).toBeNull();
  });

  test("rejects a non-canonical encoding of an otherwise valid cursor", () => {
    // This payload's byte length leaves spare low bits in the final base64url
    // character; flipping them decodes to the same bytes and must be refused.
    const cursor = encodePageCursor("lanes", { ts: TS, id: "lane-1" });
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = cursor.at(-1) ?? "";
    const variants = Array.from({ length: alphabet.length }, (_unused, i) => alphabet.charAt(i))
      .filter((ch) => ch !== last)
      .map((ch) => `${cursor.slice(0, -1)}${ch}`)
      .filter(
        (candidate) =>
          Buffer.from(candidate, "base64url").equals(Buffer.from(cursor, "base64url")) &&
          candidate !== cursor,
      );

    expect(variants.length).toBeGreaterThan(0);
    for (const variant of variants) {
      expect(decodePageCursor("lanes", variant)).toBeNull();
    }
    expect(decodePageCursor("lanes", cursor)).not.toBeNull();
  });
});
