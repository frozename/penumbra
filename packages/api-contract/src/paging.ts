import { z } from "zod";

export const PAGE_CURSOR_MAX_LENGTH = 2048;
export const HANDOFF_ID_FILTER_MAX_LENGTH = 256;

// Opaque to callers: a value taken from a response's next_cursor and sent back
// unchanged. The daemon decodes and validates it.
export const PageCursorSchema = z.string().min(1).max(PAGE_CURSOR_MAX_LENGTH);
export const HandoffIdFilterSchema = z.string().min(1).max(HANDOFF_ID_FILTER_MAX_LENGTH);
