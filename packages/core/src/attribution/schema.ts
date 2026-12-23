import { type Attribution, AttributionSchema } from "@penumbra/api-contract";

export interface AttributionColumns {
  attribution_json: string | null;
  attribution_session: string | null;
  attribution_run: string | null;
}

export interface AttributionFieldIssue {
  path: string[];
  message: string;
}

export type AttributionFieldResult =
  | { ok: true; attribution: Attribution | undefined }
  | { ok: false; issues: AttributionFieldIssue[] };

export function attributionColumns(
  attribution: Attribution | null | undefined,
): AttributionColumns {
  if (attribution === null || attribution === undefined) {
    return { attribution_json: null, attribution_session: null, attribution_run: null };
  }
  return {
    attribution_json: JSON.stringify(attribution),
    attribution_session: attribution.session,
    attribution_run: attribution.run ?? null,
  };
}

export function parseStoredAttribution(json: string | null | undefined): Attribution | null {
  if (json === null || json === undefined || json === "") return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    return null;
  }
  const parsed = AttributionSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}

/** Validates a request's `attribution` field; an absent field is not an error. */
export function parseAttributionField(value: unknown): AttributionFieldResult {
  if (value === undefined) return { ok: true, attribution: undefined };
  const parsed = AttributionSchema.safeParse(value);
  if (parsed.success) return { ok: true, attribution: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: ["attribution", ...issue.path.map(String)],
      message: issue.message,
    })),
  };
}

export function readAttributionField(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  return (body as Record<string, unknown>).attribution;
}

/** A shallow copy of a request body without its `attribution` field. */
export function withoutAttributionField<T>(body: T): T {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
  if (!Object.hasOwn(body, "attribution")) return body;
  const { attribution: _attribution, ...rest } = body as Record<string, unknown>;
  return rest as T;
}
