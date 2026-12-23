import type { WriteShadowPairInput } from "@penumbra/core/db/shadow-pairs";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ReconcilerShardPilot,
  type ReconcilerShardPilotDeps,
  type ShardPilotBeginInput,
  type ShardPilotSettleInput,
} from "@src/worker/reconciler-shard-pilot.js";
import {
  pilotEnabledFor,
  type ResolvedShardPilotConfig,
  resolveShardPilotConfig,
} from "@src/worker/shard-pilot-config.js";
import type { ShardPilotRecord } from "@src/worker/shard-pilot-evidence.js";
import type { SlotProbeResult } from "@src/worker/shard-pilot-io.js";
import type { RemoteHeavyRunRequest, RemoteHeavyRunResult } from "@src/worker/testhost-executor.js";

const quietLog = { info: (): void => undefined, warn: (): void => undefined };

function config(overrides: Partial<ResolvedShardPilotConfig> = {}): ResolvedShardPilotConfig {
  return {
    remote: {
      backend: "testhost",
      command: ["testhost-run-fake"],
      terminals: true,
      reconciler: true,
      deadlineSlackMs: 420_000,
    },
    projects: ["alpha"],
    lanes: 3,
    reserveSlots: 0,
    cwdMode: "root",
    host: "macbook",
    requireOs: "darwin",
    slotLockDir: "/locks",
    timingsPath: null,
    timingsMaxAgeMs: 1_000_000,
    fallbackFileMs: 1000,
    outputMaxBytes: 1024 * 1024,
    slotProbeTimeoutMs: 1000,
    ...overrides,
  };
}

function bunPass(names: string[]): string {
  return `${names.map((n) => `(pass) ${n} [1.00ms]`).join("\n")}\n\n ${String(names.length)} pass\n 0 fail\n 0 error\nRan ${String(names.length)} tests across 1 files. [5.00ms]\n`;
}

function nameFor(file: string): string {
  return `${file} works`;
}

function passResult(req: RemoteHeavyRunRequest): RemoteHeavyRunResult {
  const files = req.argv.slice(2).map((f) => f.replace(/^\.\//, ""));
  const out = `${files.map((f) => `(pass) ${nameFor(f)} [1.00ms]`).join("\n")}\n\n ${String(files.length)} pass\n 0 fail\n 0 error\nRan ${String(files.length)} tests across ${String(files.length)} files. [5.00ms]\n`;
  return {
    ran: true,
    exitCode: 0,
    stdout: out,
    stderr: "",
    timedOut: false,
    durationMs: 5,
    firstOutputAtMs: Date.now(),
  };
}

function hangUntilAbort(
  req: RemoteHeavyRunRequest,
  aborts: number[],
): Promise<RemoteHeavyRunResult> {
  return new Promise((resolve) => {
    const finish = (): void => {
      aborts.push(Date.now());
      resolve({
        ran: true,
        exitCode: 130,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: 1,
        firstOutputAtMs: null,
      });
    };
    if (req.signal?.aborted === true) finish();
    else req.signal?.addEventListener("abort", finish, { once: true });
  });
}

interface Harness {
  pilot: ReconcilerShardPilot;
  requests: RemoteHeavyRunRequest[];
  records: ShardPilotRecord[];
  pairs: WriteShadowPairInput[];
  probes: number;
}

function harness(
  opts: {
    cfg?: ResolvedShardPilotConfig | null;
    files?: string[];
    run?: (req: RemoteHeavyRunRequest) => Promise<RemoteHeavyRunResult>;
    probe?: () => Promise<SlotProbeResult>;
    digests?: string[];
    sources?: Record<string, string>;
    /** null leaves the dependency unset so the real timings file loader runs. */
    readTimings?: ReconcilerShardPilotDeps["readTimings"] | null;
  } = {},
): Harness {
  const h: Harness = {
    pilot: undefined as unknown as ReconcilerShardPilot,
    requests: [],
    records: [],
    pairs: [],
    probes: 0,
  };
  const digests = [...(opts.digests ?? [])];
  const deps: ReconcilerShardPilotDeps = {
    config: () => (opts.cfg === undefined ? config() : opts.cfg),
    runner: {
      run: (req) => {
        h.requests.push(req);
        return (opts.run ?? ((r): Promise<RemoteHeavyRunResult> => Promise.resolve(passResult(r))))(
          req,
        );
      },
    },
    slotProbe: () => {
      h.probes++;
      return (
        opts.probe ??
        ((): Promise<SlotProbeResult> => Promise.resolve({ admitted: 3, busy: 0, down: false }))
      )();
    },
    listTestFiles: () =>
      Promise.resolve([...(opts.files ?? ["t/a.test.ts", "t/b.test.ts", "t/c.test.ts"])]),
    fingerprint: () =>
      Promise.resolve({
        digest: digests.length > 1 ? (digests.shift() ?? "d") : (digests[0] ?? "d"),
      }),
    readText: (path) => {
      const key = Object.keys(opts.sources ?? {}).find((k) => path.endsWith(`/${k}`));
      return Promise.resolve(key === undefined ? null : (opts.sources?.[key] ?? null));
    },
    ...(opts.readTimings === null
      ? {}
      : {
          readTimings:
            opts.readTimings ??
            ((): ReturnType<NonNullable<ReconcilerShardPilotDeps["readTimings"]>> =>
              Promise.resolve({ status: "loaded", timingsMs: {} })),
        }),
    recordPair: (pair) => {
      h.pairs.push(pair);
      return Promise.resolve();
    },
    emit: (record) => {
      h.records.push(record);
      return Promise.resolve();
    },
    log: quietLog,
  };
  h.pilot = new ReconcilerShardPilot(deps);
  return h;
}

function beginInput(overrides: Partial<ShardPilotBeginInput> = {}): ShardPilotBeginInput {
  return {
    handoffId: "h1",
    projectId: "alpha",
    worktreeRoot: "/wt",
    testPaths: ["t/"],
    scope: "scoped",
    deadlineMs: 300_000,
    ...overrides,
  };
}

function settleInput(
  files: string[] = ["t/a.test.ts", "t/b.test.ts", "t/c.test.ts"],
): ShardPilotSettleInput {
  return {
    outcome: {
      timedOut: false,
      envFailure: false,
      resourceKilled: false,
      passed: true,
      exitCode: 0,
      stdout: bunPass(files.map(nameFor)).replace(
        "across 1 files",
        `across ${String(files.length)} files`,
      ),
      stderr: "",
    },
    result: null,
    baseline: () => Promise.resolve(null),
  };
}

async function settled(h: Harness, count = 1): Promise<ShardPilotRecord> {
  while (h.records.length < count) await Bun.sleep(5);
  await h.pilot.close();
  const record = h.records.at(-1);
  if (record === undefined) throw new Error("no pilot record emitted");
  return record;
}

describe("resolveShardPilotConfig", () => {
  const remote = { enabled: true, command: ["testhost-run-fake"] };
  test("absent or disabled blocks are inactive", () => {
    expect(resolveShardPilotConfig({ remote })).toBeNull();
    expect(
      resolveShardPilotConfig({ remote: { ...remote, shard_pilot: { enabled: false } } }),
    ).toBeNull();
    expect(resolveShardPilotConfig(undefined)).toBeNull();
  });

  test("the llamactl backend, a disabled reconciler or disabled remote are inactive", () => {
    const shard_pilot = { enabled: true, projects: ["alpha"] };
    expect(
      resolveShardPilotConfig({
        remote: { enabled: true, backend: "llamactl", sandbox_command: ["cell"], shard_pilot },
      }),
    ).toBeNull();
    expect(
      resolveShardPilotConfig({ remote: { ...remote, reconciler: false, shard_pilot } }),
    ).toBeNull();
    expect(
      resolveShardPilotConfig({ remote: { ...remote, enabled: false, shard_pilot } }),
    ).toBeNull();
  });

  test("an opted-in block resolves defaults and expands home paths", () => {
    const cfg = resolveShardPilotConfig(
      {
        remote: {
          ...remote,
          shard_pilot: { enabled: true, projects: ["alpha"], timings_path: "~/timings.json" },
        },
      },
      "/home/op",
    );
    expect(cfg).toMatchObject({
      projects: ["alpha"],
      lanes: 3,
      reserveSlots: 0,
      cwdMode: "root",
      host: "macbook",
      requireOs: "darwin",
      slotLockDir: "/home/op/.penumbra/locks",
      timingsPath: "/home/op/timings.json",
      fallbackFileMs: 1000,
      outputMaxBytes: 32 * 1024 * 1024,
    });
    expect(pilotEnabledFor(cfg, "alpha")).toBe(true);
    expect(pilotEnabledFor(cfg, "beta")).toBe(false);
    expect(pilotEnabledFor(cfg, undefined)).toBe(false);
  });
});

describe("ReconcilerShardPilot admission", () => {
  test("a null config or a project that has not opted in records nothing", async () => {
    const off = harness({ cfg: null });
    expect(off.pilot.begin(beginInput())).toBeUndefined();
    const other = harness();
    expect(other.pilot.begin(beginInput({ projectId: "beta" }))).toBeUndefined();
    await off.pilot.close();
    await other.pilot.close();
    expect([...off.records, ...other.records, ...off.pairs, ...other.pairs]).toEqual([]);
  });

  test("a throwing config getter never escapes begin", () => {
    const h = harness();
    const pilot = new ReconcilerShardPilot({
      ...(h.pilot as unknown as { deps: ReconcilerShardPilotDeps }).deps,
      config: (): never => {
        throw new Error("boom");
      },
    });
    expect(pilot.begin(beginInput())).toBeUndefined();
  });

  test.each(["root_shard", "full", "declared"] as const)(
    "scope %s records unsupported_scope",
    async (scope) => {
      const h = harness();
      expect(h.pilot.begin(beginInput({ scope }))).toBeUndefined();
      const record = await settled(h);
      expect(record).toMatchObject({ skip_reason: "unsupported_scope", valid: false });
      expect(h.pairs[0]?.sandbox).toMatchObject({
        outcome: "not_run",
        skipReason: "unsupported_scope",
      });
      expect(h.requests).toEqual([]);
    },
  );

  test("insufficient free slots skip without submissions", async () => {
    const h = harness({ probe: () => Promise.resolve({ admitted: 3, busy: 1, down: false }) });
    h.pilot.begin(beginInput())?.settle(settleInput());
    const record = await settled(h);
    expect(record).toMatchObject({
      skip_reason: "insufficient_slots",
      slots: { admitted: 3, busy: 1, free: 2, needed: 3 },
    });
    expect(h.requests).toEqual([]);
  });

  test("reserve slots count against the free slots", async () => {
    const h = harness({
      cfg: config({ lanes: 2, reserveSlots: 1 }),
      probe: () => Promise.resolve({ admitted: 3, busy: 1, down: false }),
    });
    h.pilot.begin(beginInput())?.settle(settleInput());
    expect(await settled(h)).toMatchObject({
      skip_reason: "insufficient_slots",
      slots: { free: 2, needed: 3 },
    });
  });

  test("a down host has no free slots", async () => {
    const h = harness({ probe: () => Promise.resolve({ admitted: 0, busy: 0, down: true }) });
    h.pilot.begin(beginInput())?.settle(settleInput());
    expect(await settled(h)).toMatchObject({
      skip_reason: "insufficient_slots",
      slots: { free: 0 },
    });
  });

  test("a failing probe records slot_probe_failed", async () => {
    const h = harness({ probe: () => Promise.reject(new Error("probe exited 2")) });
    h.pilot.begin(beginInput())?.settle(settleInput());
    expect(await settled(h)).toMatchObject({ skip_reason: "slot_probe_failed" });
    expect(h.requests).toEqual([]);
  });

  test("a second concurrent pilot job is skipped at capacity", async () => {
    const h = harness();
    const first = h.pilot.begin(beginInput());
    expect(h.pilot.begin(beginInput({ handoffId: "h2" }))).toBeUndefined();
    first?.settle(settleInput());
    await settled(h, 2);
    expect(h.records.find((r) => r.handoff_id === "h2")).toMatchObject({ skip_reason: "capacity" });
    expect(h.records.find((r) => r.handoff_id === "h1")).toMatchObject({
      skip_reason: null,
      valid: true,
    });
  });

  // Kills: an unbounded test file listing, where a hung `git ls-files` holds the one pilot job
  // slot forever and every later reconcile records capacity.
  test("a test file listing that hangs is bounded and recorded as an explicit skip", async () => {
    const listSignals: AbortSignal[] = [];
    const h = harness();
    const deps = (h.pilot as unknown as { deps: ReconcilerShardPilotDeps }).deps;
    const pilot = new ReconcilerShardPilot({
      ...deps,
      listTimeoutMs: 50,
      listTestFiles: (_root, _paths, signal): Promise<string[]> => {
        listSignals.push(signal);
        return new Promise((_resolve, reject) => {
          const fail = (): void => {
            reject(signal.reason as Error);
          };
          if (signal.aborted) fail();
          else signal.addEventListener("abort", fail, { once: true });
        });
      },
    });
    const started = Date.now();
    pilot.begin(beginInput())?.settle(settleInput());
    for (let i = 0; i < 200 && h.records.length === 0; i++) await Bun.sleep(5);
    expect(h.records[0]).toMatchObject({
      skip_reason: "client_error",
      skip_detail: "test file listing timed out after 50ms",
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(listSignals[0]?.aborted).toBe(true);
    expect(h.requests).toEqual([]);
    expect(pilot.begin(beginInput({ handoffId: "h2" }))).toBeDefined();
    await pilot.close();
  });

  test("inputs that change before launch skip with input_changed and no submissions", async () => {
    const h = harness({ digests: ["before", "after", "after"] });
    h.pilot.begin(beginInput())?.settle(settleInput());
    expect(await settled(h)).toMatchObject({ skip_reason: "input_changed", input_changed: true });
    expect(h.requests).toEqual([]);
  });

  test("abandon records cancelled for a cancellation and client_error otherwise", async () => {
    const h = harness();
    h.pilot
      .begin(beginInput())
      ?.abandon(Object.assign(new Error("cancelled"), { code: "ABORT_ERR" }));
    h.pilot.begin(beginInput({ handoffId: "h2" }))?.abandon(new Error("exec failed"));
    await settled(h, 2);
    expect(h.records.map((r) => [r.handoff_id, r.skip_reason])).toEqual([
      ["h1", "cancelled"],
      ["h2", "client_error"],
    ]);
    expect(h.requests).toEqual([]);
  });
});

describe("ReconcilerShardPilot jobs", () => {
  test("submits nothing before settle, then pins every shard to the pilot host", async () => {
    const h = harness();
    const handle = h.pilot.begin(beginInput());
    await Bun.sleep(10);
    expect(h.requests).toEqual([]);
    handle?.settle(settleInput());
    const record = await settled(h);
    expect(h.requests).toHaveLength(3);
    for (const req of h.requests) {
      expect(req.placement).toEqual({ prefer: "macbook", requireOs: "darwin" });
      expect(req.recordTimings).toBe(true);
      expect(req.jobClass).toBe("test");
      expect(req.repo).toBe("alpha");
      expect(req.argv.slice(0, 2)).toEqual(["bun", "test"]);
      expect(req.argv.slice(2).every((arg) => arg.startsWith("./"))).toBe(true);
      expect(req.cwd).toBe("/wt");
      expect(req.worktreeRoot).toBe("/wt");
      expect(req.outputMaxBytes).toBe(1024 * 1024);
    }
    expect(h.requests.map((r) => r.tag).sort()).toEqual([
      "reconciler-shard-pilot:h1:0.0",
      "reconciler-shard-pilot:h1:1.0",
      "reconciler-shard-pilot:h1:2.0",
    ]);
    expect(record).toMatchObject({
      tag: "reconciler-shard-pilot:h1",
      valid: true,
      shadow_verdict: "pass",
      agrees: true,
      deadline_ms: 300_000,
      totals: { pass: 3, ran: 3, files: 3 },
    });
    expect(record.margin_ms).toBe(300_000 - (record.job_wall_ms ?? 0));
    expect(record.tasks).toHaveLength(3);
    for (const t of record.tasks) {
      expect(t).toMatchObject({
        outcome: "pass",
        pass: 1,
        exit_code: 0,
        timed_out: false,
        equivalent: true,
      });
      expect(typeof t.submitted_at).toBe("string");
      expect(typeof t.ended_at).toBe("string");
      expect(t.queue_wait_ms).not.toBeNull();
    }
    expect(h.pairs).toHaveLength(1);
    expect(h.pairs[0]).toMatchObject({
      tag: "reconciler-shard-pilot:h1",
      sandbox: { outcome: "pass", rc: 0 },
    });
  });

  test("an importer and its importee run in the same shard", async () => {
    const files = ["t/a.test.ts", "t/schema.test.ts", "t/engine-adopt.test.ts"];
    const h = harness({
      files,
      sources: { "t/schema.test.ts": `import "./engine-adopt.test.ts";\n` },
    });
    h.pilot.begin(beginInput())?.settle(settleInput(files));
    await settled(h);
    const together = h.requests.find((r) => r.argv.includes("./t/schema.test.ts"));
    expect(together?.argv).toContain("./t/engine-adopt.test.ts");
    expect(h.requests).toHaveLength(2);
  });

  test("one shared deadline aborts a hung shard even when another finished early", async () => {
    const aborts: number[] = [];
    const h = harness({
      files: ["t/a.test.ts", "t/b.test.ts"],
      run: (req) =>
        req.argv.includes("./t/a.test.ts")
          ? hangUntilAbort(req, aborts)
          : Promise.resolve(passResult(req)),
    });
    h.pilot
      .begin(beginInput({ deadlineMs: 200 }))
      ?.settle(settleInput(["t/a.test.ts", "t/b.test.ts"]));
    const record = await settled(h);
    const submitted = Date.parse(record.submitted_at ?? "");
    expect(aborts).toHaveLength(1);
    expect(aborts[0] ?? 0).toBeGreaterThanOrEqual(submitted + 190);
    expect(aborts[0] ?? 0).toBeLessThan(submitted + 1_000);
    const byTag = Object.fromEntries(
      record.tasks.map((t): [string, string] => [t.files[0] ?? "", t.outcome]),
    );
    expect(byTag).toEqual({ "t/a.test.ts": "timeout_shared_deadline", "t/b.test.ts": "pass" });
    expect(record.valid).toBe(false);
    expect(h.pairs[0]?.sandbox).toMatchObject({ outcome: "timeout", rc: 124 });
  });

  test("a sequential task gets only the remaining budget of the shared deadline", async () => {
    const aborts: number[] = [];
    const budgets: number[] = [];
    const h = harness({
      cfg: config({ lanes: 1, cwdMode: "package" }),
      files: ["packages/a/test/x.test.ts", "packages/b/test/y.test.ts"],
      run: async (req) => {
        budgets.push(req.timeoutMs ?? -1);
        if (req.cwd.endsWith("packages/a")) {
          await Bun.sleep(120);
          return passResult(req);
        }
        return await hangUntilAbort(req, aborts);
      },
    });
    h.pilot
      .begin(beginInput({ deadlineMs: 300 }))
      ?.settle(settleInput(["packages/a/test/x.test.ts", "packages/b/test/y.test.ts"]));
    const record = await settled(h);
    const submitted = Date.parse(record.submitted_at ?? "");
    expect(h.requests.map((r) => r.cwd)).toEqual(["/wt/packages/a", "/wt/packages/b"]);
    expect(budgets[0]).toBeGreaterThan(250);
    expect(budgets[1] ?? 0).toBeGreaterThan(0);
    expect(budgets[1] ?? 0).toBeLessThanOrEqual(300 - 110);
    expect(aborts[0] ?? 0).toBeGreaterThanOrEqual(submitted + 290);
    expect(aborts[0] ?? 0).toBeLessThan(submitted + 300 + 150);
    expect(record.tasks.map((t) => [t.cwd, t.outcome, t.equivalent])).toEqual([
      ["packages/a", "pass", false],
      ["packages/b", "timeout_shared_deadline", false],
    ]);
  });

  test("ctx cancellation aborts every in-flight shard and drains to zero", async () => {
    const aborts: number[] = [];
    const ctx = new AbortController();
    const h = harness({ run: (req) => hangUntilAbort(req, aborts) });
    h.pilot.begin(beginInput({ signal: ctx.signal }))?.settle(settleInput());
    while (h.requests.length < 3) await Bun.sleep(5);
    expect(h.pilot.inFlight).toBeGreaterThan(0);
    ctx.abort();
    const record = await settled(h);
    expect(h.requests.every((r) => r.signal?.aborted === true)).toBe(true);
    expect(aborts).toHaveLength(3);
    expect(record.tasks.map((t) => t.outcome)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(h.pairs[0]?.sandbox).toMatchObject({ outcome: "not_run", skipReason: "cancelled" });
    expect(h.pilot.inFlight).toBe(0);
  });

  test("an authoritative remote start preempts a running job", async () => {
    const aborts: number[] = [];
    const h = harness({ run: (req) => hangUntilAbort(req, aborts) });
    h.pilot.begin(beginInput())?.settle(settleInput());
    while (h.requests.length < 3) await Bun.sleep(5);
    h.pilot.notifyAuthoritativeRemoteStart("h2");
    const record = await settled(h);
    expect(record.tasks.map((t) => t.outcome)).toEqual(["preempted", "preempted", "preempted"]);
    expect(h.pairs[0]?.sandbox).toMatchObject({ outcome: "not_run", skipReason: "preempted" });
  });

  test("the job's own authoritative leg starting while it prepares does not preempt it", async () => {
    const h = harness();
    const handle = h.pilot.begin(beginInput());
    h.pilot.notifyAuthoritativeRemoteStart("h1");
    handle?.settle(settleInput());
    expect(await settled(h)).toMatchObject({ skip_reason: null, valid: true });
    expect(h.requests).toHaveLength(3);
  });

  test("another handoff's authoritative leg starting while the job prepares preempts it", async () => {
    const h = harness();
    const handle = h.pilot.begin(beginInput());
    h.pilot.notifyAuthoritativeRemoteStart("h2");
    handle?.settle(settleInput());
    expect(await settled(h)).toMatchObject({ skip_reason: "preempted" });
    expect(h.pairs[0]?.sandbox).toMatchObject({ outcome: "not_run", skipReason: "preempted" });
    expect(h.requests).toEqual([]);
  });

  test("another handoff's authoritative leg starting during admission preempts the job", async () => {
    const h = harness({
      probe: () => {
        h.pilot.notifyAuthoritativeRemoteStart("h2");
        return Promise.resolve({ admitted: 3, busy: 0, down: false });
      },
    });
    h.pilot.begin(beginInput())?.settle(settleInput());
    expect(await settled(h)).toMatchObject({ skip_reason: "preempted" });
    expect(h.probes).toBe(1);
    expect(h.requests).toEqual([]);
  });

  test("close aborts running shards as shutdown and resolves", async () => {
    const aborts: number[] = [];
    const h = harness({ run: (req) => hangUntilAbort(req, aborts) });
    h.pilot.begin(beginInput())?.settle(settleInput());
    while (h.requests.length < 3) await Bun.sleep(5);
    await h.pilot.close();
    const record = h.records.at(-1);
    expect(record?.tasks.map((t) => t.outcome)).toEqual(["shutdown", "shutdown", "shutdown"]);
    expect(h.pilot.inFlight).toBe(0);
    expect(h.pilot.begin(beginInput({ handoffId: "h9" }))).toBeUndefined();
  });

  test("inputs that change during the run invalidate the job", async () => {
    const h = harness({ digests: ["d", "d", "changed"] });
    h.pilot.begin(beginInput())?.settle(settleInput());
    const record = await settled(h);
    expect(record).toMatchObject({
      skip_reason: null,
      input_changed: true,
      valid: false,
      invalid_reasons: ["input_changed"],
    });
    expect(h.requests).toHaveLength(3);
  });

  test("DEFER, client timeout and missing summary are classified in the record", async () => {
    const h = harness({
      run: (req) => {
        if (req.argv.includes("./t/a.test.ts")) {
          return Promise.resolve({
            ran: false,
            reason: "defer:saturated",
            durationMs: 1,
            firstOutputAtMs: null,
          });
        }
        if (req.argv.includes("./t/b.test.ts")) {
          return Promise.resolve({ ...passResult(req), exitCode: 124, timedOut: true });
        }
        return Promise.resolve({
          ...passResult(req),
          exitCode: 1,
          stdout: "(pass) t/c.test.ts works\n",
        });
      },
    });
    h.pilot.begin(beginInput())?.settle(settleInput());
    const record = await settled(h);
    expect(
      Object.fromEntries(record.tasks.map((t) => [t.files[0], [t.outcome, t.reason]])),
    ).toEqual({
      "t/a.test.ts": ["deferred", "defer:saturated"],
      "t/b.test.ts": ["timeout", "client_timeout"],
      "t/c.test.ts": ["missing_summary", null],
    });
    expect(record).toMatchObject({
      valid: false,
      invalid_reasons: ["partial_results"],
      shadow_verdict: null,
    });
    expect(h.pairs[0]?.sandbox).toMatchObject({
      outcome: "not_run",
      deferReason: "defer:saturated",
    });
  });

  test("a rejected runner promise is a client error and does not leak", async () => {
    const h = harness({
      files: ["t/a.test.ts"],
      run: () => Promise.reject(new Error("socket closed")),
    });
    h.pilot.begin(beginInput())?.settle(settleInput(["t/a.test.ts"]));
    const record = await settled(h);
    expect(record.tasks[0]).toMatchObject({ outcome: "client_error" });
    expect(h.pairs[0]?.sandbox).toMatchObject({ outcome: "not_run", skipReason: "client_error" });
  });

  // Kills: clearing the deadline timer on a rejected lane without aborting the job, which
  // leaves every other shard running on the testhost with nothing left to stop it.
  test("a lane that rejects aborts every other shard and drains to zero", async () => {
    const aborts: number[] = [];
    const h = harness({
      run: (req) => {
        if (!req.argv.includes("./t/a.test.ts")) return hangUntilAbort(req, aborts);
        const result = passResult(req);
        return Promise.resolve(
          Object.defineProperty(result, "stdout", {
            get: (): never => {
              throw new Error("lane boom");
            },
          }),
        );
      },
    });
    h.pilot.begin(beginInput())?.settle(settleInput());
    for (let i = 0; i < 200 && aborts.length < 2; i++) await Bun.sleep(5);
    expect(h.requests).toHaveLength(3);
    expect(aborts).toHaveLength(2);
    expect(h.requests.every((r) => r.signal?.aborted === true)).toBe(true);
    await h.pilot.close();
    expect(h.pilot.inFlight).toBe(0);
  });

  test("a failing record sink is logged, not thrown", async () => {
    const warnings: string[] = [];
    const base = harness();
    const deps = (base.pilot as unknown as { deps: ReconcilerShardPilotDeps }).deps;
    const pilot = new ReconcilerShardPilot({
      ...deps,
      emit: (): Promise<void> => Promise.reject(new Error("daemon down")),
      recordPair: (): Promise<void> => Promise.reject(new Error("daemon down")),
      log: {
        info: (): undefined => undefined,
        warn: (_o: unknown, msg?: string): number => warnings.push(msg ?? ""),
      },
    });
    pilot.begin(beginInput())?.settle(settleInput());
    await pilot.close();
    expect(warnings).toContain("shard pilot record emit failed");
    expect(warnings).toContain("shard pilot pair dropped");
  });
});

describe("ReconcilerShardPilot timings file", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "penumbra-pilot-timings-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function runWithTimingsFile(timingsPath: string): Promise<{
    record: ShardPilotRecord;
    requests: RemoteHeavyRunRequest[];
  }> {
    const h = harness({ cfg: config({ timingsPath }), readTimings: null });
    h.pilot.begin(beginInput())?.settle(settleInput());
    const record = await settled(h);
    return { record, requests: h.requests };
  }

  function writeTimings(text: string, ageMs = 0): string {
    const path = join(dir, "timings.json");
    writeFileSync(path, text);
    if (ageMs > 0) {
      const at = new Date(Date.now() - ageMs);
      utimesSync(path, at, at);
    }
    return path;
  }

  const allFallback = { timed_files: 0, fallback_files: 3, fallback_ms: 1000, files: 3 };

  // Kills: a loader that rejects on a missing file, which would skip every job as client_error.
  test("a missing timings file still plans and submits on the fallback estimate", async () => {
    const { record, requests } = await runWithTimingsFile(join(dir, "missing.json"));
    expect(record).toMatchObject({ skip_reason: null, valid: true, shadow_verdict: "pass" });
    expect(record.plan).toMatchObject({ ...allFallback, timings_status: "absent" });
    expect(requests).toHaveLength(3);
  });

  test("a malformed timings file is recorded as invalid and falls back", async () => {
    const { record, requests } = await runWithTimingsFile(writeTimings("{not json"));
    expect(record).toMatchObject({ skip_reason: null, valid: true });
    expect(record.plan).toMatchObject({ ...allFallback, timings_status: "invalid" });
    expect(requests).toHaveLength(3);
  });

  test("a stale timings file is recorded as stale and falls back", async () => {
    const path = writeTimings('{"t/a.test.ts": 4, "t/b.test.ts": 2}', 2_000_000);
    const { record } = await runWithTimingsFile(path);
    expect(record.plan).toMatchObject({ ...allFallback, timings_status: "stale" });
  });

  test("a fresh timings file times known files and uses their median for the rest", async () => {
    const { record } = await runWithTimingsFile(
      writeTimings('{"t/a.test.ts": 4, "./t/b.test.ts": 2}'),
    );
    expect(record.plan).toMatchObject({
      timed_files: 2,
      fallback_files: 1,
      fallback_ms: 3000,
      timings_status: "loaded",
    });
  });
});
