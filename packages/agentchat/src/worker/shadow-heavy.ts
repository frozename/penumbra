import type { Logger } from "@penumbra/core";

import {
  SHADOW_FAILURE_KEY_MAX,
  SHADOW_FAILURE_SET_MAX,
  type ShadowPairSideInput,
  type ShadowSkipReason,
  type WriteShadowPairInput,
} from "@penumbra/core/db/shadow-pairs";
import {
  normalizeFailureSet,
  normalizeResultCounts,
} from "@penumbra/core/normalize/shadow-check-output";
import { randomUUID } from "node:crypto";
import { relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

import type {
  RemoteHeavyLeg,
  RemoteHeavyRunRequest,
  RemoteHeavyRunResult,
  ResolvedRemoteHeavyConfig,
} from "./testhost-executor.js";

import { isProjectBuildTypecheck } from "./heavy-command-classifier.js";
import {
  captureShadowSnapshot,
  DEFAULT_SNAPSHOT_BUDGET,
  fingerprintShadowInputs,
  type ShadowFingerprint,
  type ShadowSnapshot,
  ShadowSnapshotError,
  type SnapshotBudget,
} from "./shadow-snapshot.js";

type ShadowLog = Pick<Logger, "info" | "warn">;
export type ShadowResult =
  | (Extract<RemoteHeavyRunResult, { ran: true }> & { combinedOutput?: string })
  | {
      ran: false;
      reason?: string;
      skipReason?: ShadowSkipReason;
      durationMs?: number;
      truncated?: boolean;
    };
type LegRunner<T> = (
  cfg: ResolvedRemoteHeavyConfig,
  req: RemoteHeavyRunRequest,
  leg: RemoteHeavyLeg,
) => Promise<T>;

interface ShadowHeavyDeps {
  fingerprint?: (
    root: string,
    signal: AbortSignal,
    budget: SnapshotBudget,
  ) => ShadowFingerprint | Promise<ShadowFingerprint>;
  capture?: typeof captureShadowSnapshot;
  available: () => boolean;
  record: (pair: WriteShadowPairInput) => Promise<void> | void;
  log: ShadowLog;
  now?: () => number;
  random?: () => number;
}

type Preflight = ShadowFingerprint | ShadowSkipReason;
export interface ShadowPreparation {
  result: () => Preflight;
  wait: (timeoutMs: number) => Promise<Preflight>;
  dispose: () => void;
}

function notRun(skipReason: ShadowSkipReason, durationMs?: number): ShadowResult {
  return { ran: false, skipReason, durationMs };
}

function resultSide(
  jobClass: RemoteHeavyRunRequest["jobClass"],
  result: ShadowResult,
): ShadowPairSideInput {
  if (result.truncated === true) {
    return {
      rc: null,
      outcome: "not_run",
      skipReason: "output_truncated",
      durationMs: result.durationMs,
      outputTruncated: true,
      failureSet: [],
      resultCounts: {},
    };
  }
  if (!result.ran) {
    const protocolDefer =
      result.reason?.startsWith("defer:") === true ||
      result.reason === "lock_not_acquired" ||
      result.reason === "not_run";
    return {
      rc: null,
      outcome: "not_run",
      deferReason: protocolDefer ? result.reason?.slice(0, 512) : undefined,
      skipReason: protocolDefer
        ? undefined
        : (result.skipReason ?? clientFailureSkipReason(result.reason) ?? "client_error"),
      durationMs: result.durationMs,
      outputTruncated: result.truncated,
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
    outputTruncated: result.truncated,
    cacheHit: cacheFlag === undefined ? null : cacheFlag === "1",
    failureSet: normalizeFailureSet(jobClass, output)
      .slice(0, SHADOW_FAILURE_SET_MAX)
      .map((key) => key.slice(0, SHADOW_FAILURE_KEY_MAX)),
    resultCounts: normalizeResultCounts(jobClass, output),
  };
}

function clientFailureSkipReason(reason: string | undefined): ShadowSkipReason | undefined {
  if (reason === "spawn_failed" || reason === "client_signaled" || reason === "usage")
    return reason;
  return reason?.startsWith("unexpected_exit:") ? "unexpected_exit" : undefined;
}

function budgetFor(cfg: ResolvedRemoteHeavyConfig): SnapshotBudget {
  return { ...DEFAULT_SNAPSHOT_BUDGET, ...cfg.shadowSnapshotBudget };
}

function snapshotError(error: unknown, deadline: AbortSignal): ShadowSkipReason {
  return deadline.aborted
    ? "budget_time"
    : error instanceof ShadowSnapshotError
      ? error.reason
      : "snapshot_failed";
}

function repoLabel(repo: string | undefined): string {
  const label = repo?.trim() ?? "";
  return label === "" ? "unassigned" : label;
}

function captureFailure(
  error: unknown,
  deadline: AbortSignal,
  cutoff: AbortSignal,
): ShadowSkipReason {
  if (error instanceof ShadowSnapshotError && error.reason === "input_changed")
    return "input_changed";
  if (deadline.aborted) return "budget_time";
  if (cutoff.aborted) return "snapshot_not_ready";
  return snapshotError(error, deadline);
}

const MAX_PENDING_PAIRS = 64;

export class ShadowHeavyRunner {
  private readonly shutdown = new AbortController();
  private readonly preparations = new Set<Promise<void>>();
  private readonly background = new Set<Promise<void>>();
  private readonly active = new Set<Promise<ShadowResult>>();
  private readonly writes = new Set<Promise<void>>();
  private closePromise?: Promise<void>;
  private capacitySkips = 0;
  private dropped = 0;

  constructor(private readonly deps: ShadowHeavyDeps) {}

  get skippedAtCapacity(): number {
    return this.capacitySkips;
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.shutdown.abort();
    this.closePromise = Promise.allSettled([
      ...this.preparations,
      ...this.background,
      ...this.active,
      ...this.writes,
    ]).then(() => undefined);
    return this.closePromise;
  }

  prepare(
    cfg: ResolvedRemoteHeavyConfig,
    root: string,
    parent?: AbortSignal,
    req?: RemoteHeavyRunRequest,
  ): ShadowPreparation | undefined {
    if (
      cfg.backend !== "shadow" ||
      !cfg.sandboxCommand ||
      this.shutdown.signal.aborted ||
      parent?.aborted === true ||
      !this.deps.available()
    )
      return undefined;
    if (this.preparations.size >= (cfg.shadowMaxConcurrent ?? 2)) return undefined;

    const skipped = req === undefined ? this.admissionSkip(cfg) : this.skipReason(cfg, req);
    if (skipped !== undefined) {
      return {
        result: () => skipped,
        wait: () => Promise.resolve(skipped),
        dispose: () => undefined,
      };
    }

    const budget = budgetFor(cfg);
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(budget.timeMs);
    const signals = [controller.signal, this.shutdown.signal, deadline];
    if (parent !== undefined) signals.push(parent);
    const signal = AbortSignal.any(signals);
    let value: Preflight = "budget_preflight";
    let readyResolve: (result: Preflight) => void = () => undefined;
    const ready = new Promise<Preflight>((resolveReady) => {
      readyResolve = resolveReady;
    });
    try {
      const fingerprint = (this.deps.fingerprint ?? fingerprintShadowInputs)(root, signal, budget);
      if (!(fingerprint instanceof Promise)) {
        value = fingerprint;
        readyResolve(value);
      } else {
        const pending = fingerprint.then(
          (result) => {
            value = result;
            readyResolve(result);
          },
          (error: unknown) => {
            value = snapshotError(error, deadline);
            readyResolve(value);
          },
        );
        this.preparations.add(pending);
        void pending.then(() => this.preparations.delete(pending));
      }
    } catch (error) {
      value = snapshotError(error, deadline);
      readyResolve(value);
    }
    return {
      result: () => value,
      wait: (timeoutMs): Promise<Preflight> => {
        if (value !== "budget_preflight" || timeoutMs <= 0) return Promise.resolve(value);
        return Promise.race([
          ready,
          new Promise<Preflight>((resolveReady) => {
            const timer = setTimeout(() => {
              resolveReady("budget_preflight");
            }, timeoutMs);
            if (typeof timer === "object") timer.unref();
          }),
        ]);
      },
      dispose: (): void => {
        controller.abort();
      },
    };
  }

  runPrimaryWithShadow<T>(
    cfg: ResolvedRemoteHeavyConfig,
    req: RemoteHeavyRunRequest,
    launch: () => Promise<T>,
    run: LegRunner<T>,
    evidence: (result: T, leg: RemoteHeavyLeg) => ShadowResult,
    prepared?: ShadowPreparation,
  ): Promise<T> {
    if (
      cfg.backend !== "shadow" ||
      !cfg.sandboxCommand ||
      this.shutdown.signal.aborted ||
      !this.deps.available()
    )
      return launch();
    if (this.writes.size >= MAX_PENDING_PAIRS) {
      this.logDrop(req.tag, "pending_pair_limit");
      return launch();
    }

    const prep = prepared ?? this.prepare(cfg, req.worktreeRoot, req.signal, req);
    const primary = launch();
    const cutoff = new AbortController();
    const settled = this.primaryEvidence(primary, req, cutoff, evidence);
    const primaryFinished = primary.then(
      () => "budget_preflight" as const,
      () => "budget_preflight" as const,
    );
    const orchestration = (async (): Promise<void> => {
      const requestSkip = this.commandSkipReason(req);
      const current = prep?.result() ?? "budget_preflight";
      const before =
        requestSkip ??
        (prep === undefined
          ? (this.admissionSkip(cfg, req.tag) ?? "budget_preflight")
          : current !== "budget_preflight"
            ? current
            : await Promise.race([prep.wait(cfg.shadowFingerprintWaitMs ?? 250), primaryFinished]));
      if (prepared === undefined) prep?.dispose();
      const createdAt = new Date((this.deps.now ?? Date.now)()).toISOString();
      const sandbox =
        typeof before === "string"
          ? Promise.resolve(notRun(before))
          : this.compare(cfg, req, cutoff.signal, before, run, evidence);
      if (typeof before !== "string") {
        this.active.add(sandbox);
        void sandbox.then(() => this.active.delete(sandbox));
      }

      const write = Promise.all([settled, sandbox])
        .then(async ([testhost, cell]) => {
          await this.deps.record({
            pairId: randomUUID(),
            createdAt,
            tag: req.tag,
            repo: repoLabel(req.repo),
            class: req.jobClass,
            testhost: resultSide(req.jobClass, testhost),
            sandbox: resultSide(req.jobClass, cell),
          });
        })
        .catch((error: unknown) => {
          this.logDrop(req.tag, String(error));
        });
      this.writes.add(write);
      void write.then(() => this.writes.delete(write));
      await write;
    })();
    this.background.add(orchestration);
    void orchestration.then(() => this.background.delete(orchestration));
    return primary;
  }

  private primaryEvidence<T>(
    primary: Promise<T>,
    req: RemoteHeavyRunRequest,
    cutoff: AbortController,
    evidence: (result: T, leg: RemoteHeavyLeg) => ShadowResult,
  ): Promise<ShadowResult> {
    const shutdown = this.shutdown.signal;
    const closed = Promise.withResolvers<ShadowResult>();
    const onShutdown = (): void => {
      closed.resolve(notRun("shutdown"));
    };
    shutdown.addEventListener("abort", onShutdown, { once: true });
    const settled = primary.then(
      (result) => {
        cutoff.abort();
        return req.signal?.aborted === true ? notRun("cancelled") : evidence(result, "primary");
      },
      () => {
        cutoff.abort();
        return notRun(req.signal?.aborted === true ? "cancelled" : "client_error");
      },
    );
    return Promise.race([settled, closed.promise]).finally(() => {
      cutoff.abort();
      shutdown.removeEventListener("abort", onShutdown);
    });
  }

  private logDrop(tag: string, reason: string): void {
    this.dropped++;
    this.deps.log.warn({ tag, reason, dropped_pairs: this.dropped }, "shadow pair dropped");
  }

  private skipReason(
    cfg: ResolvedRemoteHeavyConfig,
    req: RemoteHeavyRunRequest,
  ): ShadowSkipReason | undefined {
    return this.commandSkipReason(req) ?? this.admissionSkip(cfg, req.tag);
  }

  private commandSkipReason(req: RemoteHeavyRunRequest): ShadowSkipReason | undefined {
    if (req.signal?.aborted === true) return "cancelled";
    if (isProjectBuildTypecheck(req.argv)) return "tsc_build_local";
    if (req.argv.some((arg) => /(?:^|=)\//.test(arg))) return "unrepresentable_argv";
    return undefined;
  }

  private admissionSkip(
    cfg: ResolvedRemoteHeavyConfig,
    tag?: string,
  ): ShadowSkipReason | undefined {
    const rate = cfg.shadowRate ?? 1;
    if (rate <= 0 || (rate < 1 && (this.deps.random ?? Math.random)() >= rate))
      return "sampled_out";
    if (this.active.size + this.preparations.size < (cfg.shadowMaxConcurrent ?? 2))
      return undefined;
    this.capacitySkips++;
    this.deps.log.info({ tag, skipped_at_capacity: this.capacitySkips }, "shadow capacity reached");
    return "capacity";
  }

  private compareFailure(
    tag: string,
    error: unknown,
    shutdown: AbortSignal,
    signal: AbortSignal,
    classify: () => ShadowSkipReason,
  ): ShadowResult {
    if (shutdown.aborted) return notRun("shutdown");
    if (signal.aborted) return notRun("cancelled");
    const reason = classify();
    if (reason === "snapshot_failed" || reason === "client_error") {
      this.deps.log.warn({ tag, err: String(error) }, "shadow comparison did not run");
    }
    return notRun(reason);
  }

  private async compare<T>(
    cfg: ResolvedRemoteHeavyConfig,
    req: RemoteHeavyRunRequest,
    cutoff: AbortSignal,
    before: ShadowFingerprint,
    run: LegRunner<T>,
    evidence: (result: T, leg: RemoteHeavyLeg) => ShadowResult,
  ): Promise<ShadowResult> {
    const shutdown = this.shutdown.signal;
    const signal = req.signal === undefined ? shutdown : AbortSignal.any([shutdown, req.signal]);
    const budget = budgetFor(cfg);
    const deadline = AbortSignal.timeout(budget.timeMs);
    const captureSignal = AbortSignal.any([signal, cutoff, deadline]);
    let snapshot: ShadowSnapshot | undefined;
    try {
      snapshot = await (this.deps.capture ?? captureShadowSnapshot)(
        req,
        captureSignal,
        before,
        budget,
      );
      captureSignal.throwIfAborted();
      const result = await run(
        cfg,
        {
          ...req,
          tag: `${req.tag}:shadow`,
          worktreeRoot: snapshot.root,
          cwd: resolve(snapshot.root, relative(req.worktreeRoot, req.cwd)),
          signal,
        },
        "shadow",
      );
      if (shutdown.aborted) return notRun("shutdown");
      if (signal.aborted) return notRun("cancelled");
      return evidence(result, "shadow");
    } catch (error) {
      return this.compareFailure(req.tag, error, shutdown, signal, () =>
        snapshot === undefined || error === captureSignal.reason
          ? captureFailure(error, deadline, cutoff)
          : "client_error",
      );
    } finally {
      await snapshot?.dispose().catch((err: unknown) => {
        this.deps.log.warn({ tag: req.tag, err: String(err) }, "shadow snapshot cleanup failed");
      });
    }
  }
}
