import { afterEach, expect, test } from "bun:test";

import { inferenceScopeOf, recordInferenceScope } from "@src/routes/inference-scope.js";

import {
  bodyFor,
  DEFAULT_REVIEW_SEATS,
  REVIEWER,
  type ReviewFixture,
  reviewHandoffs,
  seedImplementer,
  sendReview,
  setupReviewServices,
} from "../helpers/review-request-fixture.js";

const LOCAL_REVIEWER = "fixture-local-reviewer";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

// The non-local reviewer comes first, so a choice that ignored the scope picks it.
function setup(opts: { localReviewer?: boolean; configuredReviewer?: string } = {}): ReviewFixture {
  const seats = [
    ...DEFAULT_REVIEW_SEATS,
    ...(opts.localReviewer === false
      ? []
      : [
          {
            name: LOCAL_REVIEWER,
            roles: ["reviewer"],
            adapter: "openai-compat-http",
            api_provider: "local",
          },
        ]),
  ];
  const fixture = setupReviewServices(cleanup, {
    seats,
    ...(opts.configuredReviewer === undefined
      ? {}
      : { configuredReviewer: opts.configuredReviewer }),
  });
  seedImplementer(fixture.services);
  return fixture;
}

function errorCode(answer: { body: Record<string, unknown> }): string {
  return (answer.body.error as { code: string }).code;
}

test("a local_only review request runs on a local reviewer seat and carries the scope", async () => {
  const fixture = setup();
  const answer = await sendReview(fixture, { ...bodyFor(fixture), inference_scope: "local_only" });
  expect(answer.status).toBe(201);
  expect(answer.body.reviewer_agent).toBe(LOCAL_REVIEWER);
  expect(inferenceScopeOf(fixture.services, answer.body.reviewer_handoff as string)).toBe(
    "local_only",
  );
});

test("without the field the review keeps today's reviewer choice", async () => {
  const fixture = setup();
  const answer = await sendReview(fixture, bodyFor(fixture));
  expect(answer.status).toBe(201);
  expect(answer.body.reviewer_agent).toBe(REVIEWER);
});

test("a local_only review with no local reviewer seat fails 503 no_local_seat and starts nothing", async () => {
  const fixture = setup({ localReviewer: false });
  const answer = await sendReview(fixture, { ...bodyFor(fixture), inference_scope: "local_only" });
  expect(answer.status).toBe(503);
  expect(errorCode(answer)).toBe("no_local_seat");
  expect(reviewHandoffs(fixture)).toEqual([]);
});

test("a configured reviewer that is not local is refused 422 inference_scope_refused", async () => {
  const fixture = setup({ configuredReviewer: REVIEWER });
  const answer = await sendReview(fixture, { ...bodyFor(fixture), inference_scope: "local_only" });
  expect(answer.status).toBe(422);
  expect(errorCode(answer)).toBe("inference_scope_refused");
  expect(reviewHandoffs(fixture)).toEqual([]);
});

test("a review of a local_only implementer inherits the scope and cannot lower it", async () => {
  const fixture = setup();
  const ts = fixture.services.clock().toISOString();
  recordInferenceScope(fixture.services, "implementation", "local_only", ts);
  const lowered = await sendReview(
    fixture,
    { ...bodyFor(fixture), inference_scope: "unrestricted" },
    { key: "review-request-key-0002" },
  );
  expect(lowered.status).toBe(400);
  expect(errorCode(lowered)).toBe("inference_scope_lowering");
  const answer = await sendReview(fixture, bodyFor(fixture));
  expect(answer.status).toBe(201);
  expect(answer.body.reviewer_agent).toBe(LOCAL_REVIEWER);
});
