import type { DispatchEventInput } from "@penumbra/core";

import type { IsolationEmit } from "./isolation-policy.js";
import type {
  LeaseRecordSupport,
  SandboxLeaseEmit,
  SandboxLeaseRecords,
} from "./sandbox-lease-record.js";

import { createSandboxLeaseRecords } from "./sandbox-lease-record.js";

/**
 * #713: adapts the isolation decision layer's event sink to the dispatch
 * event stream. Fire-and-forget: instrumentation must never break dispatch
 * execution, so post failures are logged and dropped.
 */

export interface DispatchIsolationEmitDeps {
  handoffId: string;
  /** The daemon admits these only from the credential of the posting worker. */
  workerId: string;
  post: (events: DispatchEventInput[]) => Promise<void>;
  onWarn?: (message: string, err: unknown) => void;
}

export function createDispatchIsolationEmit(deps: DispatchIsolationEmitDeps): IsolationEmit {
  return (event) => {
    const input: DispatchEventInput = {
      handoff_id: deps.handoffId,
      worker_id: deps.workerId,
      source: "worker",
      kind: event.kind,
      ts: new Date().toISOString(),
      meta: event.meta,
    };
    void deps.post([input]).catch((err: unknown) => {
      deps.onWarn?.("isolation event post failed", err);
    });
  };
}

/** Posts the lease events of one record as a single batch, so acquired precedes released. */
export function createDispatchLeaseEmit(deps: DispatchIsolationEmitDeps): SandboxLeaseEmit {
  return (events) => {
    const ts = new Date().toISOString();
    const inputs = events.map(
      (event): DispatchEventInput => ({
        handoff_id: deps.handoffId,
        worker_id: deps.workerId,
        source: "worker",
        kind: event.kind,
        ts,
        meta: event.meta,
      }),
    );
    void deps.post(inputs).catch((err: unknown) => {
      deps.onWarn?.("lease event post failed", err);
    });
  };
}

export interface HandoffLeaseRecordsDeps {
  /** The worker's lease record state directory (under its storage root). */
  dir: string;
  supports: LeaseRecordSupport;
  workerId: string;
  post: (events: DispatchEventInput[]) => Promise<void>;
  onWarn?: (message: string, err: unknown) => void;
}

/** Lease records whose events are posted for one handoff by this worker. */
export function createHandoffLeaseRecords(
  deps: HandoffLeaseRecordsDeps,
): (handoffId: string) => SandboxLeaseRecords {
  return (handoffId) =>
    createSandboxLeaseRecords({
      dir: deps.dir,
      supports: deps.supports,
      emit: createDispatchLeaseEmit({
        handoffId,
        workerId: deps.workerId,
        post: deps.post,
        ...(deps.onWarn === undefined ? {} : { onWarn: deps.onWarn }),
      }),
    });
}
