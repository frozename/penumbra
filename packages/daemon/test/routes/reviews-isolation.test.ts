import { afterEach, expect, test } from "bun:test";

import {
  isolationRequirementOf,
  recordIsolationRequirement,
} from "@src/routes/isolation-requirement.js";

import {
  bodyFor,
  commitOn,
  REVIEW_BRANCH,
  type ReviewFixture,
  reviewHandoffs,
  seedImplementer,
  sendReview,
  setupReviewServices,
} from "../helpers/review-request-fixture.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function setup(): ReviewFixture {
  const fixture = setupReviewServices(cleanup);
  seedImplementer(fixture.services);
  return fixture;
}

function reviewerRequirement(
  fixture: ReviewFixture,
  answer: { body: Record<string, unknown> },
): string | null {
  return isolationRequirementOf(fixture.services, answer.body.reviewer_handoff as string);
}

test("isolation_requirement t1_required is carried by the reviewer chain", async () => {
  const fixture = setup();
  const answer = await sendReview(fixture, {
    ...bodyFor(fixture),
    isolation_requirement: "t1_required",
  });
  expect(answer.status).toBe(201);
  expect(reviewerRequirement(fixture, answer)).toBe("t1_required");
});

test("without the field the reviewer inherits the implementer's requirement", async () => {
  const fixture = setup();
  const ts = fixture.services.clock().toISOString();
  recordIsolationRequirement(fixture.services, "implementation", "t1_required", ts);
  const answer = await sendReview(fixture, bodyFor(fixture));
  expect(answer.status).toBe(201);
  expect(reviewerRequirement(fixture, answer)).toBe("t1_required");
});

test("a request that would lower the implementer's requirement is refused 400 and starts nothing", async () => {
  const fixture = setup();
  const ts = fixture.services.clock().toISOString();
  recordIsolationRequirement(fixture.services, "implementation", "t1_required", ts);
  // Refused as a bad request before any admission check: the branch has moved.
  commitOn(fixture.repo, REVIEW_BRANCH, "later change\n");
  const answer = await sendReview(fixture, { ...bodyFor(fixture), isolation_requirement: "none" });
  expect(answer.status).toBe(400);
  expect((answer.body.error as { code: string }).code).toBe("isolation_requirement_lowering");
  expect(reviewHandoffs(fixture)).toEqual([]);
});

test("a starter's t1 ambient raises an absent or weaker field", async () => {
  const fixture = setup();
  const ts = fixture.services.clock().toISOString();
  recordIsolationRequirement(fixture.services, "ambient-dispatch", "t1_required", ts);
  const answer = await sendReview(
    fixture,
    { ...bodyFor(fixture), isolation_requirement: "none" },
    { headers: { "x-penumbra-handoff-id": "ambient-dispatch" } },
  );
  expect(answer.status).toBe(201);
  expect(reviewerRequirement(fixture, answer)).toBe("t1_required");
});
