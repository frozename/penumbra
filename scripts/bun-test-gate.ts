#!/usr/bin/env bun
/**
 * CI test gate that tolerates a known, version-independent Bun NAPI-teardown
 * panic without masking real failures.
 *
 * `bun test` can trap (shell exit 133) or abort (Bun 1.4.3 on macOS, shell exit
 * 134) with "A C++ exception occurred" AFTER printing a clean summary, via
 * oven-sh/bun PR #32569: libc exit() from Bun's Global.exit runs
 * onnxruntime-node's global destructor, which throws into Bun's std::terminate
 * handler. This is not bun #30431, which was fixed by #30291 and covered a
 * different source of the same message; there is no Bun version floor.
 *
 * This wrapper runs `bun test`, streams its output, and gates on the REPORTED
 * failure/error counts instead of the raw exit code. It exits 0 only when the run
 * reached its summary with 0 failures AND 0 errors AND the non-zero exit is the
 * known teardown panic. A real test failure (fail > 0), a load error (error > 0),
 * or any crash BEFORE the summary (no "Ran N tests" line) still fails the gate.
 *
 * Keep the child process asynchronous and stream both outputs. Node's spawnSync
 * default pipe buffer is 1 MiB per stream; large Bun shards can exceed that
 * before reaching the final summary, causing the gate itself to terminate the
 * child with ENOBUFS and then parse truncated output. Relay raw chunks
 * unchanged, and decode only the accumulated parser text.
 *
 * The child writes to unlinked temporary files that the gate tails, not to
 * pipes. `bun test` sets O_NONBLOCK on dups of its stdout/stderr, which flips
 * the shared pipe for its native reporter too; that reporter drops the final
 * summary after a few EAGAINs and still exits 0, so a gate that drained a full
 * pipe too slowly turned a passing shard red with no "Ran N tests" line. A
 * regular-file write never returns EAGAIN, so relay speed cannot lose output.
 */
import type { Writable } from "node:stream";

import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";

import {
  type BunTestReport,
  isKnownBunTeardownPanicPass,
  parseBunTestReport,
} from "../packages/agentchat/src/worker/bun-test-output.js";
import { AGY_SENTINEL } from "./check-ci.js";

const POLL_MS = 50;

interface Capture {
  childFd: number;
  readFd: number;
}

// Unlinked once open: the fds keep both files alive, and nothing is left behind
// however the gate exits.
const captureDir = mkdtempSync(join(tmpdir(), "bun-test-gate-"));
function openCapture(name: string): Capture {
  const path = join(captureDir, name);
  return { childFd: openSync(path, "w"), readFd: openSync(path, "r") };
}
const stdoutCapture = openCapture("stdout");
const stderrCapture = openCapture("stderr");
rmSync(captureDir, { force: true, recursive: true });

// Always exclude stale compiled test shadows in dist/ — the package tsconfigs are
// noEmit, so any packages/*/dist/test/*.test.js are leftover artifacts that bun
// would otherwise glob (failing on relative imports and inflating the count).
// bun accepts multiple --path-ignore-patterns flags, so caller-supplied patterns still apply.
// The gate is the CI-parity shard runner (check.yml, check:ci). CI runners
// have no agy binary, so the agy-acp-shim "requires local agy binary" tests
// skip there by detection. Apply the same AGY_SENTINEL check-ci.ts uses so a
// host gate run cannot execute those live-LLM tests just because an agy (or a
// quota-exhausted one) is on PATH. A direct AGY_BINARY still wins.
const child = spawn(
  "bun",
  ["test", "--path-ignore-patterns=**/dist/**", ...process.argv.slice(2)],
  {
    stdio: ["inherit", stdoutCapture.childFd, stderrCapture.childFd],
    env: { ...process.env, AGY_BINARY: process.env["AGY_BINARY"] ?? AGY_SENTINEL },
  },
);
closeSync(stdoutCapture.childFd);
closeSync(stderrCapture.childFd);

let childRunning = true;

function writeChunk(stream: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function tailAndForward(capture: Capture, target: Writable): Promise<string> {
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(64 * 1024);
  let output = "";
  let finalPass = false;

  while (!finalPass) {
    // Sampled before reading: once the child is gone, this pass reaches the end
    // of everything it wrote.
    finalPass = !childRunning;
    let bytesRead = readSync(capture.readFd, buffer, 0, buffer.length, null);
    while (bytesRead > 0) {
      const chunk = Buffer.from(buffer.subarray(0, bytesRead));
      output += decoder.write(chunk);
      await writeChunk(target, chunk);
      bytesRead = readSync(capture.readFd, buffer, 0, buffer.length, null);
    }
    if (!finalPass) await sleep(POLL_MS);
  }

  closeSync(capture.readFd);
  output += decoder.end();
  return output;
}

async function waitForChild(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", (error) => {
        reject(error);
      });
      child.once("close", (code, signal) => {
        resolve({ code, signal });
      });
    });
  } finally {
    childRunning = false;
  }
}

function shellExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  if (signal === "SIGTRAP") return 133;
  if (signal === "SIGABRT") return 134;
  return 1;
}

function isPassingTeardown(code: number, report: BunTestReport): boolean {
  if ((code !== 133 && code !== 134) || !isKnownBunTeardownPanicPass(report)) return false;
  const summary = /^Ran \d+ tests?\b/m.exec(report.output);
  const panic = /^panic(?:\(main thread\))?: A C\+\+ exception occurred\b/m.exec(report.output);
  return summary !== null && panic !== null && panic.index > summary.index;
}

const [stdout, stderr, result] = await Promise.all([
  tailAndForward(stdoutCapture, process.stdout),
  tailAndForward(stderrCapture, process.stderr),
  waitForChild(),
]);

const code = shellExitCode(result.code, result.signal);
const report = parseBunTestReport(stdout + stderr);
const signalText = result.signal ? ` signal=${result.signal}` : "";
const failureLine = `bun-test-gate: failing (exit ${String(code)}${signalText}; fails=${String(report.fails)} errors=${String(report.errors)} reachedSummary=${String(report.reachedSummary)} knownPanic=${String(report.knownPanic)}).`;

if (result.code === 0) {
  if (report.reachedSummary) {
    process.exitCode = 0;
  } else {
    console.error(failureLine);
    process.exitCode = 1;
  }
} else if (isPassingTeardown(code, report)) {
  console.error(
    `::warning:: bun test exited ${String(code)} via the known NAPI-teardown panic, but reported 0 failures / 0 errors across all suites — treating as pass. See scripts/bun-test-gate.ts.`,
  );
  process.exitCode = 0;
} else {
  console.error(failureLine);
  process.exitCode = code;
}
