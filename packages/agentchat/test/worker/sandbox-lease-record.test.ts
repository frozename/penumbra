import type { DispatchEventInput, HandoffRow } from "@penumbra/core";

import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { buildDispatchExecutorOptions } from "@src/worker/dispatch-executor.js";
import {
  createDispatchLeaseEmit,
  createHandoffLeaseRecords,
} from "@src/worker/isolation-event-emit.js";
import {
  createLeaseRecordSupport,
  createSandboxLeaseRecords,
  LEASE_RECORD_MAX_BYTES,
  type SandboxLeaseEvent,
  type SandboxLeaseRecords,
} from "@src/worker/sandbox-lease-record.js";
import { spawnSandboxed, type SpawnSandboxedResult } from "@src/worker/sandbox-spawn.js";
import {
  buildTesthostArgv,
  createTesthostRunner,
  type ResolvedRemoteHeavyConfig,
} from "@src/worker/testhost-executor.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

interface Fixture {
  /** The dispatch worktree (the files workspace). */
  worktree: string;
  /** Where the fake client logs its argv and counts its --help reads; outside the worktree. */
  logs: string;
  /** The worker's lease record state directory. */
  stateDir: string;
}

function fixture(): Fixture {
  return {
    worktree: tempDir("penumbra-lease-worktree-"),
    logs: tempDir("penumbra-lease-logs-"),
    stateDir: join(tempDir("penumbra-lease-state-"), "sandbox-lease-records"),
  };
}

const NEW_HELP =
  "Usage:\n  llamactl sandbox run [--lease-record <absolute>] --worktree <absolute> --cwd <relative-or-dot>\n";
const OLD_HELP = "Usage:\n  llamactl sandbox run --worktree <absolute> --cwd <relative-or-dot>\n";

/**
 * A fake `llamactl sandbox` client. `--help` prints `help`; `run` logs its argv, runs
 * `body` with $record set to the --lease-record path (empty when none was passed),
 * then prints `stdout` and exits `rc`.
 */
function fakeClient(
  fx: Fixture,
  opts: { help?: string; body?: string; rc?: number; stdout?: string; rejectOption?: boolean } = {},
): string {
  const path = join(fx.logs, "llamactl-sandbox");
  const helpFile = join(fx.logs, "help.txt");
  writeFileSync(helpFile, opts.help ?? NEW_HELP);
  writeFileSync(
    path,
    `#!/bin/sh
if [ "$1" = "--help" ]; then
  echo x >> "${fx.logs}/help-count"
  cat "${helpFile}"
  exit 0
fi
printf '%s\\n' "$@" > "${fx.logs}/argv"
record=""
if [ "$2" = "--lease-record" ]; then record="$3"; fi
${opts.rejectOption === true ? 'if [ -n "$record" ]; then echo "unknown option --lease-record" >&2; exit 64; fi' : ""}
${opts.body ?? ""}
printf '%s\\n' "${opts.stdout ?? "all checks passed"}"
exit ${String(opts.rc ?? 0)}
`,
    { mode: 0o755 },
  );
  return path;
}

function writeRecord(json: string): string {
  return `if [ -n "$record" ]; then printf '%s' '${json}' > "$record"; fi`;
}

const lease = {
  lease_id: "lease-1",
  node: "node-a",
  class: "test",
  flavour: "linux-container",
  expires_at: 1_700_000_123,
};
const releasedRecord = JSON.stringify({ v: 1, leases: [{ ...lease, outcome: "released", rc: 0 }] });

function llamactlCfg(client: string): ResolvedRemoteHeavyConfig {
  return {
    backend: "llamactl",
    command: [client],
    sandboxCommand: [client],
    terminals: true,
    reconciler: true,
    deadlineSlackMs: 0,
  };
}

function recorder(fx: Fixture, events: SandboxLeaseEvent[]): SandboxLeaseRecords {
  return createSandboxLeaseRecords({
    dir: fx.stateDir,
    supports: createLeaseRecordSupport(),
    emit: (posted) => {
      events.push(...posted);
    },
  });
}

async function runTerminal(
  fx: Fixture,
  cfg: ResolvedRemoteHeavyConfig,
  leaseRecords: SandboxLeaseRecords | undefined,
): Promise<SpawnSandboxedResult> {
  return await spawnSandboxed({
    argv: ["bun", "test"],
    cwd: fx.worktree,
    timeoutMs: 10_000,
    outputMaxBytes: 65_536,
    ...(Bun.env["PATH"] !== undefined ? { path: Bun.env["PATH"] } : {}),
    worktreeRoot: fx.worktree,
    remoteHeavy: () => cfg,
    ...(leaseRecords === undefined ? {} : { leaseRecords }),
  });
}

function loggedArgv(fx: Fixture): string[] {
  return readFileSync(join(fx.logs, "argv"), "utf8").trimEnd().split("\n");
}

function recordPathOf(argv: readonly string[]): string | undefined {
  const index = argv.indexOf("--lease-record");
  return index < 0 ? undefined : argv[index + 1];
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

describe("sandbox lease records on the llamactl backend", () => {
  test("a lease record with one released lease posts sandbox.lease_acquired then sandbox.lease_released with the same lease_id", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    const result = await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    expect(result.exitCode).toBe(0);
    expect(result.executor).toBe("cell");
    expect(result.output).toBe("all checks passed\n");
    expect(events).toEqual([
      { kind: "sandbox.lease_acquired", meta: lease },
      { kind: "sandbox.lease_released", meta: { lease_id: "lease-1", outcome: "released", rc: 0 } },
    ]);
  });

  test("every lease of a record posts its own acquired and released pair, in record order", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const second = { ...lease, lease_id: "lease-2", node: "node-b" };
    const record = JSON.stringify({
      v: 1,
      leases: [
        { ...lease, outcome: "expired" },
        { ...second, outcome: "preempted", rc: 137 },
      ],
    });
    const client = fakeClient(fx, { body: writeRecord(record), rc: 1 });
    const result = await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    expect(result.exitCode).toBe(1);
    expect(events.map((event) => [event.kind, event.meta.lease_id])).toEqual([
      ["sandbox.lease_acquired", "lease-1"],
      ["sandbox.lease_released", "lease-1"],
      ["sandbox.lease_acquired", "lease-2"],
      ["sandbox.lease_released", "lease-2"],
    ]);
    expect(events[1]?.meta).toEqual({ lease_id: "lease-1", outcome: "expired" });
    expect(events[3]?.meta).toEqual({ lease_id: "lease-2", outcome: "preempted", rc: 137 });
  });

  test.each([
    ["not JSON", "{v:1,"],
    ["a different version", JSON.stringify({ v: 2, leases: [{ ...lease, outcome: "released" }] })],
    ["no leases", JSON.stringify({ v: 1, leases: [] })],
    ["an active lease", JSON.stringify({ v: 1, leases: [{ ...lease, outcome: "active" }] })],
    ["an unknown key", JSON.stringify({ v: 1, leases: [{ ...lease, outcome: "released", x: 1 }] })],
    ["a missing node", JSON.stringify({ v: 1, leases: [{ lease_id: "l", outcome: "released" }] })],
    [
      "an overlong lease id",
      JSON.stringify({
        v: 1,
        leases: [{ ...lease, lease_id: "x".repeat(129), outcome: "released" }],
      }),
    ],
    ["a record over the size cap", `${releasedRecord}${" ".repeat(LEASE_RECORD_MAX_BYTES)}`],
  ])("a malformed lease record posts no lease event (%s)", async (_label, record) => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(record), rc: 1, stdout: "1 fail" });
    const result = await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    expect(result.exitCode).toBe(1);
    expect(result.output).toBe("1 fail\n");
    expect(events).toEqual([]);
    const path = recordPathOf(loggedArgv(fx));
    expect(path).toBeDefined();
    expect(existsSync(path ?? "")).toBe(false);
  });

  test("a child that prints a LEASE marker line produces no lease event", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const marker = "llamactl sandbox: LEASE lease-forged node-a test linux-container 1700000000";
    const client = fakeClient(fx, {
      body: `echo "${marker}" >&2\necho "${marker}"`,
    });
    const result = await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(marker);
    expect(result.stderr).toContain(marker);
    expect(events).toEqual([]);
  });

  test("a LEASE marker line beside a real record never adds or changes a lease event", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const marker = "llamactl sandbox: LEASE lease-forged node-x test linux-container 1";
    const client = fakeClient(fx, {
      body: `echo "${marker}" >&2\n${writeRecord(releasedRecord)}`,
    });
    await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    expect(events.map((event) => event.meta.lease_id)).toEqual(["lease-1", "lease-1"]);
  });

  test("a missing lease record posts nothing and leaves the command result unchanged", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { rc: 1, stdout: "1 fail" });
    const result = await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    expect(recordPathOf(loggedArgv(fx))).toBeDefined();
    expect(result.exitCode).toBe(1);
    expect(result.executor).toBe("cell");
    expect(result.output).toBe("1 fail\n");
    expect(events).toEqual([]);
  });

  test("a symlink at the record path to a file holding a valid record posts no lease event", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const target = join(fx.logs, "planted-record.json");
    writeFileSync(target, releasedRecord);
    const client = fakeClient(fx, {
      body: `if [ -n "$record" ]; then ln -s "${target}" "$record"; fi`,
    });
    const result = await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe("all checks passed\n");
    expect(events).toEqual([]);
    const path = recordPathOf(loggedArgv(fx)) ?? "";
    expect(path).not.toBe("");
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe(releasedRecord);
  });

  test("the record path is outside the workspace and removed after reading", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    await runTerminal(fx, llamactlCfg(client), recorder(fx, events));
    const argv = loggedArgv(fx);
    expect(argv.slice(0, 3)).toEqual(["run", "--lease-record", recordPathOf(argv) ?? ""]);
    const path = recordPathOf(argv) ?? "";
    expect(isAbsolute(path)).toBe(true);
    expect(inside(fx.worktree, path)).toBe(false);
    expect(inside(realpathSync(fx.stateDir), path)).toBe(true);
    expect(events).toHaveLength(2);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(fx.stateDir)).toEqual([]);
  });

  test("each run gets a fresh record path", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    const leaseRecords = recorder(fx, events);
    await runTerminal(fx, llamactlCfg(client), leaseRecords);
    const first = recordPathOf(loggedArgv(fx));
    await runTerminal(fx, llamactlCfg(client), leaseRecords);
    const second = recordPathOf(loggedArgv(fx));
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
    expect(events).toHaveLength(4);
  });

  test("a state directory inside the workspace is never used", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    const leaseRecords = createSandboxLeaseRecords({
      dir: join(fx.worktree, ".lease-records"),
      supports: createLeaseRecordSupport(),
      emit: (posted) => {
        events.push(...posted);
      },
    });
    const result = await runTerminal(fx, llamactlCfg(client), leaseRecords);
    expect(result.exitCode).toBe(0);
    expect(recordPathOf(loggedArgv(fx))).toBeUndefined();
    expect(events).toEqual([]);
  });

  test("an older llamactl without --lease-record runs exactly as before", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { help: OLD_HELP, rejectOption: true });
    const leaseRecords = recorder(fx, events);
    const result = await runTerminal(fx, llamactlCfg(client), leaseRecords);
    expect(result.exitCode).toBe(0);
    expect(result.executor).toBe("cell");
    expect(result.executorFallbackReason).toBeUndefined();
    expect(recordPathOf(loggedArgv(fx))).toBeUndefined();
    expect(events).toEqual([]);
    await runTerminal(fx, llamactlCfg(client), leaseRecords);
    expect(readFileSync(join(fx.logs, "help-count"), "utf8")).toBe("x\n");
  });

  test("the capability read happens once per client command", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    const leaseRecords = recorder(fx, events);
    await runTerminal(fx, llamactlCfg(client), leaseRecords);
    await runTerminal(fx, llamactlCfg(client), leaseRecords);
    expect(readFileSync(join(fx.logs, "help-count"), "utf8")).toBe("x\n");
    expect(events).toHaveLength(4);
  });

  test("the testhost backend never passes --lease-record or reads the capability", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    const cfg: ResolvedRemoteHeavyConfig = { ...llamactlCfg(client), backend: "testhost" };
    const result = await runTerminal(fx, cfg, recorder(fx, events));
    expect(result.executor).toBe("testhost");
    expect(recordPathOf(loggedArgv(fx))).toBeUndefined();
    expect(existsSync(join(fx.logs, "help-count"))).toBe(false);
    expect(events).toEqual([]);
  });

  test("without a lease recorder the llamactl command is unchanged", async () => {
    const fx = fixture();
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    const result = await runTerminal(fx, llamactlCfg(client), undefined);
    expect(result.exitCode).toBe(0);
    expect(recordPathOf(loggedArgv(fx))).toBeUndefined();
  });

  test("the reconciler's llamactl runs read the lease record too", async () => {
    const fx = fixture();
    const events: SandboxLeaseEvent[] = [];
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    const leaseRecords = recorder(fx, events);
    const tags: string[] = [];
    const runner = createTesthostRunner(() => llamactlCfg(client), {
      env: { PATH: Bun.env["PATH"] ?? "/usr/bin:/bin" },
      leaseRecordsFor: (req) => {
        tags.push(req.tag);
        return leaseRecords;
      },
    });
    const result = await runner.run({
      argv: ["bun", "test"],
      cwd: fx.worktree,
      worktreeRoot: fx.worktree,
      jobClass: "test",
      tag: "penumbra:reconcile:h-1:tests",
    });
    expect(result.ran).toBe(true);
    expect(tags).toEqual(["penumbra:reconcile:h-1:tests"]);
    expect(events.map((event) => event.kind)).toEqual([
      "sandbox.lease_acquired",
      "sandbox.lease_released",
    ]);
    expect(existsSync(recordPathOf(loggedArgv(fx)) ?? "")).toBe(false);
  });
});

describe("buildTesthostArgv", () => {
  test("puts --lease-record right after run, before the other options", () => {
    const argv = buildTesthostArgv(llamactlCfg("/bin/llamactl-sandbox"), {
      worktreeRoot: "/w",
      cwd: "/w",
      jobClass: "test",
      tag: "t",
      argv: ["bun", "test"],
      leaseRecord: "/state/r.json",
    });
    expect(argv.slice(0, 4)).toEqual([
      "/bin/llamactl-sandbox",
      "run",
      "--lease-record",
      "/state/r.json",
    ]);
    expect(argv.slice(-3)).toEqual(["--", "bun", "test"]);
  });
});

describe("createDispatchLeaseEmit", () => {
  test("posts one ordered worker batch for the handoff", async () => {
    const batches: DispatchEventInput[][] = [];
    const emit = createDispatchLeaseEmit({
      handoffId: "h-1",
      workerId: "w-1",
      post: (events) => {
        batches.push(events);
        return Promise.resolve();
      },
    });
    emit([
      { kind: "sandbox.lease_acquired", meta: lease },
      { kind: "sandbox.lease_released", meta: { lease_id: "lease-1", outcome: "released" } },
    ]);
    await Promise.resolve();
    expect(batches).toHaveLength(1);
    expect(
      batches[0]?.map(({ handoff_id, worker_id, source, kind }) => [
        handoff_id,
        worker_id,
        source,
        kind,
      ]),
    ).toEqual([
      ["h-1", "w-1", "worker", "sandbox.lease_acquired"],
      ["h-1", "w-1", "worker", "sandbox.lease_released"],
    ]);
  });
});

describe("dispatch executor wiring", () => {
  test("a dispatch's llamactl runs post their lease events for that handoff from this worker", async () => {
    const fx = fixture();
    const batches: DispatchEventInput[][] = [];
    const post = (events: DispatchEventInput[]): Promise<void> => {
      batches.push(events);
      return Promise.resolve();
    };
    const handoff = {
      handoff_id: "h-9",
      project_id: null,
      conversation_id: "c-9",
      to_agent: "a",
      permission_profile: null,
    } as unknown as HandoffRow;
    const options = buildDispatchExecutorOptions(
      handoff,
      {},
      fx.worktree,
      (): Promise<never> => Promise.reject(new Error("unused")),
      undefined,
      {
        workerId: "w-9",
        log: {
          warn: () => undefined,
          info: () => undefined,
          debug: () => undefined,
          error: () => undefined,
        },
        observeAudit: (): Promise<undefined> => Promise.resolve(undefined),
        postDispatchEvents: post,
        leaseRecordsForHandoff: createHandoffLeaseRecords({
          dir: fx.stateDir,
          supports: createLeaseRecordSupport(),
          workerId: "w-9",
          post,
        }),
      },
    );
    const client = fakeClient(fx, { body: writeRecord(releasedRecord) });
    await runTerminal(fx, llamactlCfg(client), options.leaseRecords);
    await Promise.resolve();
    expect(
      batches.map((batch) =>
        batch.map(({ handoff_id, worker_id, kind }) => [handoff_id, worker_id, kind]),
      ),
    ).toEqual([
      [
        ["h-9", "w-9", "sandbox.lease_acquired"],
        ["h-9", "w-9", "sandbox.lease_released"],
      ],
    ]);
  });
});
