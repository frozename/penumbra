import { describe, expect, test } from "bun:test";

import { classifyBranchLandStatus, isAncestorOf } from "@src/worktree/branch-land-probe.js";
import type { WorktreeCommandRunner } from "@src/worktree/manager.js";

// Round 5 review fix D2: the branch-land probes accept an optional timeout
// (the GC teardown path passes the 60s probe bound); a probe killed by its
// timeout classifies as "unlanded" so the caller preserves the branch, while
// an unbounded probe keeps the generic "error" classification.

const REPO_DIR = "/tmp/repo";
const CANDIDATE = "cand";
const BASE = "main";

function killedError(): Error {
  return Object.assign(new Error("CommandTimedOut"), {
    killed: true,
    code: null,
    signal: "SIGTERM",
  });
}

interface RecordedCall {
  args: string[];
  timeout: number | undefined;
}

function recordingRunner(
  calls: RecordedCall[],
  respond: (args: string[]) => Promise<{ stdout: string; stderr: string }>,
): WorktreeCommandRunner {
  return (cmd, args, opts) => {
    void cmd;
    calls.push({ args, timeout: opts?.timeout });
    return respond(args);
  };
}

describe("classifyBranchLandStatus timeout plumbing", () => {
  test("the timeout reaches every git probe when one is given", async () => {
    const calls: RecordedCall[] = [];
    const runner = recordingRunner(calls, (args) => {
      if (args.includes("--is-ancestor"))
        return Promise.reject(Object.assign(new Error("no"), { code: 1 }));
      return Promise.resolve({ stdout: "", stderr: "" });
    });

    const status = await classifyBranchLandStatus(runner, REPO_DIR, CANDIDATE, BASE, 50_000);

    expect(status).toBe("landed");
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every((call) => call.timeout === 50_000)).toBe(true);
  });

  test("without a timeout the probes stay unbounded", async () => {
    const calls: RecordedCall[] = [];
    const runner = recordingRunner(calls, (args) => {
      if (args.includes("--is-ancestor"))
        return Promise.reject(Object.assign(new Error("no"), { code: 1 }));
      return Promise.resolve({ stdout: "", stderr: "" });
    });

    const status = await classifyBranchLandStatus(runner, REPO_DIR, CANDIDATE, BASE);

    expect(status).toBe("landed");
    expect(calls.every((call) => call.timeout === undefined)).toBe(true);
  });

  test("a probe killed by its timeout classifies as unlanded", async () => {
    const runner: WorktreeCommandRunner = () => Promise.reject(killedError());

    const status = await classifyBranchLandStatus(runner, REPO_DIR, CANDIDATE, BASE, 50_000);

    expect(status).toBe("unlanded");
  });

  test("a killed probe without a timeout still classifies as error", async () => {
    const runner: WorktreeCommandRunner = () => Promise.reject(killedError());

    const status = await classifyBranchLandStatus(runner, REPO_DIR, CANDIDATE, BASE);

    expect(status).toBe("error");
  });

  test("isAncestorOf rethrows a timeout kill verbatim so callers can detect it", async () => {
    const err = killedError();
    const runner: WorktreeCommandRunner = (_cmd, _args, opts) => {
      expect(opts?.timeout).toBe(50_000);
      return Promise.reject(err);
    };

    let caught: unknown;
    try {
      await isAncestorOf(runner, REPO_DIR, CANDIDATE, BASE, 50_000);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(err);
  });
});
