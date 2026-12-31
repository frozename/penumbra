import { PAGE_CURSOR_MAX_LENGTH } from "@penumbra/api-contract";
import { z } from "zod";

// Opaque paging cursor for the newest-first list routes. It is the base64url
// of {"v":1,"k":<route kind>,"ts":<row timestamp>,"id":<row id>}: the position
// of the last row of a page, and nothing else. It is not signed. The caller is
// already authenticated and could reach the same rows with `since`, so a forged
// but well-formed cursor is only another position; ts and id reach SQLite as
// bound parameters. Anything that is not the exact encoding this module
// produces is rejected.

export type PageCursorKind = "lanes" | "verdicts";

export interface PagePosition {
  ts: string;
  id: string;
}

export const PAGE_CURSOR_ERROR_MESSAGE =
  "cursor is not a value returned as next_cursor by this route";

const CURSOR_VERSION = 1;
const BASE64URL = /^[\w-]+$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const PayloadSchema = z.strictObject({
  v: z.literal(CURSOR_VERSION),
  k: z.enum(["lanes", "verdicts"]),
  ts: z
    .string()
    .regex(ISO_TIMESTAMP)
    .refine((value) => !Number.isNaN(Date.parse(value))),
  id: z.string().min(1),
});

export function encodePageCursor(kind: PageCursorKind, position: PagePosition): string {
  const payload = { v: CURSOR_VERSION, k: kind, ts: position.ts, id: position.id };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeJson(raw: string): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(raw, "base64url"));
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function decodePageCursor(kind: PageCursorKind, raw: string): null | PagePosition {
  if (raw.length === 0 || raw.length > PAGE_CURSOR_MAX_LENGTH || !BASE64URL.test(raw)) return null;
  const parsed = PayloadSchema.safeParse(decodeJson(raw));
  if (!parsed.success || parsed.data.k !== kind) return null;
  const position = { ts: parsed.data.ts, id: parsed.data.id };
  // Re-encoding must reproduce the input, which refuses reordered or duplicate
  // keys, whitespace and non-canonical base64url.
  return encodePageCursor(kind, position) === raw ? position : null;
}
