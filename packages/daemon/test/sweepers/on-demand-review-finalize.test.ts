import { REVIEW_REQUEST_EVENT } from "@penumbra/api-contract";
import { getLane } from "@penumbra/core";
import { afterEach, expect, test } from "bun:test";

import { handoffsClaimRoute, handoffsCompleteRoute } from "@src/routes/handoffs.js";
import type { DaemonServices } from "@src/serve.js";
import { runOnDemandReviewFinalize } from "@src/sweepers/on-demand-review-finalize.js";
import { startOrphanLanesSweeper } from "@src/sweepers/orphan-lanes.js";
import { runPostImplementationReviewSweep } from "@src/sweepers/post-implementation-review.js";

import {
  bodyFor,
  git,
  principalRequest,
  REVIEW_BRANCH,
  REVIEW_WORKER,
  REVIEWER,
  type ReviewFixture,
  seedImplementer,
  sendReview,
  setupReviewServices,
} from "../helpers/review-request-fixture.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

async function startedReview(fixture: ReviewFixture): Promise<string> {
  seedImplementer(fixture.services);
  const answer = await sendReview(fixture, bodyFor(fixture));
  expect(answer.status).toBe(201);
  return answer.body.reviewer_handoff as string;
}

async function completeReviewer(
  fixture: ReviewFixture,
  id: string,
  verdict: "passed" | "failed",
): Promise<void> {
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
  const evidence = {
    attempt,
    result: { kind: "review", review: { head: fixture.head, verdict, notes: "Checked it." } },
  };
  const done = await handoffsCompleteRoute(
    principalRequest(
      "http://daemon.test/complete",
      { worker_id: REVIEW_WORKER, evidence },
      "worker",
    ),
    id,
    fixture.services,
  );
  expect(done.status).toBe(200);
}

async function finalizeTick(fixture: ReviewFixture): Promise<void> {
  const signal = new AbortController().signal;
  await runPostImplementationReviewSweep(fixture.services, signal, {
    completed: "",
    pending: new Map(),
  });
  await runOnDemandReviewFinalize(fixture.services, signal, { completed: "" });
}

for (const verdict of ["passed", "failed"] as const) {
  test(`the requested reviewer's ${verdict} verdict closes the lane of a project with no configured reviewer`, async () => {
    const fixture = setupReviewServices(cleanup);
    const id = await startedReview(fixture);
    await completeReviewer(fixture, id, verdict);

    await runPostImplementationReviewSweep(fixture.services, new AbortController().signal, {
      completed: "",
      pending: new Map(),
    });
    expect(getLane(fixture.services.db, "lane-impl")?.gate_status).toBe("open");

    await runOnDemandReviewFinalize(fixture.services, new AbortController().signal, {
      completed: "",
    });
    const lane = getLane(fixture.services.db, "lane-impl");
    expect(lane).toMatchObject({ gate_status: verdict, reviewer_handoff: id });
    expect(JSON.parse(lane?.metadata_json ?? "{}")).toMatchObject({ reviewer_agent: REVIEWER });
  });
}

test("the finalize needs the reviewer the link recorded", async () => {
  const fixture = setupReviewServices(cleanup);
  const id = await startedReview(fixture);
  fixture.services.db.run(
    "UPDATE dispatch_events SET meta_json = ? WHERE handoff_id = ? AND kind = ?",
    [
      JSON.stringify({ lane_id: "lane-impl", reviewer_agent: "another-seat" }),
      id,
      REVIEW_REQUEST_EVENT,
    ],
  );
  await completeReviewer(fixture, id, "passed");
  await finalizeTick(fixture);
  expect(getLane(fixture.services.db, "lane-impl")?.gate_status).toBe("open");
});

test("the finalize still needs the branch at the pinned target", async () => {
  const fixture = setupReviewServices(cleanup);
  const id = await startedReview(fixture);
  await completeReviewer(fixture, id, "passed");
  git(fixture.repo, "branch", "-f", REVIEW_BRANCH, fixture.base);
  await finalizeTick(fixture);
  expect(getLane(fixture.services.db, "lane-impl")?.gate_status).toBe("open");
});

test("with the flag off the on-demand finalize closes nothing", async () => {
  const fixture = setupReviewServices(cleanup);
  const id = await startedReview(fixture);
  await completeReviewer(fixture, id, "passed");
  Object.assign(fixture.services.settings, { onDemandReview: false });
  await finalizeTick(fixture);
  expect(getLane(fixture.services.db, "lane-impl")?.gate_status).toBe("open");
});

test("the orphan-lane sweeper's tick runs the on-demand finalize", async () => {
  const fixture = setupReviewServices(cleanup);
  const id = await startedReview(fixture);
  await completeReviewer(fixture, id, "passed");
  cleanup.push(startOrphanLanesSweeper(fixture.services, 10));
  const deadline = Date.now() + 1000;
  while (
    getLane(fixture.services.db, "lane-impl")?.gate_status === "open" &&
    Date.now() < deadline
  ) {
    await Bun.sleep(10);
  }
  expect(getLane(fixture.services.db, "lane-impl")?.gate_status).toBe("passed");
});
