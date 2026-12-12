import { z } from "zod";

export type ServedModelsFetch = (
  input: string,
  init?: {
    headers?: Record<string, string>;
    signal?: AbortSignal;
    tls?: { ca: string };
    redirect?: "error" | "manual" | "follow";
  },
) => Promise<Response>;

export interface FetchServedModelsOpts {
  fetch?: ServedModelsFetch;
  timeoutMs?: number;
  bearerToken?: string;
  caPem?: string;
  redirect?: "error" | "manual" | "follow";
}

const ServedModelLogicalSchema = z.object({
  of: z.string().min(1),
  backend: z.string().min(1),
  reasoningEffort: z.string().min(1),
  default: z.boolean().optional(),
  allowedEfforts: z.array(z.string()).optional(),
  maxConcurrency: z.number().int().positive().optional(),
  maxSessions: z.number().int().positive().optional(),
});

export type ServedModelLogical = z.infer<typeof ServedModelLogicalSchema>;

export interface ServedModelEntry {
  id: string;
  owned_by?: string;
  created?: number;
  experimental?: boolean;
  logical?: ServedModelLogical;
  runtime?: string;
}

export function servedModelsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}

function buildProbeInit(
  opts: FetchServedModelsOpts,
  signal: AbortSignal,
): {
  signal: AbortSignal;
  headers?: { authorization: string };
  tls?: { ca: string };
  redirect?: "error" | "manual" | "follow";
} {
  return {
    signal,
    ...(opts.bearerToken ? { headers: { authorization: `Bearer ${opts.bearerToken}` } } : {}),
    ...(opts.caPem ? { tls: { ca: opts.caPem } } : {}),
    ...(opts.redirect ? { redirect: opts.redirect } : {}),
  };
}

// #256: carries the HTTP status so callers can tell an auth failure from other errors.
export class ServedModelsProbeError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`served models probe failed: ${String(status)}`);
    this.name = "ServedModelsProbeError";
    this.status = status;
  }
}

export async function fetchServedModelEntries(
  baseUrl: string,
  opts: FetchServedModelsOpts = {},
): Promise<ServedModelEntry[]> {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const response = await fetchImpl(
    servedModelsUrl(baseUrl),
    buildProbeInit(opts, AbortSignal.timeout(timeoutMs)),
  );
  if (!response.ok) {
    throw new ServedModelsProbeError(response.status);
  }
  const body = (await response.json()) as { data?: ServedModelBodyItem[] };
  const entries: ServedModelEntry[] = [];
  for (const model of body.data ?? []) {
    const entry = toServedModelEntry(model);
    if (entry) entries.push(entry);
  }
  return entries;
}

type ServedModelBodyItem = {
  id?: unknown;
  owned_by?: unknown;
  created?: unknown;
  experimental?: unknown;
  qualification?: { stage?: unknown } | null;
  logical?: unknown;
  logical_profiles?: unknown;
  runtime?: unknown;
};

function isExperimentalServedModel(model: ServedModelBodyItem): boolean {
  if (model.experimental === true) return true;
  const qualification = model.qualification;
  if (qualification === null || qualification === undefined) return false;
  return typeof qualification === "object" && qualification.stage === "experimental";
}

function toServedModelLogical(value: unknown): ServedModelLogical | undefined {
  const parsed = ServedModelLogicalSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function toServedModelEntry(model: ServedModelBodyItem): ServedModelEntry | undefined {
  if (typeof model.id !== "string" || model.id.length === 0) return undefined;
  const logical = model.logical === undefined ? undefined : toServedModelLogical(model.logical);
  if (model.logical !== undefined && logical === undefined) return undefined;
  return {
    id: model.id,
    ...(typeof model.owned_by === "string" ? { owned_by: model.owned_by } : {}),
    ...(typeof model.created === "number" ? { created: model.created } : {}),
    ...(isExperimentalServedModel(model) ? { experimental: true } : {}),
    ...(logical ? { logical } : {}),
    ...(typeof model.runtime === "string" ? { runtime: model.runtime } : {}),
  };
}

export async function fetchServedModels(
  baseUrl: string,
  opts: FetchServedModelsOpts = {},
): Promise<ReadonlySet<string>> {
  const entries = await fetchServedModelEntries(baseUrl, opts);
  const ids = new Set<string>();
  for (const model of entries) ids.add(model.id);
  return ids;
}
