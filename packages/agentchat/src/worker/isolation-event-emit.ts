import type { DispatchEventInput } from "@penumbra/core";

import type { IsolationEmit } from "./isolation-policy.js";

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
