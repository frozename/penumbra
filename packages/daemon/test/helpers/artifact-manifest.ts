import type { WorktreeHandle } from "@penumbra/core";

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { createDaemonFetchHandler } from "@src/serve.js";
import { artifactManifestEmitter } from "@src/services/artifact-manifest/emitter.js";

import {
  createInspectionWorktree,
  createWorktreeInspectionHarness,
  type WorktreeInspectionHarness,
} from "./worktree-inspection.js";

try {
  if (process.platform === "darwin") {
    Database.setCustomSQLite("/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib");
  }
} catch {
  /* already loaded */
}

export const MANIFEST_TOKEN = "artifact-manifest-token";
export const HANDOFF_ID = "11111111-1111-4111-8111-111111111111";

export interface ManifestFixture {
  harness: WorktreeInspectionHarness;
  worktree: WorktreeHandle;
  /** Sends a request, then waits for any manifest emission it started. */
  call: (method: string, path: string, body?: unknown) => Promise<Response>;
  /** Sends a request and returns as soon as it is answered. */
  send: (method: string, path: string, body?: unknown) => Promise<Response>;
  /** Waits for every manifest emission in flight. */
  settle: () => Promise<void>;
  cleanup: () => void;
}

/**
 * A daemon fetch handler over the worktree inspection harness, with one
 * dispatched handoff whose worktree has a committed candidate.txt.
 */
export async function createManifestFixture(
  opts: { flag?: boolean; handoffId?: string } = {},
): Promise<ManifestFixture> {
  const harness = createWorktreeInspectionHarness();
  harness.services.settings = { ...harness.services.settings, artifactManifest: opts.flag ?? true };
  const handoffId = opts.handoffId ?? HANDOFF_ID;
  const worktree = await createInspectionWorktree(harness, { handoffId });
  if (!harness.services.handoffWriter.claimDispatch(handoffId, "w-1")) {
    throw new Error("fixture claim failed");
  }
  const handler = createDaemonFetchHandler({ services: harness.services, token: MANIFEST_TOKEN });
  const send = (method: string, path: string, body?: unknown): Promise<Response> =>
    handler(
      new Request(`http://x${path}`, {
        method,
        headers: {
          authorization: `Bearer ${MANIFEST_TOKEN}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const settle = (): Promise<void> => artifactManifestEmitter(harness.services).idle();
  return {
    harness,
    worktree,
    send,
    settle,
    call: async (method, path, body): Promise<Response> => {
      const res = await send(method, path, body);
      await settle();
      return res;
    },
    cleanup: (): void => {
      harness.services.supervisor.stopAll();
      harness.cleanup();
    },
  };
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** RFC 8785 for the value shapes a manifest holds: key-sorted JSON.stringify. */
export function jcs(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v !== null && typeof v === "object") {
      const record = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .toSorted()
          .map((k) => [k, sorted(record[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sorted(value));
}

export async function bodyOf(res: Response): Promise<unknown> {
  return JSON.parse(await res.text()) as unknown;
}
