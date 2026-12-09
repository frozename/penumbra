import type { Logger } from "@penumbra/core";
import type { Database } from "bun:sqlite";

import {
  type ShadowPairSideInput,
  ShadowPairsUnavailableError,
  writeShadowPair,
  type WriteShadowPairInput,
} from "@penumbra/core/db/shadow-pairs";
import {
  normalizeFailureSet,
  normalizeResultCounts,
} from "@penumbra/core/normalize/shadow-check-output";
import { randomUUID } from "node:crypto";
import { basename, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

import type {
  RemoteHeavyRunRequest,
  RemoteHeavyRunResult,
  ResolvedRemoteHeavyConfig,
} from "./testhost-executor.js";

import { captureShadowSnapshot, type ShadowSnapshot } from "./shadow-snapshot.js";

type ShadowLog = Pick<Logger, "info" | "warn">;
type ShadowResult =
  | (Extract<RemoteHeavyRunResult, { ran: true }> & { combinedOutput?: string })
  | { ran: false; reason: string; durationMs?: number };
type RemoteRun = (
  cfg: ResolvedRemoteHeavyConfig,
  req: RemoteHeavyRunRequest,
) => Promise<RemoteHeavyRunResult>;

interface ShadowHeavyDeps {
  capture?: (req: RemoteHeavyRunRequest, signal: AbortSignal) => Promise<ShadowSnapshot>;
  record: (pair: WriteShadowPairInput) => void;
  log: ShadowLog;
  now?: () => number;
  random?: () => number;
}

const STORAGE_WARNING_INTERVAL_MS = 300_000;

export function createShadowPairRecorder(
  getDb: () => Database,
  log: Pick<Logger, "warn">,
  now: () => number = Date.now,
): (pair: WriteShadowPairInput) => void {
  let lastWarning = -Infinity;
  return (pair) => {
    try {
      writeShadowPair(getDb(), pair);
    } catch (error) {
      const ts = now();
      if (ts - lastWarning < STORAGE_WARNING_INTERVAL_MS) return;
      lastWarning = ts;
      const msg =
        error instanceof ShadowPairsUnavailableError
          ? "shadow pair not recorded: gated schema migration has not created shadow_pairs"
          : "shadow pair not recorded";
      log.warn({ err: String(error) }, msg);
    }
  };
}

function notRun(reason: string, durationMs?: number): ShadowResult {
  return { ran: false, reason, durationMs };
}

function resultSide(
  jobClass: RemoteHeavyRunRequest["jobClass"],
  result: ShadowResult,
): ShadowPairSideInput {
  if (!result.ran) {
    return {
      rc: null,
      outcome: "not_run",
      deferReason: result.reason,
      durationMs: result.durationMs,
      failureSet: [],
      resultCounts: {},
    };
  }
  const output = stripVTControlCharacters(
    result.combinedOutput ?? `${result.stdout}\n${result.stderr}`,
  );
  const cacheFlag = /^(?:testhost-run|llamactl sandbox): CACHE_HIT ([01])\r?$/m.exec(
    stripVTControlCharacters(result.stderr),
  )?.[1];
  return {
    rc: result.exitCode,
    outcome: result.timedOut ? "timeout" : result.exitCode === 0 ? "pass" : "fail",
    durationMs: result.durationMs,
    cacheHit: cacheFlag === undefined ? null : cacheFlag === "1",
    failureSet: normalizeFailureSet(jobClass, output),
    resultCounts: normalizeResultCounts(jobClass, output),
  };
}

export class ShadowHeavyRunner {
  private readonly shutdown = new AbortController();
  private readonly active = new Set<Promise<ShadowResult>>();
  private readonly writes = new Set<Promise<void>>();
  private capacitySkips = 0;

  constructor(private readonly deps: ShadowHeavyDeps) {}

  get skippedAtCapacity(): number {
    return this.capacitySkips;
  }

  stop(): Promise<void> {
    this.shutdown.abort();
    return Promise.allSettled(this.active).then(() => undefined);
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.writes);
  }

  observe<T>(
    cfg: ResolvedRemoteHeavyConfig,
    req: RemoteHeavyRunRequest,
    primary: Promise<T>,
    run: RemoteRun,
    evidence: (result: T) => ShadowResult,
  ): Promise<T> {
    if (cfg.backend !== "shadow" || cfg.sandboxCommand === undefined) return primary;
    const snapshotCutoff = new AbortController();
    const settled = primary.then(
      (result) => {
        snapshotCutoff.abort();
        return { result, cancelled: req.signal?.aborted === true };
      },
      () => {
        snapshotCutoff.abort();
        return { cancelled: req.signal?.aborted === true };
      },
    );
    const createdAt = new Date((this.deps.now ?? Date.now)()).toISOString();
    const sandbox = this.start(
      { ...cfg, backend: "llamactl", command: cfg.sandboxCommand },
      req,
      snapshotCutoff.signal,
      run,
    );
    const write = Promise.all([settled, sandbox])
      .then(async ([testhost, sandboxResult]) => {
        await new Promise<void>((done) => setImmediate(done));
        const result = "result" in testhost ? evidence(testhost.result) : undefined;
        const testhostResult = testhost.cancelled
          ? notRun("cancelled", result?.durationMs)
          : (result ?? notRun("client_error"));
        this.deps.record({
          pairId: randomUUID(),
          createdAt,
          tag: req.tag,
          repo: req.repo ?? basename(req.worktreeRoot),
          class: req.jobClass,
          testhost: resultSide(req.jobClass, testhostResult),
          sandbox: resultSide(req.jobClass, sandboxResult),
        });
      })
      .catch((err: unknown) => {
        this.deps.log.warn({ err: String(err), tag: req.tag }, "shadow comparison failed");
      });
    this.writes.add(write);
    void write
      .finally(() => {
        this.writes.delete(write);
      })
      .catch(() => undefined);
    return primary;
  }

  private skipReason(
    cfg: ResolvedRemoteHeavyConfig,
    req: RemoteHeavyRunRequest,
  ): string | undefined {
    if (this.shutdown.signal.aborted) return "shutdown";
    if (req.signal?.aborted) return "cancelled";
    const rate = cfg.shadowRate ?? 1;
    if (rate <= 0 || (rate < 1 && (this.deps.random ?? Math.random)() >= rate))
      return "sampled_out";
    if (this.active.size < (cfg.shadowMaxConcurrent ?? 2)) return undefined;
    this.capacitySkips++;
    this.deps.log.info(
      { tag: req.tag, skipped_at_capacity: this.capacitySkips },
      "shadow capacity reached",
    );
    return "capacity";
  }

  private start(
    cfg: ResolvedRemoteHeavyConfig,
    req: RemoteHeavyRunRequest,
    cutoff: AbortSignal,
    run: RemoteRun,
  ): Promise<ShadowResult> {
    const skip = this.skipReason(cfg, req);
    if (skip !== undefined) return Promise.resolve(notRun(skip));
    const job = this.compare(cfg, req, cutoff, run);
    this.active.add(job);
    void job
      .finally(() => {
        this.active.delete(job);
      })
      .catch(() => undefined);
    return job;
  }

  private async compare(
    cfg: ResolvedRemoteHeavyConfig,
    req: RemoteHeavyRunRequest,
    cutoff: AbortSignal,
    run: RemoteRun,
  ): Promise<ShadowResult> {
    const signal = this.shutdown.signal;
    const captureSignal = AbortSignal.any(
      req.signal ? [signal, cutoff, req.signal] : [signal, cutoff],
    );
    let snapshot: ShadowSnapshot | undefined;
    let captured = false;
    try {
      snapshot = await (this.deps.capture ?? captureShadowSnapshot)(req, captureSignal);
      captureSignal.throwIfAborted();
      captured = true;
      const result = await run(cfg, {
        ...req,
        worktreeRoot: snapshot.root,
        cwd: resolve(snapshot.root, relative(req.worktreeRoot, req.cwd)),
        argv: [...req.argv],
        signal,
      });
      return signal.aborted ? notRun("shutdown", result.durationMs) : result;
    } catch (error) {
      if (signal.aborted) return notRun("shutdown");
      if (req.signal?.aborted) return notRun("cancelled");
      if (!captured && cutoff.aborted) return notRun("snapshot_not_ready");
      this.deps.log.warn({ tag: req.tag, err: String(error) }, "shadow comparison did not run");
      return notRun(snapshot === undefined ? "snapshot_failed" : "client_error");
    } finally {
      await snapshot?.dispose().catch((err: unknown) => {
        this.deps.log.warn({ tag: req.tag, err: String(err) }, "shadow snapshot cleanup failed");
      });
    }
  }
}
