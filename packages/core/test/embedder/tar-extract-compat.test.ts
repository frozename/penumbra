import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import * as tar from "tar";

const requireFromCore = createRequire(new URL("../../package.json", import.meta.url));
const requireFromFastembed = createRequire(requireFromCore.resolve("fastembed/package.json"));

async function packageVersion(packageJsonPath: string): Promise<string> {
  const manifest = (await Bun.file(packageJsonPath).json()) as { version: string };
  return manifest.version;
}

function writeAsciiField(header: Uint8Array, offset: number, value: string): void {
  header.set(Buffer.from(value, "ascii"), offset);
}

function writeOctalField(header: Uint8Array, offset: number, width: number, value: number): void {
  writeAsciiField(header, offset, value.toString(8).padStart(width - 1, "0"));
}

function writeChecksum(header: Uint8Array): void {
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) {
    checksum += byte;
  }
  writeAsciiField(header, 148, checksum.toString(8).padStart(6, "0"));
  header[154] = 0;
  header[155] = 0x20;
}

function ustarArchive(name: string, contents: Uint8Array): Uint8Array {
  const header = new Uint8Array(512);
  writeAsciiField(header, 0, name);
  writeOctalField(header, 100, 8, 0o644);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, contents.byteLength);
  writeOctalField(header, 136, 12, 0);
  header[156] = "0".charCodeAt(0);
  writeAsciiField(header, 257, "ustar");
  writeAsciiField(header, 263, "00");
  writeAsciiField(header, 265, "penumbra");
  writeAsciiField(header, 297, "penumbra");
  writeChecksum(header);

  const contentBlocks = Math.ceil(contents.byteLength / 512);
  const archive = new Uint8Array(512 * (1 + contentBlocks + 2));
  archive.set(header, 0);
  archive.set(contents, 512);
  return archive;
}

function singleFileTarGz(name: string, contents: string): Uint8Array {
  return gzipSync(ustarArchive(name, Buffer.from(contents, "utf8")));
}

test("extracts a gzipped ustar archive with fastembed's resolved tar package", async () => {
  const coreTarVersion = await packageVersion(requireFromCore.resolve("tar/package.json"));
  const fastembedTarVersion = await packageVersion(
    requireFromFastembed.resolve("tar/package.json"),
  );
  expect(fastembedTarVersion).toBe(coreTarVersion);

  const root = await mkdtemp(path.join(tmpdir(), "penumbra-tar-extract-compat-"));
  const contents = "fastembed model tarball extraction regression fixture\n";
  try {
    const archivePath = path.join(root, "fixture.tar.gz");
    const extractDir = path.join(root, "extracted");
    await mkdir(extractDir, { recursive: true });
    await writeFile(archivePath, singleFileTarGz("fixture.txt", contents));

    await tar.x({ file: archivePath, cwd: extractDir });

    expect(await readFile(path.join(extractDir, "fixture.txt"), "utf8")).toBe(contents);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
