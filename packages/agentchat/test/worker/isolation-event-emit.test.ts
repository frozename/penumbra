import type { DispatchEventInput } from "@penumbra/core";

import { describe, expect, test } from "bun:test";

import { createDispatchIsolationEmit } from "@src/worker/isolation-event-emit.js";
import type { IsolationEvent } from "@src/worker/isolation-policy.js";

const EVENT: IsolationEvent = {
  kind: "sandbox.refused",
  meta: { reason: "node draining", retry_after_ms: 1500 },
};

describe("createDispatchIsolationEmit", () => {
  test("posts a worker-sourced dispatch event carrying kind, handoff, and meta", async () => {
    const posted: DispatchEventInput[][] = [];
    const emit = createDispatchIsolationEmit({
      handoffId: "h-1",
      workerId: "w-1",
      post: (events) => {
        posted.push(events);
        return Promise.resolve();
      },
    });
    emit?.(EVENT);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(posted).toHaveLength(1);
    const event = posted[0]?.[0];
    expect(event?.handoff_id).toBe("h-1");
    // #713: the daemon admits sandbox markers only from the owning worker's
    // credential, so the emitter has to name the worker on every event.
    expect(event?.worker_id).toBe("w-1");
    expect(event?.source).toBe("worker");
    expect(event?.kind).toBe("sandbox.refused");
    expect(event?.meta).toEqual({ reason: "node draining", retry_after_ms: 1500 });
    expect(typeof event?.ts).toBe("string");
  });

  test("a failed post is swallowed and reported through onWarn", async () => {
    const warnings: string[] = [];
    const emit = createDispatchIsolationEmit({
      handoffId: "h-2",
      workerId: "w-2",
      post: (): Promise<void> => Promise.reject(new Error("daemon down")),
      onWarn: (message) => {
        warnings.push(message);
      },
    });
    emit?.(EVENT);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(warnings).toEqual(["isolation event post failed"]);
  });
});
