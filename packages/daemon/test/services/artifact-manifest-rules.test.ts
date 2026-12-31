import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import {
  EMPTY_EXPORT_SET,
  entrySource,
  type ExportSet,
  manifestDigest,
  mediaTypeFor,
} from "@src/services/artifact-manifest/rules.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("mediaTypeFor", () => {
  test("maps known extensions case-insensitively to a lower-case type without parameters", () => {
    expect(mediaTypeFor("outputs/table.csv")).toBe("text/csv");
    expect(mediaTypeFor("README.MD")).toBe("text/markdown");
    expect(mediaTypeFor("a/b/data.JSON")).toBe("application/json");
    expect(mediaTypeFor("notes.txt")).toBe("text/plain");
    expect(mediaTypeFor("chart.png")).toBe("image/png");
    expect(mediaTypeFor("report.pdf")).toBe("application/pdf");
  });

  test("falls back to application/octet-stream for unknown, missing and dotfile extensions", () => {
    for (const path of ["bin/tool", "archive.weird", ".env", "dir.d/file", "trailing."]) {
      expect({ path, type: mediaTypeFor(path) }).toEqual({
        path,
        type: "application/octet-stream",
      });
    }
  });
});

describe("entrySource", () => {
  const exported: ExportSet = new Map([["outputs/table.csv", { sha256: SHA_A, size: 10 }]]);

  test("every entry is a workspace entry while the export set is empty", () => {
    expect(EMPTY_EXPORT_SET.size).toBe(0);
    expect(
      entrySource(
        { path: "outputs/table.csv", sha256: SHA_A, bytes: 10, regular: true },
        EMPTY_EXPORT_SET,
      ),
    ).toBe("workspace");
  });

  test("a regular file whose path, bytes and size match the export set is cell_export", () => {
    expect(
      entrySource({ path: "outputs/table.csv", sha256: SHA_A, bytes: 10, regular: true }, exported),
    ).toBe("cell_export");
  });

  test("an overwritten or rewritten file is a workspace entry", () => {
    expect(
      entrySource({ path: "outputs/table.csv", sha256: SHA_B, bytes: 10, regular: true }, exported),
    ).toBe("workspace");
    expect(
      entrySource({ path: "outputs/table.csv", sha256: SHA_A, bytes: 11, regular: true }, exported),
    ).toBe("workspace");
  });

  test("a path replaced by a link is never cell_export", () => {
    expect(
      entrySource(
        { path: "outputs/table.csv", sha256: SHA_A, bytes: 10, regular: false },
        exported,
      ),
    ).toBe("workspace");
  });

  test("a path outside the export set is a workspace entry", () => {
    expect(
      entrySource({ path: "outputs/other.csv", sha256: SHA_A, bytes: 10, regular: true }, exported),
    ).toBe("workspace");
  });
});

describe("manifestDigest", () => {
  test("is the SHA-256 of the RFC 8785 serialisation of the entries", () => {
    const entries = [
      {
        source: "workspace" as const,
        path: "outputs/résumé.md",
        kind: "file" as const,
        bytes: 3,
        sha256: SHA_A,
        media_type: "text/markdown",
        declared_type: null,
        title: 'Té "q"',
        produced_by_step: null,
      },
    ];
    const jcs =
      '[{"bytes":3,"declared_type":null,"kind":"file","media_type":"text/markdown",' +
      '"path":"outputs/résumé.md","produced_by_step":null,' +
      `"sha256":"${SHA_A}","source":"workspace","title":"Té \\"q\\""}]`;
    const expected = createHash("sha256").update(Buffer.from(jcs, "utf8")).digest("hex");
    expect(manifestDigest(entries)).toBe(`sha256:${expected}`);
  });

  test("an empty list digests the two bytes []", () => {
    const expected = createHash("sha256").update("[]").digest("hex");
    expect(manifestDigest([])).toBe(`sha256:${expected}`);
  });
});
