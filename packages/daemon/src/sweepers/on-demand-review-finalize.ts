import type { Services } from "@penumbra/core";

import { REVIEW_REQUEST_EVENT, ReviewRequestEventMetaSchema } from "@penumbra/api-contract";

import { contentReviewEnabled } from "../routes/contract-handshake.js";
import { finalizeContentReviews } from "./content-review-finalize.js";
import { type CompletedReview, finalizeCompletedReviews } from "./post-implementation-review.js";

export interface OnDemandReviewCursor {
  completed: string;
  content?: string;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

// The reviewer POST /reviews chose for this lane, as its link recorded it.
function requestedReviewer(
  services: Services,
  row: Pick<CompletedReview, "lane_id" | "reviewer_handoff">,
): string | undefined {
  const event = services.db
    .query<{ meta_json: string }, [string, string]>(
      `SELECT meta_json FROM dispatch_events
        WHERE handoff_id = ? AND kind = ? AND source = 'daemon' ORDER BY id LIMIT 1`,
    )
    .get(row.reviewer_handoff, REVIEW_REQUEST_EVENT);
  const meta = ReviewRequestEventMetaSchema.safeParse(
    event === null ? null : parseJson(event.meta_json),
  );
  return meta.success && meta.data.lane_id === row.lane_id ? meta.data.reviewer_agent : undefined;
}

/**
 * Closes the lanes of on-demand reviews from their verdicts, through the same
 * finalize as the post-implementation review sweep, with the reviewer check
 * relaxed from "the configured reviewer" to "the reviewer the link recorded".
 * While the content review is on, content reviews are closed the same way.
 */
export async function runOnDemandReviewFinalize(
  services: Services,
  signal: AbortSignal,
  cursor: OnDemandReviewCursor,
): Promise<void> {
  if (!services.settings.onDemandReview) return;
  const next = await finalizeCompletedReviews(services, signal, cursor.completed, (row) =>
    requestedReviewer(services, row),
  );
  if (next === null) return;
  cursor.completed = next;
  if (!contentReviewEnabled(services.settings)) return;
  const content = finalizeContentReviews(services, signal, cursor.content ?? "", (row) =>
    requestedReviewer(services, row),
  );
  if (content !== null) cursor.content = content;
}
