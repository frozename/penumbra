import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { EMPTY_EXPORT_SET } from "@src/services/artifact-manifest/rules.js";
import {
  collectManifestFiles,
  DEFAULT_SCAN_LIMITS,
  type ManifestFiles,
  SCAN_CHUNK_BYTES,
} from "@src/services/artifact-manifest/scan.js";

let base: string;
let root: string;
let outside: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "artifact-manifest-scan-")));
  root = join(base, "workspace");
  outside = join(base, "outside");
  mkdirSync(join(root, "outputs"), { recursive: true });
  mkdirSync(outside, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function sha(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

async function collect(paths: string[], limits = DEFAULT_SCAN_LIMITS): Promise<ManifestFiles> {
  return await collectManifestFiles(root, paths, EMPTY_EXPORT_SET, limits);
}

describe("collectManifestFiles", () => {
  test("lists a regular file with its bytes, digest and media type, and nothing declared", async () => {
    writeFileSync(join(root, "outputs/table.csv"), "a,b\n1,2\n");
    const result = await collect(["outputs/table.csv"]);
    expect(result).toEqual({
      entries: [
        {
          path: "outputs/table.csv",
          kind: "file",
          bytes: 8,
          sha256: sha("a,b\n1,2\n"),
          media_type: "text/csv",
          declared_type: null,
          produced_by_step: null,
          source: "workspace",
        },
      ],
      excluded: [],
      truncated: false,
    });
  });

  test("excludes a symlink, even one that points inside the workspace", async () => {
    writeFileSync(join(root, "outputs/real.txt"), "real\n");
    symlinkSync(join(root, "outputs/real.txt"), join(root, "outputs/inside-link.txt"));
    writeFileSync(join(outside, "secret.txt"), "outside\n");
    symlinkSync(join(outside, "secret.txt"), join(root, "outputs/outside-link.txt"));
    const result = await collect(["outputs/inside-link.txt", "outputs/outside-link.txt"]);
    expect(result.entries).toEqual([]);
    expect(result.excluded).toEqual([
      { path: "outputs/inside-link.txt", reason: "symlink" },
      { path: "outputs/outside-link.txt", reason: "symlink" },
    ]);
  });

  test("a file reached through a linked directory is outside_workspace or symlink", async () => {
    writeFileSync(join(outside, "data.csv"), "x\n");
    symlinkSync(outside, join(root, "escape"));
    mkdirSync(join(root, "real"));
    writeFileSync(join(root, "real/data.csv"), "y\n");
    symlinkSync(join(root, "real"), join(root, "alias"));
    const result = await collect(["alias/data.csv", "escape/data.csv"]);
    expect(result.entries).toEqual([]);
    expect(result.excluded).toEqual([
      { path: "alias/data.csv", reason: "symlink" },
      { path: "escape/data.csv", reason: "outside_workspace" },
    ]);
  });

  test("excludes a file over the size cap as too_large", async () => {
    writeFileSync(join(root, "outputs/big.bin"), Buffer.alloc(33));
    writeFileSync(join(root, "outputs/small.bin"), Buffer.alloc(32));
    const result = await collect(["outputs/big.bin", "outputs/small.bin"], {
      ...DEFAULT_SCAN_LIMITS,
      maxFileBytes: 32,
    });
    expect(result.entries.map((e) => e.path)).toEqual(["outputs/small.bin"]);
    expect(result.excluded).toEqual([{ path: "outputs/big.bin", reason: "too_large" }]);
  });

  test("excludes a file holding credential material as credential_content", async () => {
    writeFileSync(
      join(root, "outputs/key.txt"),
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
    );
    writeFileSync(join(root, "outputs/notes.md"), "a password is mentioned here, no secret\n");
    const result = await collect(["outputs/key.txt", "outputs/notes.md"]);
    expect(result.entries.map((e) => e.path)).toEqual(["outputs/notes.md"]);
    expect(result.excluded).toEqual([{ path: "outputs/key.txt", reason: "credential_content" }]);
  });

  test("excludes a file the sensitive-path rule flags even with no secret shape in it", async () => {
    writeFileSync(join(root, ".env"), "DB_PASSWORD=hunter2\n");
    writeFileSync(join(root, "outputs/.npmrc"), "_password=hunter2\n");
    writeFileSync(join(root, "outputs/summary.md"), "DB_PASSWORD=hunter2\n");
    const result = await collect([".env", "outputs/.npmrc", "outputs/summary.md"]);
    expect(result.entries.map((e) => e.path)).toEqual(["outputs/summary.md"]);
    expect(result.excluded).toEqual([
      { path: ".env", reason: "credential_content" },
      { path: "outputs/.npmrc", reason: "credential_content" },
    ]);
  });

  test("excludes a hard-linked file as outside_workspace", async () => {
    writeFileSync(join(outside, "shared.csv"), "x\n");
    linkSync(join(outside, "shared.csv"), join(root, "outputs/shared.csv"));
    writeFileSync(join(root, "outputs/own.csv"), "y\n");
    const result = await collect(["outputs/own.csv", "outputs/shared.csv"]);
    expect(result.entries.map((e) => e.path)).toEqual(["outputs/own.csv"]);
    expect(result.excluded).toEqual([{ path: "outputs/shared.csv", reason: "outside_workspace" }]);
  });

  test("finds a token that straddles two read chunks", async () => {
    const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2";
    const body = Buffer.concat([
      Buffer.alloc(SCAN_CHUNK_BYTES - 6, "x"),
      Buffer.from(` ${token} `),
      Buffer.alloc(100, "y"),
    ]);
    writeFileSync(join(root, "outputs/log.txt"), body);
    const result = await collect(["outputs/log.txt"]);
    expect(result.excluded).toEqual([{ path: "outputs/log.txt", reason: "credential_content" }]);
  });

  test("a path with '..', a backslash or a control character never appears", async () => {
    writeFileSync(join(root, "ok.txt"), "ok\n");
    writeFileSync(join(root, "back\\slash.txt"), "b\n");
    writeFileSync(join(root, "ctl\u0001.txt"), "c\n");
    writeFileSync(join(outside, "up.txt"), "u\n");
    const result = await collect([
      "../outside/up.txt",
      "back\\slash.txt",
      "ctl\u0001.txt",
      "outputs/../ok.txt",
      "/etc/hosts",
      "ok.txt",
    ]);
    const named = [...result.entries.map((e) => e.path), ...result.excluded.map((e) => e.path)];
    expect(named).toEqual(["ok.txt"]);
  });

  test("skips a path that is missing or is not a regular file", async () => {
    mkdirSync(join(root, "dir"));
    const result = await collect(["gone.txt", "dir"]);
    expect(result).toEqual({ entries: [], excluded: [], truncated: false });
  });

  test("lists entries in path order and truncates past the entry cap", async () => {
    for (const name of ["c.txt", "a.txt", "b.txt"]) writeFileSync(join(root, name), name);
    const result = await collect(["c.txt", "a.txt", "b.txt"], {
      ...DEFAULT_SCAN_LIMITS,
      maxEntries: 2,
    });
    expect(result.entries.map((e) => e.path)).toEqual(["a.txt", "b.txt"]);
    expect(result.truncated).toBe(true);
  });

  test("bounds the excluded list and marks the manifest truncated past it", async () => {
    for (const name of ["l1", "l2", "l3"]) symlinkSync(join(root, "ok"), join(root, name));
    const result = await collect(["l1", "l2", "l3"], { ...DEFAULT_SCAN_LIMITS, maxExcluded: 2 });
    expect(result.excluded.map((e) => e.path)).toEqual(["l1", "l2"]);
    expect(result.truncated).toBe(true);
  });

  test("the default limits are 256 entries, 256 exclusions and 64 MiB per file", () => {
    expect(DEFAULT_SCAN_LIMITS).toEqual({
      maxEntries: 256,
      maxExcluded: 256,
      maxFileBytes: 64 * 1024 * 1024,
    });
  });
});
