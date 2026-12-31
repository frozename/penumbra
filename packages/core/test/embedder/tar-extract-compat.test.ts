import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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

function ustarHeader(name: string, size: number): Uint8Array {
  const header = new Uint8Array(512);
  writeAsciiField(header, 0, name);
  writeOctalField(header, 100, 8, 0o644);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, 0);
  header[156] = "0".charCodeAt(0);
  writeAsciiField(header, 257, "ustar");
  writeAsciiField(header, 263, "00");
  writeAsciiField(header, 265, "penumbra");
  writeAsciiField(header, 297, "penumbra");
  writeChecksum(header);
  return header;
}

function ustarArchive(
  files: readonly (readonly [name: string, contents: Uint8Array])[],
): Uint8Array {
  const blocks = files.reduce(
    (total, [, contents]) => total + 1 + Math.ceil(contents.byteLength / 512),
    2,
  );
  const archive = new Uint8Array(512 * blocks);
  let offset = 0;
  for (const [name, contents] of files) {
    archive.set(ustarHeader(name, contents.byteLength), offset);
    archive.set(contents, offset + 512);
    offset += 512 * (1 + Math.ceil(contents.byteLength / 512));
  }
  return archive;
}

function tarGz(files: Readonly<Record<string, string>>): Uint8Array {
  return gzipSync(
    ustarArchive(Object.entries(files).map(([name, text]) => [name, Buffer.from(text, "utf8")])),
  );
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
    await writeFile(archivePath, tarGz({ "fixture.txt": contents }));

    await tar.x({ file: archivePath, cwd: extractDir });

    expect(await readFile(path.join(extractDir, "fixture.txt"), "utf8")).toBe(contents);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

// onnxruntime-node's postinstall downloads its CUDA EP binaries on Linux x64 and
// extracts them with the tar the root override resolves; a failing postinstall
// fails `bun install`. This runs a copy of that script against a local archive.
test("installs onnxruntime-node's CUDA EP binaries with its resolved tar package", async () => {
  const ortManifest = requireFromFastembed.resolve("onnxruntime-node/package.json");
  const ortTarManifest = createRequire(ortManifest).resolve("tar/package.json");
  expect(await packageVersion(ortTarManifest)).toBe(
    await packageVersion(requireFromCore.resolve("tar/package.json")),
  );

  const root = await mkdtemp(path.join(tmpdir(), "penumbra-ort-install-compat-"));
  const ortVersion = await packageVersion(ortManifest);
  const cudaProvider = "cuda execution provider fixture\n";
  const runtime = "onnxruntime runtime fixture\n";
  try {
    const ortCopy = path.join(root, "onnxruntime-node");
    const binDir = path.join(ortCopy, "bin", "napi-v3", "linux", "x64");
    const installScript = path.join(ortCopy, "script", "install.js");
    await mkdir(binDir, { recursive: true });
    await mkdir(path.dirname(installScript), { recursive: true });
    await mkdir(path.join(ortCopy, "node_modules", "global-agent"), { recursive: true });
    await copyFile(path.join(path.dirname(ortManifest), "script", "install.js"), installScript);
    await writeFile(path.join(ortCopy, "package.json"), JSON.stringify({ version: ortVersion }));
    await writeFile(
      path.join(ortCopy, "node_modules", "global-agent", "index.js"),
      "exports.bootstrap = () => {};\n",
    );
    await symlink(path.dirname(ortTarManifest), path.join(ortCopy, "node_modules", "tar"), "dir");

    const prefix = `onnxruntime-linux-x64-gpu-${ortVersion}`;
    const archivePath = path.join(root, "cuda.tgz");
    await writeFile(
      archivePath,
      tarGz({
        [`${prefix}/include/onnxruntime_c_api.h`]: "not extracted\n",
        [`${prefix}/lib/libonnxruntime_providers_cuda.so`]: cudaProvider,
        [`${prefix}/lib/libonnxruntime.so.${ortVersion}`]: runtime,
      }),
    );
    const preload = path.join(root, "serve-archive.cjs");
    await writeFile(
      preload,
      `const fs = require("node:fs");
const https = require("node:https");
const { Readable } = require("node:stream");
https.get = (_url, callback) => {
  const response = Readable.from([fs.readFileSync(${JSON.stringify(archivePath)})]);
  response.statusCode = 200;
  response.headers = { "content-type": "application/octet-stream" };
  queueMicrotask(() => callback(response));
};\n`,
    );

    const child = Bun.spawn([process.execPath, "--preload", preload, installScript], {
      cwd: root,
      env: { ...process.env, ONNXRUNTIME_NODE_INSTALL_CUDA: "v12" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain('Finished extracting "libonnxruntime_providers_cuda.so".');
    expect(await readFile(path.join(binDir, "libonnxruntime_providers_cuda.so"), "utf8")).toBe(
      cudaProvider,
    );
    expect(await readFile(path.join(binDir, `libonnxruntime.so.${ortVersion}`), "utf8")).toBe(
      runtime,
    );
    expect(await Bun.file(path.join(binDir, "onnxruntime_c_api.h")).exists()).toBe(false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}, 30_000);
