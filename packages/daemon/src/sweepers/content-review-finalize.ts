import type { Services } from "@penumbra/core";

import {
  type CloseLaneRequest,
  COMPLETION_EVIDENCE_EVENT,
  ContentReviewTargetSchema,
  HandoffCompletionEvidenceSchema,
  POST_IMPLEMENTATION_REVIEW_RESOLVER,
  REVIEW_TARGET_EVENT,
} from "@penumbra/api-contract";
import { ORPHAN_SWEEPER_REASON_PREFIX } from "@penumbra/core";

import { closeLaneFromBody } from "../routes/lanes.js";
import { lookbackCutoff } from "./post-implementation-review.js";

const PAGE_SIZE = 8;

export interface CompletedContentReview {
  lane_id: string;
  reviewer_handoff: string;
  reviewer_agent: string;
  receipt: string;
  pinned_target: string;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

// The patch finalize's query without the branch: the reviewer pinned a content
// target, and the lane closes on a verdict for that sha256 alone.
function completedContentReviews(services: Services, after: string): CompletedContentReview[] {
  return services.db
    .query<
      CompletedContentReview,
      [string, string, string, string, string, string, string, number]
    >(
      `
    SELECT l.lane_id, l.reviewer_handoff, r.to_agent AS reviewer_agent,
           e.meta_json AS receipt, p.meta_json AS pinned_target
      FROM lane_ledger l
      JOIN handoffs h ON h.handoff_id = l.implementer_handoff
      JOIN handoffs r ON r.handoff_id = l.reviewer_handoff
      JOIN dispatch_events e ON e.handoff_id = r.handoff_id AND e.kind = ?
        AND e.source = 'daemon' AND e.worker_id = r.worker_id
      JOIN dispatch_events p ON p.handoff_id = r.handoff_id AND p.kind = ? AND p.source = 'daemon'
     WHERE (l.gate_status = 'open' OR substr(l.override_reason, 1, length(?)) = ?)
       AND r.status = 'completed' AND r.resolved_at >= ? AND r.resolved_by = ?
       AND r.parent_handoff_id = h.handoff_id AND r.project_id = h.project_id
       AND r.to_agent <> h.to_agent
       AND r.chain_task_type = 'review_adversarial' AND r.permission_profile = 'review_readonly'
       AND json_extract(p.meta_json, '$.kind') = 'content'
       AND l.lane_id > ?
     ORDER BY l.lane_id LIMIT ?
  `,
    )
    .all(
      COMPLETION_EVIDENCE_EVENT,
      REVIEW_TARGET_EVENT,
      ORPHAN_SWEEPER_REASON_PREFIX,
      ORPHAN_SWEEPER_REASON_PREFIX,
      lookbackCutoff(services),
      POST_IMPLEMENTATION_REVIEW_RESOLVER,
      after,
      PAGE_SIZE,
    );
}

function finalizeContentReview(
  services: Services,
  row: CompletedContentReview,
  expectedReviewer: string | undefined,
): void {
  if (expectedReviewer !== row.reviewer_agent) return;
  const receipt = HandoffCompletionEvidenceSchema.safeParse(parseJson(row.receipt));
  const pinned = ContentReviewTargetSchema.safeParse(parseJson(row.pinned_target));
  if (!receipt.success || receipt.data.result?.kind !== "review" || !pinned.success) return;
  const { review } = receipt.data.result;
  if (review.head !== pinned.data.sha256) return;
  const body: CloseLaneRequest = {
    lane_id: row.lane_id,
    gate_status: review.verdict,
    reviewer_handoff: row.reviewer_handoff,
    metadata: {
      reviewer_agent: row.reviewer_agent,
      notes: `Content review of sha256:${pinned.data.sha256}: ${review.notes}`,
    },
  };
  const response = closeLaneFromBody(services, body);
  if (!response.ok && response.status !== 409) {
    services.log.warn(
      { lane_id: row.lane_id, status: response.status },
      "content review close refused",
    );
  }
}

/**
 * Closes the lanes of one page of completed content reviews from their
 * verdicts. Returns the next page's cursor, or null when the signal aborted.
 */
export function finalizeContentReviews(
  services: Services,
  signal: AbortSignal,
  after: string,
  expectedReviewer: (row: CompletedContentReview) => string | undefined,
): string | null {
  const completed = completedContentReviews(services, after);
  for (const row of completed) {
    if (signal.aborted) return null;
    finalizeContentReview(services, row, expectedReviewer(row));
  }
  return completed.length < PAGE_SIZE ? "" : (completed.at(-1)?.lane_id ?? "");
}
