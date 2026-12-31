import type { Logger } from "@penumbra/core";

import {
  RECONCILER_SHARD_PILOT_TAG,
  type ShadowSkipReason,
  type WriteShadowPairInput,
} from "@penumbra/core/db/shadow-pairs";
import { join } from "node:path";

import type { RemoteHeavyClientRunner, RemoteHeavyRunResult } from "./testhost-executor.js";

import {
  DEFAULT_SNAPSHOT_BUDGET,
  fingerprintShadowInputs,
  ShadowSnapshotError,
} from "./shadow-snapshot.js";
import { pilotEnabledFor, type ResolvedShardPilotConfig } from "./shard-pilot-config.js";
import {
  type AbortCause,
  aggregateJob,
  type AuthoritativeEvidence,
  authoritativeEvidence,
  type AuthoritativeOutcome,
  buildJobRecord,
  buildShadowPair,
  classifyTask,
  parseBunfigPreload,
  parseTaskOutput,
  type PlanSummary,
  type ShardPilotRecord,
  skipRecord,
  type SlotEvidence,
  taskEquivalence,
  type TaskRun,
} from "./shard-pilot-evidence.js";
import {
  loadShardTimings,
  readTextFile,
  type SlotProbeResult,
  type TimingsLoad,
} from "./shard-pilot-io.js";
import {
  groupUnits,
  type PlanLane,
  planLanes,
  type PlanTask,
  type ShardPlan,
  testImportEdges,
} from "./shard-pilot-plan.js";

export type ShardPilotScope = "scoped" | "root_shard" | "full" | "declared";

export interface ShardPilotBeginInput {
  handoffId: string;
  projectId: string | undefined;
  worktreeRoot: string;
  testPaths: readonly string[];
  scope: ShardPilotScope;
  deadlineMs: number;
  signal?: AbortSignal;
}

export type PilotBaseline = AuthoritativeOutcome & { report?: { failureKeys: string[] } };

export interface ShardPilotSettleInput {
  outcome: AuthoritativeOutcome;
  result: { status: string; verification_environment_error?: true } | null;
  /** Peeks an existing baseline cache entry; never starts a baseline run. */
  baseline: () => Promise<PilotBaseline | null>;
}

export interface ShardPilotHandle {
  settle(input: ShardPilotSettleInput): void;
  abandon(err: unknown): void;
}

export interface ShardPilotPort {
  begin(input: ShardPilotBeginInput): ShardPilotHandle | undefined;
}

export interface ReconcilerShardPilotDeps {
  config: () => ResolvedShardPilotConfig | null;
  runner: RemoteHeavyClientRunner;
  slotProbe: (cfg: ResolvedShardPilotConfig, signal: AbortSignal) => Promise<SlotProbeResult>;
  listTestFiles: (root: string, paths: readonly string[], signal: AbortSignal) => Promise<string[]>;
  /** Bounds the test file listing so a hung lister yields a skip instead of holding the job. */
  listTimeoutMs?: number;
  fingerprint?: (root: string, signal: AbortSignal) => Promise<{ digest: string }>;
  readText?: (path: string) => Promise<string | null>;
  readTimings?: (cfg: ResolvedShardPilotConfig, nowMs: number) => Promise<TimingsLoad>;
  recordPair: (pair: WriteShadowPairInput) => Promise<void>;
  emit: (record: ShardPilotRecord) => Promise<void>;
  log: Pick<Logger, "info" | "warn">;
  now?: () => number;
}

interface Prepared {
  plan: ShardPlan;
  files: string[];
  before: string;
  timingsStatus: string;
  rootPreload: string[];
  preloads: Map<string, string[]>;
}

type Preparation = Prepared | { skip: ShadowSkipReason; detail: string };

class PilotJob {
  readonly controller = new AbortController();
  cause: AbortCause = null;
  phase: "preparing" | "settled" | "running" | "done" = "preparing";
  prep: Promise<Preparation> = Promise.resolve({ skip: "client_error", detail: "unprepared" });
  private readonly unlink: (() => void)[] = [];

  constructor(
    readonly input: ShardPilotBeginInput,
    readonly cfg: ResolvedShardPilotConfig,
    readonly beganAtMs: number,
    shutdown: AbortSignal,
  ) {
    this.link(input.signal, "cancelled");
    this.link(shutdown, "shutdown");
  }

  /** A method rather than a field read, so callers re-read it after every await. */
  currentCause(): AbortCause {
    return this.cause;
  }

  abortWith(cause: Exclude<AbortCause, null>): void {
    if (this.controller.signal.aborted) return;
    this.cause = cause;
    this.controller.abort(new Error(`shard pilot ${cause}`));
  }

  dispose(): void {
    for (const unlink of this.unlink.splice(0)) unlink();
  }

  private link(signal: AbortSignal | undefined, cause: "cancelled" | "shutdown"): void {
    if (signal === undefined) return;
    if (signal.aborted) {
      this.abortWith(cause);
      return;
    }
    const onAbort = (): void => {
      this.abortWith(cause);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    this.unlink.push(() => {
      signal.removeEventListener("abort", onAbort);
    });
  }
}

function causeSkip(cause: AbortCause): ShadowSkipReason {
  return cause === "deadline" || cause === null ? "client_error" : cause;
}

function isCancellation(err: unknown): boolean {
  const e = err as { code?: unknown; name?: unknown } | null;
  return e?.code === "ABORT_ERR" || e?.name === "AbortError";
}

function planSummary(plan: ShardPlan, timingsStatus: string): PlanSummary {
  return {
    lanes: plan.lanes.map((lane) => ({
      index: lane.index,
      tasks: lane.tasks.length,
      files: lane.files,
      estimated_ms: lane.estimatedMs,
    })),
    files: plan.files,
    groups: plan.groups,
    timed_files: plan.timedFiles,
    fallback_files: plan.fallbackFiles,
    fallback_ms: plan.fallbackMs,
    timings_status: timingsStatus,
  };
}

function baselineKeys(baseline: PilotBaseline | null): string[] | null {
  if (baseline === null || baseline.timedOut || baseline.envFailure || baseline.resourceKilled) {
    return null;
  }
  return (
    baseline.report?.failureKeys ??
    parseTaskOutput(`${baseline.stdout}\n${baseline.stderr}`).failureKeys
  );
}

/**
 * Shadow-only sharded re-run of the reconciler's diff-scoped `bun test` leg on the pilot testhost.
 * It never alters the reconcile, never delays it and never runs anything locally beyond orchestration.
 */
export class ReconcilerShardPilot implements ShardPilotPort {
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly requests = new Set<Promise<unknown>>();
  private job: PilotJob | null = null;
  private closePromise?: Promise<void>;

  constructor(private readonly deps: ReconcilerShardPilotDeps) {}

  get inFlight(): number {
    return this.pending.size + this.requests.size + (this.job === null ? 0 : 1);
  }

  begin(input: ShardPilotBeginInput): ShardPilotHandle | undefined {
    try {
      const cfg = this.deps.config();
      if (cfg === null || !pilotEnabledFor(cfg, input.projectId) || this.shutdown.signal.aborted) {
        return undefined;
      }
      if (input.scope !== "scoped") {
        this.publishSkip(cfg, input, "unsupported_scope", `scope ${input.scope}`);
        return undefined;
      }
      if (this.job !== null) {
        this.publishSkip(cfg, input, "capacity", "a pilot job is already in flight");
        return undefined;
      }
      const job = new PilotJob(input, cfg, this.now(), this.shutdown.signal);
      job.prep = this.track(this.prepare(job));
      this.job = job;
      return {
        settle: (settled): void => {
          this.settle(job, settled);
        },
        abandon: (err): void => {
          this.abandon(job, err);
        },
      };
    } catch (err) {
      this.deps.log.warn(
        { handoffId: input.handoffId, err: String(err) },
        "shard pilot begin failed",
      );
      return undefined;
    }
  }

  /**
   * Any authoritative reconciler remote leg preempts the pilot, except the job's own leg, which
   * starts while the job is still preparing (it is the run being shadowed).
   */
  notifyAuthoritativeRemoteStart(handoffId: string): void {
    const job = this.job;
    if (job === null || job.phase === "done") return;
    if (job.phase === "preparing" && handoffId === job.input.handoffId) return;
    this.deps.log.info(
      { handoffId: job.input.handoffId, preemptedBy: handoffId },
      "shard pilot preempted",
    );
    job.abortWith("preempted");
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.shutdown.abort();
    this.closePromise = (async (): Promise<void> => {
      while (this.pending.size > 0 || this.requests.size > 0) {
        await Promise.allSettled([...this.pending, ...this.requests]);
      }
    })();
    return this.closePromise;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private track<T>(promise: Promise<T>, set: Set<Promise<unknown>> = this.pending): Promise<T> {
    set.add(promise);
    void promise.then(
      () => set.delete(promise),
      () => set.delete(promise),
    );
    return promise;
  }

  private release(job: PilotJob): void {
    job.phase = "done";
    job.dispose();
    if (this.job === job) this.job = null;
  }

  private settle(job: PilotJob, settled: ShardPilotSettleInput): void {
    try {
      if (job.phase !== "preparing") return;
      job.phase = "settled";
      const durationMs = this.now() - job.beganAtMs;
      void this.track(
        this.runJob(job, settled, durationMs)
          .catch((err: unknown) => {
            this.deps.log.warn(
              { handoffId: job.input.handoffId, err: String(err) },
              "shard pilot job failed",
            );
          })
          .finally(() => {
            this.release(job);
          }),
      );
    } catch (err) {
      this.release(job);
      this.deps.log.warn(
        { handoffId: job.input.handoffId, err: String(err) },
        "shard pilot settle failed",
      );
    }
  }

  private abandon(job: PilotJob, err: unknown): void {
    try {
      if (job.phase !== "preparing") return;
      const cancelled = isCancellation(err) || job.input.signal?.aborted === true;
      job.abortWith("cancelled");
      this.release(job);
      this.publishSkip(job.cfg, job.input, cancelled ? "cancelled" : "client_error", String(err));
    } catch (error) {
      this.deps.log.warn(
        { handoffId: job.input.handoffId, err: String(error) },
        "shard pilot abandon failed",
      );
    }
  }

  private fingerprint(root: string, signal: AbortSignal): Promise<{ digest: string }> {
    if (this.deps.fingerprint) return this.deps.fingerprint(root, signal);
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_SNAPSHOT_BUDGET.timeMs)]);
    return fingerprintShadowInputs(root, bounded, DEFAULT_SNAPSHOT_BUDGET);
  }

  private async listTestFiles(job: PilotJob): Promise<string[] | Preparation> {
    const timeoutMs = this.deps.listTimeoutMs ?? DEFAULT_SNAPSHOT_BUDGET.timeMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const { worktreeRoot, testPaths } = job.input;
    try {
      const signal = AbortSignal.any([job.controller.signal, timeout]);
      return await this.deps.listTestFiles(worktreeRoot, testPaths, signal);
    } catch (err) {
      if (!timeout.aborted || job.currentCause() !== null) throw err;
      return {
        skip: "client_error",
        detail: `test file listing timed out after ${String(timeoutMs)}ms`,
      };
    }
  }

  private readTimings(cfg: ResolvedShardPilotConfig): Promise<TimingsLoad> {
    if (this.deps.readTimings) return this.deps.readTimings(cfg, this.now());
    return loadShardTimings(cfg.timingsPath, this.now(), cfg.timingsMaxAgeMs);
  }

  private async prepare(job: PilotJob): Promise<Preparation> {
    const { worktreeRoot } = job.input;
    const signal = job.controller.signal;
    const readText = this.deps.readText ?? readTextFile;
    try {
      const before = await this.fingerprint(worktreeRoot, signal);
      const files = await this.listTestFiles(job);
      if (!Array.isArray(files)) return files;
      if (files.length === 0)
        return { skip: "unsupported_scope", detail: "no test files enumerated" };
      const edges = await testImportEdges(files, (path) => readText(join(worktreeRoot, path)));
      const timings = await this.readTimings(job.cfg);
      const plan = planLanes({
        units: groupUnits(files, edges),
        timingsMs: timings.timingsMs,
        lanes: job.cfg.lanes,
        fallbackFileMs: job.cfg.fallbackFileMs,
        cwdMode: job.cfg.cwdMode,
      });
      if ("skip" in plan) return plan;
      const preloads = new Map<string, string[]>();
      for (const cwd of new Set(
        ["."].concat(plan.lanes.flatMap((l) => l.tasks.map((t) => t.cwd))),
      )) {
        preloads.set(
          cwd,
          parseBunfigPreload(await readText(join(worktreeRoot, cwd, "bunfig.toml"))),
        );
      }
      signal.throwIfAborted();
      return {
        plan,
        files,
        before: before.digest,
        timingsStatus: timings.status,
        rootPreload: preloads.get(".") ?? [],
        preloads,
      };
    } catch (err) {
      if (job.currentCause() !== null)
        return { skip: causeSkip(job.currentCause()), detail: String(err) };
      if (err instanceof ShadowSnapshotError) return { skip: err.reason, detail: String(err) };
      return { skip: "client_error", detail: String(err) };
    }
  }

  private publishSkip(
    cfg: ResolvedShardPilotConfig,
    input: ShardPilotBeginInput,
    reason: ShadowSkipReason,
    detail: string,
    extra: {
      authoritative?: AuthoritativeEvidence;
      plan?: PlanSummary | null;
      slots?: SlotEvidence;
    } = {},
  ): void {
    const record = skipRecord({
      handoffId: input.handoffId,
      projectId: input.projectId,
      cwdMode: cfg.cwdMode,
      lanes: cfg.lanes,
      deadlineMs: input.deadlineMs,
      nowMs: this.now(),
      skipReason: reason,
      detail,
      authoritative: extra.authoritative ?? null,
      plan: extra.plan ?? null,
      slots: extra.slots ?? null,
    });
    this.publish(record, extra.authoritative ?? null);
  }

  private publish(record: ShardPilotRecord, authoritative: AuthoritativeEvidence | null): void {
    const log = this.deps.log;
    log.info(
      {
        tag: record.tag,
        skip_reason: record.skip_reason,
        valid: record.valid,
        job_wall_ms: record.job_wall_ms,
        margin_ms: record.margin_ms,
      },
      "reconciler shard pilot record",
    );
    void this.track(
      (async (): Promise<void> => {
        await this.deps.emit(record).catch((err: unknown) => {
          log.warn({ tag: record.tag, err: String(err) }, "shard pilot record emit failed");
        });
        await Promise.resolve()
          .then(() => this.deps.recordPair(buildShadowPair(record, authoritative)))
          .catch((err: unknown) => {
            log.warn({ tag: record.tag, err: String(err) }, "shard pilot pair dropped");
          });
      })(),
    );
  }

  private async admit(
    job: PilotJob,
    prep: Prepared,
  ): Promise<
    { slots: SlotEvidence } | { skip: ShadowSkipReason; detail: string; slots?: SlotEvidence }
  > {
    if (job.currentCause() !== null)
      return { skip: causeSkip(job.currentCause()), detail: "aborted before launch" };
    const current = await this.fingerprint(job.input.worktreeRoot, job.controller.signal).catch(
      () => null,
    );
    if (job.currentCause() !== null)
      return { skip: causeSkip(job.currentCause()), detail: "aborted before launch" };
    if (current?.digest !== prep.before)
      return { skip: "input_changed", detail: "inputs changed before launch" };
    let probe: SlotProbeResult;
    try {
      const timeout = AbortSignal.timeout(job.cfg.slotProbeTimeoutMs);
      probe = await this.deps.slotProbe(job.cfg, AbortSignal.any([job.controller.signal, timeout]));
    } catch (err) {
      if (job.currentCause() !== null)
        return { skip: causeSkip(job.currentCause()), detail: String(err) };
      return { skip: "slot_probe_failed", detail: String(err) };
    }
    const needed = prep.plan.lanes.length + job.cfg.reserveSlots;
    const free = probe.down ? 0 : Math.max(0, probe.admitted - probe.busy);
    const slots = { ...probe, free, needed };
    if (free < needed) {
      return {
        skip: "insufficient_slots",
        detail: `free ${String(free)} < needed ${String(needed)}`,
        slots,
      };
    }
    if (job.currentCause() !== null)
      return { skip: causeSkip(job.currentCause()), detail: "aborted before launch", slots };
    return { slots };
  }

  private async runJob(
    job: PilotJob,
    settled: ShardPilotSettleInput,
    durationMs: number,
  ): Promise<void> {
    const prep = await job.prep;
    const authoritative = authoritativeEvidence(
      settled.outcome,
      settled.result,
      durationMs,
      "skip" in prep ? [] : prep.rootPreload,
    );
    if ("skip" in prep) {
      this.publishSkip(job.cfg, job.input, prep.skip, prep.detail, { authoritative });
      return;
    }
    const plan = planSummary(prep.plan, prep.timingsStatus);
    const admission = await this.admit(job, prep);
    if ("skip" in admission) {
      this.publishSkip(job.cfg, job.input, admission.skip, admission.detail, {
        authoritative,
        plan,
        slots: admission.slots,
      });
      return;
    }
    job.phase = "running";
    const submittedAtMs = this.now();
    const expiresAtMs = submittedAtMs + job.input.deadlineMs;
    const timer = setTimeout(() => {
      job.abortWith("deadline");
    }, job.input.deadlineMs);
    const lanes = prep.plan.lanes.map((lane) => this.runLane(job, lane, prep, expiresAtMs));
    let tasks: TaskRun[];
    try {
      tasks = (await Promise.all(lanes)).flat();
    } catch (err) {
      // Stop every other shard before the job is released; the deadline timer is about to go.
      job.abortWith(this.shutdown.signal.aborted ? "shutdown" : "deadline");
      await Promise.allSettled(lanes);
      throw err;
    } finally {
      clearTimeout(timer);
    }
    const verdictAtMs = this.now();
    const after = await this.fingerprint(job.input.worktreeRoot, this.shutdown.signal).catch(
      () => null,
    );
    const baseline = await settled.baseline().catch(() => null);
    const aggregate = aggregateJob({
      tasks,
      authoritative,
      enumeratedFiles: prep.files.length,
      baselineFailureKeys: baselineKeys(baseline),
      inputChanged: after?.digest !== prep.before,
    });
    const record = buildJobRecord({
      handoffId: job.input.handoffId,
      projectId: job.input.projectId,
      cwdMode: job.cfg.cwdMode,
      lanes: job.cfg.lanes,
      deadlineMs: job.input.deadlineMs,
      plan,
      slots: admission.slots,
      submittedAtMs,
      verdictAtMs,
      tasks,
      authoritative,
      aggregate,
    });
    this.publish(record, authoritative);
  }

  private async runLane(
    job: PilotJob,
    lane: PlanLane,
    prep: Prepared,
    expiresAtMs: number,
  ): Promise<TaskRun[]> {
    const runs: TaskRun[] = [];
    for (const task of lane.tasks) runs.push(await this.runTask(job, task, prep, expiresAtMs));
    return runs;
  }

  private async runTask(
    job: PilotJob,
    task: PlanTask,
    prep: Prepared,
    expiresAtMs: number,
  ): Promise<TaskRun> {
    const { cfg, input } = job;
    const preload = prep.preloads.get(task.cwd) ?? [];
    const equivalence = taskEquivalence(cfg.cwdMode, task.cwd, preload, prep.rootPreload);
    const tag = `${RECONCILER_SHARD_PILOT_TAG}:${input.handoffId}:${String(task.lane)}.${String(task.index)}`;
    const base = {
      lane: task.lane,
      index: task.index,
      tag,
      cwd: task.cwd,
      preload,
      equivalent: equivalence.equivalent,
      nonequivalentReasons: equivalence.reasons,
      files: task.repoFiles,
    };
    const remainingMs = expiresAtMs - this.now();
    if (job.currentCause() !== null || remainingMs <= 0) {
      const cause = job.currentCause() ?? "deadline";
      return {
        ...base,
        ...classifyTask(null, cause, null),
        output: null,
        submittedAtMs: null,
        firstOutputAtMs: null,
        endedAtMs: null,
        exitCode: null,
        timedOut: cause === "deadline",
      };
    }
    const submittedAtMs = this.now();
    let result: RemoteHeavyRunResult | null = null;
    try {
      result = await this.track(
        this.deps.runner.run({
          argv: ["bun", "test", ...task.files],
          cwd: join(input.worktreeRoot, task.cwd),
          worktreeRoot: input.worktreeRoot,
          jobClass: "test",
          timeoutMs: remainingMs,
          tag,
          repo: input.projectId,
          placement: { prefer: cfg.host, requireOs: cfg.requireOs },
          recordTimings: true,
          outputMaxBytes: cfg.outputMaxBytes,
          signal: job.controller.signal,
        }),
        this.requests,
      );
    } catch (err) {
      this.deps.log.warn({ tag, err: String(err) }, "shard pilot request failed");
    }
    const endedAtMs = this.now();
    const output =
      result?.ran === true ? parseTaskOutput(`${result.stdout}\n${result.stderr}`) : null;
    return {
      ...base,
      ...classifyTask(result, job.currentCause(), output),
      output,
      submittedAtMs,
      firstOutputAtMs: result?.firstOutputAtMs ?? null,
      endedAtMs,
      exitCode: result?.ran === true ? result.exitCode : null,
      timedOut: result?.ran === true ? result.timedOut : false,
    };
  }
}
