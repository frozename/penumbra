import type { Services } from "@penumbra/core";

import {
  pruneShadowPairs,
  SHADOW_FAILURE_KEY_MAX,
  SHADOW_FAILURE_SET_MAX,
  SHADOW_SKIP_REASONS,
  shadowPairsAvailable,
  writeShadowPair,
} from "@penumbra/core/db/shadow-pairs";
import { SHADOW_CHECK_CLASSES } from "@penumbra/core/normalize/shadow-check-output";
import { z } from "zod";

import { requireWorkerPrincipalMatch } from "../auth.js";
import { json } from "./_helpers.js";

const configuredDatabases = new WeakSet<Services["db"]>();
const MAX_BODY_BYTES = 512 * 1024;
const side = z.object({
  rc: z.number().int().nullable(),
  outcome: z.enum(["pass", "fail", "timeout", "not_run"]).nullable(),
  failureSet: z.array(z.string().max(SHADOW_FAILURE_KEY_MAX)).max(SHADOW_FAILURE_SET_MAX),
  resultCounts: z.record(z.string(), z.number().int().nonnegative()),
  durationMs: z.number().int().nonnegative().nullish(),
  cacheHit: z.boolean().nullish(),
  outputTruncated: z.boolean().optional(),
  skipReason: z.enum(SHADOW_SKIP_REASONS).nullish(),
  deferReason: z.string().max(512).nullish(),
});
const request = z.object({
  worker_id: z.string().min(1),
  shadow_pair: z
    .object({
      pairId: z.string().max(128),
      createdAt: z.string().max(32),
      class: z.enum(SHADOW_CHECK_CLASSES),
      tag: z.string().max(512),
      repo: z.string().max(512),
      testhost: side,
      sandbox: side,
    })
    .optional(),
});

export async function readWorkerTelemetryJson(req: Request): Promise<unknown> {
  const body: ReadableStream<Uint8Array> | null = req.body;
  const reader = body?.getReader();
  if (reader === undefined) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(item.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function workerShadowPairsRoute(
  req: Request,
  services: Pick<Services, "db" | "log">,
  raw: unknown,
): Response {
  const parsed = request.safeParse(raw);
  if (!parsed.success) return json({ error: "invalid_shadow_pair_request" }, 400);
  const denied = requireWorkerPrincipalMatch(req, parsed.data.worker_id);
  if (denied !== null) return denied;

  const { db, log } = services;
  const pair = parsed.data.shadow_pair;
  try {
    const available = shadowPairsAvailable(db);
    if (pair === undefined) return json({ available });
    if (!available) return json({ error: "shadow_pairs_unavailable" }, 503);
    if (!configuredDatabases.has(db)) {
      db.run("PRAGMA busy_timeout = 5000");
      configuredDatabases.add(db);
    }
    // A retry after an ambiguous HTTP failure must not create a second row.
    writeShadowPair(db, pair, { idempotent: true });
    return json({ stored: true });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      return json({ error: "invalid_shadow_pair" }, 400);
    }
    log.warn({ err: String(error), pair_id: pair?.pairId }, "shadow pair ingress failed");
    return json({ error: "shadow_pair_ingress_failed" }, 503);
  }
}

export function runShadowPairsRetention(
  { db, log, clock }: Pick<Services, "db" | "log" | "clock">,
  retentionDays: number,
): void {
  try {
    const cutoff = new Date(clock().getTime() - retentionDays * 86_400_000).toISOString();
    const count = pruneShadowPairs(db, cutoff);
    if (count > 0) log.info({ count, cutoff }, "pruned shadow pairs");
  } catch (error) {
    log.warn({ err: String(error) }, "shadow pair retention failed");
  }
}
