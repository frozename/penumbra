import { type TextContentEnvelope, toTextContent } from "@novaproto/mcp-shared";
import { TaskClassSchema } from "@penumbra/core";
import { z } from "zod";

import { type DaemonClient, DEFAULT_DAEMON_REQUEST_TIMEOUT_MS } from "../daemon-client.js";

export const LaneLedgerRecentInputShape = {
  status: z.enum(["open", "passed", "failed", "skipped", "review_debt"]).optional(),
  task_class: TaskClassSchema.optional(),
  since: z.string().optional().describe("Optional lower-bound timestamp (ISO-8601)."),
  handoff_id: z
    .string()
    .min(1)
    .optional()
    .describe("Return only lanes whose implementer_handoff is this handoff."),
  cursor: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A next_cursor from a previous response, sent with the same filters, to read the next older page.",
    ),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Maximum lanes to return (default 50; values above 200 are clamped to 200)."),
};

interface LaneLedgerRecentInput {
  status?: "open" | "passed" | "failed" | "skipped" | "review_debt";
  task_class?: z.infer<typeof TaskClassSchema>;
  since?: string;
  handoff_id?: string;
  cursor?: string;
  limit?: number;
}

export function laneLedgerRecentHandler(
  daemon: DaemonClient,
): (input: LaneLedgerRecentInput) => Promise<TextContentEnvelope> {
  return async (input): Promise<TextContentEnvelope> => {
    const response = await getFromDaemon(daemon, "/lanes/recent", {
      status: input.status,
      task_class: input.task_class,
      since: input.since,
      handoff_id: input.handoff_id,
      cursor: input.cursor,
      limit: input.limit,
    });
    return toTextContent(response);
  };
}

async function getFromDaemon(
  daemon: DaemonClient,
  path: string,
  query: Record<string, string | number | undefined>,
): Promise<unknown> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const queryString = params.toString();
  const res = await daemon.fetchDaemon(`${path}${queryString ? `?${queryString}` : ""}`, {
    method: "GET",
    timeoutMs: DEFAULT_DAEMON_REQUEST_TIMEOUT_MS,
  });
  if (!res.ok) throw await daemonHttpError(path, res);
  return await res.json();
}

async function daemonHttpError(path: string, res: Response): Promise<Error> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  return new Error(
    `daemon ${path}: HTTP ${String(res.status)}${body === undefined ? "" : ` ${JSON.stringify(body)}`}`,
  );
}
