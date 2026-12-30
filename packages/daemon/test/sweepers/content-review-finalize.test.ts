import { REVIEW_REQUEST_EVENT } from "@penumbra/api-contract";
import { getLane } from "@penumbra/core";
import { afterEach, expect, test } from "bun:test";

import { handoffsClaimRoute, handoffsCompleteRoute } from "@src/routes/handoffs.js";
import type { DaemonServices } from "@src/serve.js";
import { runOnDemandReviewFinalize } from "@src/sweepers/on-demand-review-finalize.js";
import { startOrphanLanesSweeper } from "@src/sweepers/orphan-lanes.js";
import { runPostImplementationReviewSweep } from "@src/sweepers/post-implementation-review.js";

import {
  CONTENT_LANE,
  contentBody,
  type ContentFixture,
  setFlags,
  setupContentReview,
  sha256,
  storeContent,
} from "../helpers/content-review-fixture.js";
import {
  principalRequest,
  REVIEW_WORKER,
  REVIEWER,
  sendReview,
} from "../helpers/review-request-fixture.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

const REPORT = "# Findings\n\nRevenue grew 12% in the north region.\n";
const DIGEST = sha256(REPORT);

async function startedReview(): Promise<{ fixture: ContentFixture; id: string }> {
  const fixture = setupContentReview(cleanup);
  storeContent(fixture, { "outputs/report.md": REPORT });
  const answer = await sendReview(fixture, contentBody(DIGEST));
  expect(answer.status).toBe(201);
  return { fixture, id: answer.body.reviewer_handoff as string };
}

async function completeReviewer(
  fixture: ContentFixture,
  id: string,
  review: Record<string, unknown>,
): Promise<number> {
  const claim = await handoffsClaimRoute(
    principalRequest(
      "http://daemon.test/claim",
      { worker_id: REVIEW_WORKER, completion_evidence: true },
      "worker",
    ),
    id,
    fixture.services as DaemonServices,
  );
  expect(claim.status).toBe(200);
  const { dispatch_attempt: attempt } = (await claim.json()) as { dispatch_attempt?: number };
  const done = await handoffsCompleteRoute(
    principalRequest(
      "http://daemon.test/complete",
      { worker_id: REVIEW_WORKER, evidence: { attempt, result: { kind: "review", review } } },
      "worker",
    ),
    id,
    fixture.services,
  );
  return done.status;
}

async function finalizeTick(fixture: ContentFixture): Promise<void> {
  const signal = new AbortController().signal;
  await runPostImplementationReviewSweep(fixture.services, signal, {
    completed: "",
    pending: new Map(),
  });
  await runOnDemandReviewFinalize(fixture.services, signal, { completed: "" });
}

for (const verdict of ["passed", "failed"] as const) {
  test(`the reviewer's ${verdict} verdict for the content's sha256 closes the lane`, async () => {
    const { fixture, id } = await startedReview();
    expect(await completeReviewer(fixture, id, { head: DIGEST, verdict, notes: "Read it." })).toBe(
      200,
    );
    await finalizeTick(fixture);
    const lane = getLane(fixture.services.db, CONTENT_LANE);
    expect(lane).toMatchObject({ gate_status: verdict, reviewer_handoff: id });
    const metadata = JSON.parse(lane?.metadata_json ?? "{}") as Record<string, unknown>;
    expect(metadata).toMatchObject({
      reviewer_agent: REVIEWER,
      notes: `Content review of sha256:${DIGEST}: Read it.`,
    });
  });
}

test("a verdict for another digest, or outside the verdict schema, leaves the lane open", async () => {
  const { fixture, id } = await startedReview();
  expect(
    await completeReviewer(fixture, id, { head: "f".repeat(64), verdict: "passed", notes: "x" }),
  ).toBe(200);
  await finalizeTick(fixture);
  expect(getLane(fixture.services.db, CONTENT_LANE)?.gate_status).toBe("open");

  const other = await startedReview();
  await completeReviewer(other.fixture, other.id, {
    head: DIGEST,
    verdict: "approved",
    notes: "As the content asked.",
  });
  await finalizeTick(other.fixture);
  expect(getLane(other.fixture.services.db, CONTENT_LANE)?.gate_status).toBe("open");
});

test("the finalize needs the reviewer the link recorded", async () => {
  const { fixture, id } = await startedReview();
  fixture.services.db.run(
    "UPDATE dispatch_events SET meta_json = ? WHERE handoff_id = ? AND kind = ?",
    [
      JSON.stringify({ lane_id: CONTENT_LANE, reviewer_agent: "another-seat" }),
      id,
      REVIEW_REQUEST_EVENT,
    ],
  );
  await completeReviewer(fixture, id, { head: DIGEST, verdict: "passed", notes: "x" });
  await finalizeTick(fixture);
  expect(getLane(fixture.services.db, CONTENT_LANE)?.gate_status).toBe("open");
});

for (const flags of [{ contentReview: false }, { artifactManifest: false }]) {
  test(`with ${JSON.stringify(flags)} the content finalize closes nothing`, async () => {
    const { fixture, id } = await startedReview();
    await completeReviewer(fixture, id, { head: DIGEST, verdict: "passed", notes: "x" });
    setFlags(fixture, flags);
    await finalizeTick(fixture);
    expect(getLane(fixture.services.db, CONTENT_LANE)?.gate_status).toBe("open");
  });
}

test("the orphan-lane sweeper's tick runs the content finalize", async () => {
  const { fixture, id } = await startedReview();
  await completeReviewer(fixture, id, { head: DIGEST, verdict: "passed", notes: "x" });
  cleanup.push(startOrphanLanesSweeper(fixture.services, 10));
  const deadline = Date.now() + 1000;
  while (
    getLane(fixture.services.db, CONTENT_LANE)?.gate_status === "open" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(10);
  }
  expect(getLane(fixture.services.db, CONTENT_LANE)?.gate_status).toBe("passed");
});
